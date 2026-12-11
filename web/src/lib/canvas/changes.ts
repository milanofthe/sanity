import { diffLines, seams, signatures, type Seam, type Signature } from './linediff.ts';
import { flashAt, markStep, recent } from './recency.ts';
import { LineState, type FileData } from './data/wire.ts';
import { timing } from '../metrics.ts';

// Why a change plays in two phases on two versions: https://github.com/milanofthe/sanity/issues/95
export interface LineChangeAnim {
  phase: 'remove' | 'add';
  t: number;
  removedRows: number[];
  addedRows: number[];
  gaps: Seam[];
  pending: FileData | null;
  warm: boolean;
}

export function aggregateState(data: FileData): LineState {
  for (let i = 0; i < data.lineState.length; i++) {
    const st = data.lineState[i];
    if (st !== LineState.Unchanged) return st as LineState;
  }
  return LineState.Unchanged;
}

export interface ChangingFile {
  data: FileData;
  sig: Signature;
  since: number;
  shownMark: number;
  state: LineState;
  change: LineChangeAnim | null;
  writing: { data: FileData } | null;
}

export interface ChangeHost<F> {
  write(f: F, data: FileData): void;
  invalidate(f: F): void;
}

export class Changes<F extends ChangingFile> {
  private files: Map<string, F>;
  private host: ChangeHost<F>;

  readonly active = new Set<F>();

  changing = false;

  private toMark = new Map<string, number>();

  constructor(files: Map<string, F>, host: ChangeHost<F>) {
    this.files = files;
    this.host = host;
  }

  touch(path: string, data?: FileData, warm = true, delay = 0): void {
    const f = this.files.get(path);
    if (!f) return;
    this.active.add(f);
    if (!data) {
      if (warm) this.warmUp(f, delay);
      return;
    }

    if (f.change?.pending) this.host.write(f, f.change.pending);
    f.change = null;

    const next = signatures(data.lineCount, data.lineCols, data.spanStart, data.spans);
    const diff = diffLines(f.sig, next);

    if (diff.wholesale || (diff.removed.length === 0 && diff.added.length === 0)) {
      this.host.write(f, data);
      if (warm) this.warmUp(f, delay);
      return;
    }

    f.change = {
      phase: 'remove',
      t: -delay,
      removedRows: diff.removed,
      addedRows: diff.added,
      gaps: seams(diff, f.data.lineCount, data.lineCount),
      pending: data,
      warm,
    };
    if (warm) this.warmUp(f, delay);
  }

  private warmUp(f: F, delay: number): void {
    f.since = -delay;
    f.shownMark = delay > 0 ? 0 : 1;
  }

  private advanceChange(f: F, dt: number): boolean {
    const ch = f.change;
    if (!ch) return false;
    ch.t += dt;
    if (ch.phase === 'remove') {
      if (ch.t < timing.changeOut) return true;
      if (ch.pending && f.data !== ch.pending && f.writing?.data !== ch.pending) {
        this.host.write(f, ch.pending);
      }
      if (ch.pending && f.data !== ch.pending) return true;
      ch.pending = null;
      ch.phase = 'add';
      ch.t = 0;
      return true;
    }
    if (ch.t >= timing.changeIn) {
      const state = f.data.lineState;
      for (const line of ch.addedRows) {
        if (line < state.length) state[line] = LineState.Added;
      }
      for (const { line, side } of ch.gaps) {
        if (line < state.length && state[line] === LineState.Unchanged) {
          state[line] = side === 'above' ? LineState.GapAbove : LineState.GapBelow;
        }
      }
      f.state = aggregateState(f.data);
      f.change = null;
      return false;
    }
    return true;
  }

  markCreated(paths: Iterable<string>, delays?: Map<string, number>): void {
    for (const path of paths) {
      const f = this.files.get(path);
      const delay = delays?.get(path) ?? 0;
      if (f) this.markAdded(f, delay);
      else this.toMark.set(path, delay);
    }
  }

  forgetChanges(): void {
    for (const f of this.active) {
      if (f.change?.pending) {
        f.change.pending.lineState.fill(LineState.Unchanged);
        this.host.write(f, f.change.pending);
      }
      f.change = null;
      f.since = Infinity;
      f.shownMark = 0;
      f.data.lineState.fill(LineState.Unchanged);
      f.state = LineState.Unchanged;
      this.host.invalidate(f);
    }
    this.active.clear();
    this.toMark.clear();
    this.changing = false;
  }

  private markAdded(f: F, delay = 0): void {
    this.active.add(f);
    this.warmUp(f, delay);
    f.data.lineState.fill(LineState.Added);
    f.state = LineState.Added;
  }

  changedCount(): number {
    let n = this.toMark.size;
    for (const f of this.files.values()) if (f.state !== LineState.Unchanged) n++;
    return n;
  }

  recentCount(): number {
    let n = this.toMark.size;
    for (const f of this.files.values()) if (recent(f.since)) n++;
    return n;
  }

  arrive(path: string, f: F): void {
    const delay = this.toMark.get(path);
    if (delay !== undefined) {
      this.toMark.delete(path);
      this.markAdded(f, delay);
    }
  }

  advance(dt: number): { redraw: boolean; ticking: boolean } {
    let redraw = false;
    let ticking = false;
    let changing = false;
    for (const f of this.active) {
      if (f.since !== Infinity) {
        const wasFlash = flashAt(f.since);
        f.since += dt;
        if (wasFlash > 0 || flashAt(f.since) > 0) redraw = true;
        const step = markStep(f.since);
        if (step !== f.shownMark) {
          f.shownMark = step;
          redraw = true;
        }
        if (recent(f.since)) {
          ticking = true;
        } else if (f.state !== LineState.Unchanged && !f.change) {
          f.data.lineState.fill(LineState.Unchanged);
          f.state = LineState.Unchanged;
          f.since = Infinity;
          redraw = true;
        }
      }
      if (f.change) {
        if (this.advanceChange(f, dt)) {
          ticking = true;
          changing = true;
        }
        redraw = true;
      }
      if (!f.change && (f.since === Infinity || !recent(f.since))) {
        this.active.delete(f);
        this.host.invalidate(f);
      }
    }
    this.changing = changing;
    return { redraw, ticking };
  }
}

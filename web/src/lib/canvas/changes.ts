import { diffLines, seams, signatures, type Seam, type Signature } from './linediff.ts';
import { flashAt, markStep, recent } from './recency.ts';
import { LineState, type FileData } from './data/wire.ts';
import { timing } from '../metrics.ts';

/**
 * A change in progress on one file: take the old lines away, then put the new
 * ones in.
 *
 * Both halves are needed and they are in different coordinate systems. The
 * removed lines are indices into the version on screen, so they are drawn
 * while that version is still up. The added lines are indices into the version
 * that replaces it, so the content is swapped when the first phase ends and
 * the second phase draws against the new rows.
 */
export interface LineChangeAnim {
  phase: 'remove' | 'add';
  /** Seconds into the current phase. */
  t: number;
  /** Line indices in the version being replaced. */
  removedRows: number[];
  /** Line indices in the version replacing it. */
  addedRows: number[];
  /** Where a removal left a gap in the new version, with the edge of the line
   *  it sits at, so a deletion leaves a trace instead of simply vanishing. */
  gaps: Seam[];
  /** The new payload, held until the removal has played. */
  pending: FileData | null;
  /** Set when the next version should also warm the panel: a write, not a
   *  baseline moving. */
  warm: boolean;
}

/**
 * Blend `base` towards `target` by `amount`, keeping base's luminance.
 *
 * Both colours come from the theme, so the result cannot leave the theme's
 * range. Matching the luminance by scaling the target's channels only works
 * when the target is brighter; where it is darker the blend is lifted towards
 * white instead, because scaling up clips and a clipped channel is how the
 * light themes grew a band of fluorescent magenta.
 */
/**
 * A file's change state as one value: the first line state that is not
 * unchanged, or unchanged if there is none.
 *
 * A file usually has one kind of change in it, and where the changes are is
 * the gutter's job; this is only for the panel-level signal.
 */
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

  /** Files with a clock running: a flash, marks fading, or a change playing.
   *  `advance` walks these instead of every file. */
  readonly active = new Set<F>();

  /** True while a change is still playing out on some file. */
  changing = false;

  /** Created files whose panels have not arrived yet, with their delays;
   *  see `markCreated`. */
  private toMark = new Map<string, number>();

  constructor(files: Map<string, F>, host: ChangeHost<F>) {
    this.files = files;
    this.host = host;
  }

  /**
   * Called when the watcher reports a file changed on disk.
   *
   * `warm` is false when the change came from the baseline moving rather than
   * from someone writing the file: a commit turns every panel cold at once,
   * and flashing two hundred of them would say the opposite of what happened.
   */
  touch(path: string, data?: FileData, warm = true, delay = 0): void {
    const f = this.files.get(path);
    if (!f) return;
    this.active.add(f);
    if (!data) {
      if (warm) this.warmUp(f, delay);
      return;
    }

    // A change already playing is finished first, so the diff is against what
    // the file will actually be showing rather than against a version that is
    // on its way out. Two saves in quick succession are two changes, not a
    // tangle.
    if (f.change?.pending) this.host.write(f, f.change.pending);
    f.change = null;

    const next = signatures(data.lineCount, data.lineCols, data.spanStart, data.spans);
    const diff = diffLines(f.sig, next);

    // Nothing to play: identical content, or so much of it changed that
    // animating each line individually would say less than replacing the
    // panel. A checkout is the second case.
    if (diff.wholesale || (diff.removed.length === 0 && diff.added.length === 0)) {
      this.host.write(f, data);
      if (warm) this.warmUp(f, delay);
      return;
    }

    // The new content waits until the removal has played. Until then the panel
    // keeps showing the version the removed lines belong to.
    f.change = {
      phase: 'remove',
      // Negative while it waits its turn in a batch; nothing is drawn of it
      // until it reaches zero.
      t: -delay,
      removedRows: diff.removed,
      addedRows: diff.added,
      gaps: seams(diff, f.data.lineCount, data.lineCount),
      pending: data,
      warm,
    };
    // The clock starts now rather than when the content lands: the file was
    // written now.
    if (warm) this.warmUp(f, delay);
  }

  /** Start a file's change clock, `delay` seconds from now. */
  private warmUp(f: F, delay: number): void {
    f.since = -delay;
    f.shownMark = delay > 0 ? 0 : 1;
  }

  /**
   * Advance a change by `dt`, swapping the content when the removal is done.
   *
   * Returns true while there is still something to draw, so the frame loop
   * knows the picture is changing on its own.
   */
  private advanceChange(f: F, dt: number): boolean {
    const ch = f.change;
    if (!ch) return false;
    ch.t += dt;
    if (ch.phase === 'remove') {
      if (ch.t < timing.changeOut) return true;
      // The old lines are gone; now the new ones arrive, once their overview
      // is written, so the panel never shows them over the old one.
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
      // The marks stay after the animation, so a save is still visible a
      // moment later. They fade with the panel's heat, which is what keeps the
      // canvas from filling up with everything ever touched.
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

  /**
   * Mark files that have just appeared: every line new, and glowing.
   *
   * A file an agent created is the most informative thing on the canvas and
   * used to be the least visible: it arrived with the same neutral border as
   * code nobody has touched in a year, because the glow is set when a change
   * is applied and a new panel has no change to apply. Marking every line as
   * added says what happened, and it fades with the heat like any other
   * change rather than standing forever.
   */
  markCreated(paths: Iterable<string>, delays?: Map<string, number>): void {
    for (const path of paths) {
      const f = this.files.get(path);
      const delay = delays?.get(path) ?? 0;
      // Not here yet, which after a relayout is the usual case: a new panel
      // is added when its texture is written, over the frames that follow.
      // Marking only what was already here marked nothing, and a created
      // file arrived with no sign at all.
      if (f) this.markAdded(f, delay);
      else this.toMark.set(path, delay);
    }
  }

  /**
   * Every file shown as what it is, with nothing marked as having changed:
   * changes still playing finished at once, flashes and marks gone, created
   * files not marked when they arrive.
   *
   * For a video, which reaches its first commit in one jump across the whole
   * range. That jump changes nearly every file, and played like any other
   * step the video opened with all of it lit up as new.
   */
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

  /** Files still inside their change window, flash or marks. */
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
      // Gated on the clock existing at all, not on it being inside the
      // window: a file whose window has passed still has marks to clear, and
      // gating on the window meant it only ever got cleared by the one tick
      // that happened to cross the boundary. Anything that set the clock
      // another way kept its marks for good.
      if (f.since !== Infinity) {
        const wasFlash = flashAt(f.since);
        f.since += dt;
        // The flash is an animation: while it lasts, every frame differs.
        if (wasFlash > 0 || flashAt(f.since) > 0) redraw = true;
        // The marks sit still and then ramp out, so they are drawn in steps
        // and cost a frame only when a step is crossed.
        const step = markStep(f.since);
        if (step !== f.shownMark) {
          f.shownMark = step;
          redraw = true;
        }
        if (recent(f.since)) {
          ticking = true;
        } else if (f.state !== LineState.Unchanged && !f.change) {
          // The window is over, so the marks go. Without this a file touched
          // an hour ago lights up its old lines the moment it is touched
          // again, as if they had just changed.
          f.data.lineState.fill(LineState.Unchanged);
          f.state = LineState.Unchanged;
          f.since = Infinity;
          redraw = true;
        }
      }
      if (f.change) {
        // A change plays out over a fraction of a second and every frame of it
        // is different, so it both ticks and redraws.
        if (this.advanceChange(f, dt)) {
          ticking = true;
          changing = true;
        }
        redraw = true;
      }
      // Nothing left to run: the window is over, or the marks were cleared.
      // A touch puts it back. Deleting the current entry while iterating a
      // Set is defined: the iteration carries on with the next one.
      if (!f.change && (f.since === Infinity || !recent(f.since))) {
        this.active.delete(f);
        // It was drawn live over the tiles while it ran; they have to show
        // how it ended.
        this.host.invalidate(f);
      }
    }
    // Reported apart from the glow, which also ticks but for ninety seconds:
    // `settling` means a motion is in progress, and something waiting for the
    // canvas to come to rest must not wait for a fade.
    this.changing = changing;
    return { redraw, ticking };
  }
}

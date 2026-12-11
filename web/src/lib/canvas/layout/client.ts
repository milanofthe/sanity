import { LayoutHost, type LayoutRequest } from './host.ts';
import { encodeEntries, unpackLayout, type PackedLayout, type Structure } from './packed.ts';
import { sameMedia, type FileEntry, type Layout, type LayoutStats } from './tree.ts';

export interface Placed {
  layout: Layout;
  stats: LayoutStats;
  passes: number;
  ms: number;
}

function sameCols(a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameEntry(a: FileEntry, b: FileEntry): boolean {
  return a.lineCount === b.lineCount && a.maxCols === b.maxCols && a.clipCols === b.clipCols
    && Boolean(a.stub) === Boolean(b.stub) && sameMedia(a.media, b.media) && sameCols(a.lineCols, b.lineCols);
}

export class LayoutClient {
  private worker: Worker | null = null;
  private host: LayoutHost | null = null;
  private slotOf = new Map<string, number>();
  private sent: (FileEntry | undefined)[] = [];
  private seen: number[] = [];
  private free: number[] = [];
  private structure: Structure | null = null;
  private requested = 0;
  private placed = 0;
  private onPlaced: (id: number, p: Placed) => void;

  constructor(onPlaced: (id: number, p: Placed) => void) {
    this.onPlaced = onPlaced;
    if (typeof Worker !== 'function') {
      this.host = new LayoutHost();
      return;
    }
    this.worker = new Worker(new URL('./host.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<PackedLayout>) => this.receive(e.data);
  }

  get busy(): boolean {
    return this.placed < this.requested;
  }

  request(entries: FileEntry[], viewport: { w: number; h: number }, carry: boolean, filling: boolean): number {
    const id = ++this.requested;
    const set: [number, FileEntry][] = [];
    for (const e of entries) {
      let slot = this.slotOf.get(e.path);
      if (slot === undefined) {
        slot = this.free.pop() ?? this.sent.length;
        this.slotOf.set(e.path, slot);
        set.push([slot, e]);
      } else if (!sameEntry(this.sent[slot]!, e)) {
        set.push([slot, e]);
      }
      this.sent[slot] = e;
      this.seen[slot] = id;
    }
    const drop: number[] = [];
    for (const [path, slot] of this.slotOf) {
      if (this.seen[slot] === id) continue;
      this.slotOf.delete(path);
      this.sent[slot] = undefined;
      drop.push(slot);
    }
    const { batch, transfer } = encodeEntries(set);
    const dropped = Uint32Array.from(drop);
    const req: LayoutRequest = {
      id, set: batch, drop: dropped, viewport, carry, filling, have: this.structure?.version ?? -1,
    };
    this.free.push(...drop);
    if (this.worker) {
      this.worker.postMessage(req, [...transfer, dropped.buffer]);
    } else {
      this.host!.take(req);
      this.receive(this.host!.run()!.packed);
    }
    return id;
  }

  private receive(p: PackedLayout): void {
    if (p.id < this.requested) return;
    if (p.structure) this.structure = p.structure;
    this.placed = p.id;
    const layout = unpackLayout(p, this.structure!, (slot) => this.sent[slot]!);
    this.onPlaced(p.id, { layout, stats: p.stats, passes: p.passes, ms: p.ms });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}

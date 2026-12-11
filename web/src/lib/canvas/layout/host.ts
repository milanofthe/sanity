import { decodeEntries, packLayout, type EntryBatch, type PackedLayout } from './packed.ts';
import { computeLayout, passesUsed, statsOf, type FileEntry, type FitLayout } from './tree.ts';

export interface LayoutRequest {
  id: number;
  set: EntryBatch;
  drop: Uint32Array;
  viewport: { w: number; h: number };
  carry: boolean;
  filling: boolean;
  have: number;
}

type Wanted = Omit<LayoutRequest, 'set' | 'drop'>;

export class LayoutHost {
  private slots: (FileEntry | undefined)[] = [];
  private layout: FitLayout | null = null;
  private version = 0;
  private wanted: Wanted | null = null;

  take(req: LayoutRequest): void {
    let restructured = req.drop.length > 0;
    for (const slot of req.drop) this.slots[slot] = undefined;
    for (const [slot, e] of decodeEntries(req.set)) {
      const was = this.slots[slot];
      if (!was || was.path !== e.path || Boolean(was.stub) !== Boolean(e.stub)) restructured = true;
      this.slots[slot] = e;
    }
    if (restructured) this.version++;
    const { id, viewport, carry, filling, have } = req;
    this.wanted = { id, viewport, filling, have, carry: carry && (this.wanted?.carry ?? true) };
  }

  run(): { packed: PackedLayout; transfer: Transferable[] } | null {
    const w = this.wanted;
    if (!w) return null;
    this.wanted = null;
    const t0 = performance.now();
    const slotOf = new Map<string, number>();
    const entries: FileEntry[] = [];
    this.slots.forEach((e, slot) => {
      if (!e) return;
      slotOf.set(e.path, slot);
      entries.push(e);
    });
    const l = computeLayout(entries, w.viewport, w.carry ? this.layout ?? undefined : undefined, w.filling);
    const stats = statsOf(l);
    this.layout = l;
    return packLayout(
      l,
      { id: w.id, stats, passes: passesUsed, ms: performance.now() - t0 },
      w.have === this.version ? null : { slotOf: (path) => slotOf.get(path)!, version: this.version },
    );
  }
}

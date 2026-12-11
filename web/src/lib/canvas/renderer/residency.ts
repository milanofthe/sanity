import { UPLOAD_BUDGET_MS } from '$lib/metrics';
import { signatures } from '$lib/canvas/linediff';
import { familyOf } from '$lib/canvas/language';
import { aggregateState } from '$lib/canvas/changes';
import type { FileData } from '$lib/canvas/data/wire';
import { wrapOffsets } from '$lib/canvas/layout/wrap';
import { BASE_LEVEL, OverviewTextures, type Slot } from './codetex';
import { DetailQueue } from './detailqueue';
import { sharedPool, type RasterLevel, type RasterPool } from './rasterpool';
import type { GL } from './gl';
import type { SceneFile } from './scene';

interface Arrived {
  f: SceneFile;
  w: PendingWrite;
  slot: Slot;
  levels: RasterLevel[];
}

export interface PendingWrite {
  data: FileData;
  cols: number;
  rows: Uint32Array;
  base: Slot | null;
  detail: Slot | null;
  left: number;
}

/**
 * Bytes of overview detail held per device pixel of the canvas.
 *
 * The budget follows the screen because what needs detail is what is on it:
 * a panel is given the level at which its texels are no denser than its
 * pixels, so at any zoom the detail in use is about as many texels as there
 * are pixels showing code. The factor covers the mip chain, the rounding of
 * each panel to a whole level, and the axis that needs less.
 */
const DETAIL_BYTES_PER_PIXEL = 64;

export interface ResidencyHost {
  changed(): void;
  invalidate(f: SceneFile): void;
}

export class Residency {
  private gl: GL;
  private files: Map<string, SceneFile>;
  private host: ResidencyHost;
  readonly textures: OverviewTextures;

  /** Files holding a detail level, for eviction. */
  private detailed = new Set<SceneFile>();

  /** What those detail layers take, in bytes. */
  private detailBytes = 0;

  /** Panels this frame found needing a finer level than they hold, with the
   *  level and how large they are on screen, which decides who goes first. */
  readonly wanted = new DetailQueue<SceneFile>();

  /** Set while there is streaming left to do or a layer was just written,
   *  so the loop draws another frame. */
  streamPending = false;
  readonly arrived: Arrived[] = [];
  writeLeft = UPLOAD_BUDGET_MS;
  private baseWrites = 0;
  private detailWrites = 0;

  /** Rasterises the base overviews of a project being opened; see
   *  rasterpool.ts. Null where workers are not available. */
  private pool: RasterPool | null = sharedPool();

  frameWrites = 0;
  private evictFrame = -1;

  /** Panels holding detail, most recently drawn first, so `pop` takes the
   *  one drawn longest ago. */
  private evictQueue: SceneFile[] = [];

  constructor(gl: GL, files: Map<string, SceneFile>, colours: number[], host: ResidencyHost) {
    this.gl = gl;
    this.files = files;
    this.host = host;
    this.textures = new OverviewTextures(gl, colours);
  }

  /**
   * Put a version of a file's overview on screen: `data` at the panel's
   * column width, into the base and, when `detail` is a level, a finer layer.
   *
   * Rasterised on the workers where there are some, into layers of its own,
   * and swapped in whole when the last of them is back: until then the panel
   * keeps drawing the version it had, rows, layers and lines together. A
   * newer write supersedes one still out, which gives its layers back.
   */
  write(f: SceneFile, data: FileData, detail: number | null, base: boolean): void {
    this.cancelWrite(f);
    if (data !== f.data) f.sig = signatures(data.lineCount, data.lineCols, data.spanStart, data.spans);
    if (f.node.stub) {
      this.show(f, data, f.rows);
      return;
    }
    const cols = f.node.geom.cols;
    const rows = wrapOffsets(data.lineCols, cols);
    const total = rows[data.lineCount];
    const w: PendingWrite = { data, cols, rows, base: null, detail: null, left: 0 };
    if (base) {
      w.base = this.textures.allocate(total, BASE_LEVEL);
      w.left++;
      this.baseWrites++;
    }
    if (detail !== null) {
      w.detail = this.textures.allocate(total, detail);
      this.detailBytes += this.textures.slotBytes(w.detail);
      w.left++;
      if (!base) this.detailWrites++;
    }
    f.writing = w;
    for (const slot of [w.base, w.detail]) {
      if (!slot) continue;
      if (this.pool) {
        this.textures.rasterAsync(this.pool, slot, data, cols, rows, (levels) => {
          this.arrived.push({ f, w, slot, levels });
          this.host.changed();
        });
      } else {
        this.textures.write(slot, data, cols, rows);
        if (--w.left === 0) this.landed(f, w);
      }
    }
  }

  /** A new frame's budget, spent first on what the workers sent back. */
  startWrites(): void {
    this.writeLeft = UPLOAD_BUDGET_MS;
    this.uploadArrived();
  }

  /** What is left of this frame's budget, for the caller handing over files. */
  writeBudget(): number {
    return this.writeLeft;
  }

  spendWrites(ms: number): void {
    this.writeLeft -= ms;
  }

  uploadArrived(): void {
    const t0 = performance.now();
    const q = this.arrived;
    let i = 0;
    while (i < q.length && performance.now() - t0 < this.writeLeft) {
      const a = q[i];
      const l = a.levels.pop();
      if (l && !a.slot.released) this.textures.upload(a.slot, l.level, l.w, l.h, l.data);
      if (l && a.levels.length > 0) continue;
      i++;
      if (!a.slot.released && --a.w.left === 0) this.landed(a.f, a.w);
    }
    q.splice(0, i);
    this.writeLeft -= performance.now() - t0;
  }

  private landed(f: SceneFile, w: PendingWrite): void {
    this.settleWrite(w);
    f.writing = null;
    if (this.files.get(f.node.path) !== f || f.node.stub) {
      this.releaseWrite(w);
      return;
    }
    if (w.cols !== f.node.geom.cols) {
      this.releaseWrite(w);
      this.write(f, w.data, w.detail?.level ?? null, w.base !== null);
      return;
    }
    if (w.base) {
      this.textures.release(f.slot);
      f.slot = w.base;
      f.wroteRows = w.rows[w.data.lineCount];
      f.wroteCols = w.cols;
      if (!w.detail) this.dropDetail(f);
    }
    if (w.detail) {
      this.dropDetail(f);
      f.detail = w.detail;
      this.detailed.add(f);
    }
    this.show(f, w.data, w.rows);
    f.ready = true;
    if (w.base) this.host.invalidate(f);
    this.host.changed();
  }

  private show(f: SceneFile, data: FileData, rows: Uint32Array): void {
    f.data = data;
    f.state = aggregateState(data);
    f.family = familyOf(data.langId);
    f.rows = rows;
  }

  cancelWrite(f: SceneFile): void {
    const w = f.writing;
    if (!w) return;
    f.writing = null;
    this.settleWrite(w);
    this.releaseWrite(w);
  }

  private settleWrite(w: PendingWrite): void {
    if (w.base) this.baseWrites--;
    else if (w.detail) this.detailWrites--;
  }

  private releaseWrite(w: PendingWrite): void {
    if (w.base) this.textures.release(w.base);
    if (w.detail) {
      this.detailBytes -= this.textures.slotBytes(w.detail);
      this.textures.release(w.detail);
    }
  }

  /** The workers have as much as they can use; hand over more later. */
  rasterSaturated(): boolean {
    return this.pool?.saturated ?? false;
  }

  streaming(): boolean {
    return this.streamPending || this.detailWrites > 0;
  }

  /** Overviews still out on a worker, other than detail streaming in. */
  rasterBusy(): boolean {
    return this.baseWrites > 0;
  }

  /** Detail held and allowed, in bytes, and how many panels hold it. */
  detailStats(): { bytes: number; budget: number; files: number } {
    return { bytes: this.detailBytes, budget: this.detailBudget(), files: this.detailed.size };
  }

  /** Give a file's detail layer back. */
  dropDetail(f: SceneFile): void {
    if (!f.detail) return;
    this.detailBytes -= this.textures.slotBytes(f.detail);
    this.textures.release(f.detail);
    f.detail = null;
    this.detailed.delete(f);
  }

  /** Detail may take this many bytes, from the size of the drawing buffer. */
  private detailBudget(): number {
    const { gl } = this;
    return Math.max(64 << 20, DETAIL_BYTES_PER_PIXEL * gl.drawingBufferWidth * gl.drawingBufferHeight);
  }

  /**
   * Free detail until `bytes` more fit the budget, from the panels drawn
   * longest ago. Never one drawn this frame: taking what is on screen to
   * make room for something else on screen only moves the blur around.
   */
  private evict(bytes: number, frame: number): boolean {
    const budget = this.detailBudget();
    if (this.detailBytes + bytes <= budget) return true;
    // Sorted once per frame, when it is first needed, and walked from there:
    // sorting per write was the whole cost of a frame that streamed a few
    // hundred layers into a full budget.
    if (this.evictFrame !== frame) {
      this.evictFrame = frame;
      this.evictQueue = [...this.detailed].filter((f) => f.shownAt !== frame);
      this.evictQueue.sort((a, b) => b.drawnAt - a.drawnAt);
    }
    while (this.evictQueue.length > 0) {
      const f = this.evictQueue.pop()!;
      if (!f.detail) continue;
      this.dropDetail(f);
      if (this.detailBytes + bytes <= budget) return true;
    }
    return false;
  }

  /**
   * Write the detail this frame asked for, largest panels first, inside the
   * time budget and the byte budget.
   */
  stream(frame: number): void {
    const wanted = this.wanted;
    this.streamPending = false;
    if (wanted.size === 0) return;
    // Not while a project is still being opened, whose bases go to the
    // workers first.
    if (this.rasterBusy()) {
      this.streamPending = true;
      return;
    }
    // Kept from one frame to the next until written, rather than rebuilt from
    // what each frame drew: at rest the far view draws its rest image and no
    // panels, so a list rebuilt per frame was empty after the first, and the
    // detail stopped streaming after fifteen files out of ten thousand.
    const t0 = performance.now();
    while (wanted.size > 0) {
      if (performance.now() - t0 > this.writeLeft) {
        this.streamPending = true;
        break;
      }
      const { key: f, level } = wanted.take()!;
      // Gone, or rewritten since it was asked for.
      if (this.files.get(f.node.path) !== f || f.node.stub || f.writing) continue;
      if (f.detail && f.detail.level <= level) continue;
      const rows = f.rows[f.data.lineCount];
      const bytes = this.textures.bytesFor(rows, level);
      const freed = f.detail ? this.textures.slotBytes(f.detail) : 0;
      if (!this.evict(bytes - freed, frame)) {
        // The budget is full of what is on screen; the rest waits for the
        // view to change rather than being asked for every frame.
        wanted.clear();
        break;
      }
      this.write(f, f.data, level, false);
      this.frameWrites++;
      this.streamPending = true;
    }
  }
}

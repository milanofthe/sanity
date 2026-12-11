import { Camera } from '$lib/canvas/camera';
import { advanceClock, clock, holdClock, releaseClock } from '$lib/canvas/clock';
import {
  computeLayout, layoutStats,
  type DirNode, type FileEntry, type FileNode, type Layout, type LayoutStats,
} from '$lib/canvas/layout/tree';
import { LayoutClient, type Placed } from '$lib/canvas/layout/client';
import { branchHues, type SizedFile } from '$lib/canvas/dirlabels';
import { decodeFile, type FileData } from '$lib/canvas/data/wire';
import { createContext } from '$lib/canvas/renderer/gl';
import { MediaTextures } from '$lib/canvas/renderer/mediatex';
import { Resampler } from '$lib/canvas/renderer/resample';
import { Scene, type FrameStats, type TextSource } from '$lib/canvas/renderer/scene';
import { metrics, timing } from '$lib/metrics';
import {
  bandsFromQuery, lodBands, lodName, lodWeights, setBands, type LodName,
} from '$lib/canvas/lod';
import { rank, type Ranked } from '$lib/canvas/search';
import { flashAt, markAt } from '$lib/canvas/recency';
import { countHits, type FileHits } from '$lib/canvas/content';
import { DATA_HUES, readPalette, type Palette } from '$lib/theme';

export type { LodName };

export interface CanvasStats {
  files: number;
  totalLines: number;
  visibleFiles: number;
  lod: LodName;
  pxPerLine: number;
  quads: number;
  cpuMs: number;
  frameMs: number;
  vramMb: number;
  fill: number;
  indexing: number;
  bands: string;
  settling: boolean;
  gapMs: number;
  uploads: number;
  uploadMs: number;
  advanceMs: number;
  pictureMs: number;
  scene: FrameStats | null;
}

export interface RepoSource {
  entries: FileEntry[];
  projectFiles: readonly SizedFile[];
  payload(path: string): ArrayBuffer | undefined;
  text: TextSource;
  find?: (query: string, capPerFile: number) => Promise<FileHits[]>;
  ready?: () => Promise<void>;
  imageBytes?: (path: string, level: number) => Promise<ArrayBuffer | null>;
}

const FOLLOW_FIT_S = 0.3;

const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 24;

const APPEAR_STEADY_MS = 34;
const APPEAR_HOLD_MAX_MS = 2000;

const HITS_PER_FILE = 64;
const MIN_CONTENT_QUERY = 3;

const LINE_CONTEXT = 14;

const MIN_HEADER_PX = 6;
const CLICK_SLOP_PX = 2;

type CameraKeep = Pick<Camera, 'x' | 'y' | 'zoom' | 'vw' | 'vh' | 'dpr'>;

export interface LaidOutTree {
  root: DirNode;
  hues: Map<string, number>;
}

export interface ContentResult {
  files: number;
  shown: number;
  total: number;
  stale: boolean;
}

export interface ImageRequest {
  width: number;
  height: number;
  region: 'view' | 'project';
}

const MAX_IMAGE_EDGE = 8192;

const CAPTURE_TRIES = 60;

// Why the canvas draws on demand, and how it opens a project: https://github.com/milanofthe/sanity/issues/95
export class CanvasApp {
  readonly cam = new Camera();
  private gl: WebGL2RenderingContext;
  private scene: Scene | null = null;
  private languageTint = false;
  private dirLabels = false;
  private layout: Layout | null = null;
  private layouts = new LayoutClient((id, p) => this.place(id, p));
  private placing: { id: number; done: () => void }[] = [];
  private freshScene = false;
  private pal: Palette;

  private pending: string[] = [];
  private decoded = new Map<string, FileData>();
  private decodedFrom = new Map<string, ArrayBuffer>();
  private nodeByPath = new Map<string, FileNode>();
  private uploaded = 0;

  private raf = 0;
  private dirty = true;
  private running = false;
  drawn = 0;
  skipped = 0;
  private shownAt = { x: 0, y: 0, zoom: 0 };
  private lastFrame = performance.now();
  private observer: ResizeObserver;
  private dragging = false;
  private moved = false;
  private hovered: FileNode | null = null;
  private hoverPath: string | null = null;

  onOpenFile: ((path: string) => void) | null = null;
  onContextMenu: ((at: { x: number; y: number; path: string | null }) => void) | null = null;

  private fill = 0;
  freshLayout: { stats: LayoutStats; passes: number; ms: number } | null = null;
  private frameMs = 16.7;
  stats: CanvasStats = {
    files: 0, totalLines: 0, visibleFiles: 0, lod: 'structure', pxPerLine: 0,
    quads: 0, cpuMs: 0, frameMs: 0, vramMb: 0, fill: 0, indexing: 0, bands: '',
    settling: false, gapMs: 0, uploads: 0, uploadMs: 0, advanceMs: 0, pictureMs: 0, scene: null,
  };
  private pictureMsWas = 0;

  onStats: ((s: CanvasStats) => void) | null = null;
  onLayout: ((tree: LaidOutTree) => void) | null = null;
  onHover: ((path: string | null) => void) | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    this.gl = createContext(canvas);
    this.pal = readPalette();
    const override = bandsFromQuery(location.search);
    if (override) setBands(override);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
    this.attachInput();
    this.watchContext();

    (window as unknown as { __sanity: unknown }).__sanity = {
      app: this,
      zoomTo: (zoom: number) => {
        this.cam.zoom = zoom;
        if (this.layout) {
          this.cam.x = this.layout.root.w * 0.5;
          this.cam.y = this.layout.root.h * 0.35;
        }
        this.invalidate();
      },
      bench: (seconds = 12, onFrame?: (s: CanvasStats) => void) => this.bench(seconds, onFrame),
      relayout: () => (this.lastSource ? this.open(this.lastSource) : Promise.resolve()),
      computeLayout,
      layoutStats,
      decoded: () => this.decoded,
      lodWeights,
      setBands,
      lodBands,
      flashAt,
      markAt,
      ready: () => this.lastSource?.ready?.() ?? Promise.resolve(),
    };
  }

  private resize(): void {
    if (this.capturing) return;
    this.invalidate();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (w === 0 || h === 0) return;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.cam.resize(w, h, this.layout?.bounds ?? null);
    this.cam.dpr = dpr;
    this.drawNow();
  }

  open(source: RepoSource, keepView = false, filling = false): Promise<void> {
    this.invalidate();
    this.lastSource = source;
    this.freshScene ||= !keepView || this.scene === null;

    const was = this.decoded;
    const wasFrom = this.decodedFrom;
    this.decoded = new Map();
    this.decodedFrom = new Map();
    for (const e of source.entries) {
      const buf = source.payload(e.path);
      if (!buf) continue;
      const same = wasFrom.get(e.path) === buf ? was.get(e.path) : undefined;
      this.decoded.set(e.path, same ?? decodeFile(buf));
      this.decodedFrom.set(e.path, buf);
    }

    const id = this.layouts.request(
      source.entries.map((e) => ({ ...e, lineCols: e.lineCols ?? this.decoded.get(e.path)?.lineCols })),
      { w: this.cam.vw, h: this.cam.vh },
      keepView && (this.scene !== null || this.layouts.busy),
      filling,
    );
    if (!this.layouts.busy) return Promise.resolve();
    return new Promise((done) => this.placing.push({ id, done }));
  }

  private place(id: number, placed: Placed): void {
    const source = this.lastSource!;
    const reuse = !this.freshScene && this.scene !== null;
    this.freshScene = false;
    this.invalidate();
    if (!reuse) {
      this.scene?.dispose();
      this.scene = null;
      this.handled = false;
    }
    this.hovered = null;
    this.layout = placed.layout;
    this.nodeByPath = new Map(this.layout.files.map((f) => [f.path, f]));
    this.fill = placed.stats.fill;
    if (!this.layout.continued) this.freshLayout = { stats: placed.stats, passes: placed.passes, ms: placed.ms };

    if (reuse && this.scene) {
      this.pending = this.scene.relayout(this.layout);
    } else {
      this.scene = new Scene(this.gl, this.layout, source.text, this.pal);
      this.scene.onChange = () => this.invalidate();
      this.scene.tintLanguages = this.languageTint;
      this.scene.labels = this.dirLabels;
      if (source.imageBytes) {
        this.scene.media = new MediaTextures(
          this.gl,
          source.imageBytes,
          () => this.invalidate(),
          undefined,
          new Resampler(this.gl),
          timing.lodFade * 1000,
        );
      }
      const files = this.layout.files;
      this.pending = [
        ...files.filter((f) => !f.media).map((f) => f.path),
        ...files.filter((f) => f.media).map((f) => f.path),
      ];
      this.fit(0);
      this.scene.holdAppear = true;
      this.appearHeldAt = performance.now();
      this.appearQuiet = 0;
    }
    this.uploaded = 0;
    const hues = branchHues(
      source.projectFiles, this.layout.dirs.map((d) => d.path), DATA_HUES,
    );
    this.scene.setBranches(hues);
    this.onLayout?.({ root: this.layout.root, hues });
    const done = this.placing.filter((w) => w.id <= id);
    this.placing = this.placing.filter((w) => w.id > id);
    for (const w of done) w.done();
  }

  // Why a batch is sorted into three cases here: https://github.com/milanofthe/sanity/issues/95
  async applyBatch(
    fresh: Iterable<[string, FileData]>,
    removed: string[],
    relayout: () => Promise<void>,
    warm = true,
  ): Promise<boolean> {
    const deferred: [string, FileData][] = [];
    const created: string[] = [];

    const inPlace: [string, FileData][] = [];
    for (const [path, data] of fresh) {
      if (!this.scene?.has(path)) {
        created.push(path);
        continue;
      }
      if (!this.fitsInPlace(path, data)) {
        deferred.push([path, data]);
        continue;
      }
      inPlace.push([path, data]);
    }

    const structural = created.length > 0 || deferred.length > 0 || removed.length > 0;
    if (!structural) {
      const delays = this.waveDelays(inPlace.map(([p]) => p));
      for (const [path, data] of inPlace) this.touch(path, data, warm, delays.get(path) ?? 0);
      return false;
    }

    await relayout();
    const delays = this.waveDelays([...inPlace, ...deferred].map(([p]) => p).concat(created));
    for (const [path, data] of [...inPlace, ...deferred]) this.touch(path, data, warm, delays.get(path) ?? 0);
    if (warm) this.scene?.changes.markCreated(created, delays);
    this.invalidate();
    return true;
  }

  relayout(source?: RepoSource): Promise<void> {
    const use = source ?? this.lastSource;
    return use ? this.open(use, true) : Promise.resolve();
  }

  settling(): boolean {
    return (
      this.pending.length > 0
      || this.layouts.busy
      || (this.scene?.animating ?? false)
      || (this.scene?.changes.changing ?? false)
      || (this.scene?.media?.fading() ?? false)
      || (this.scene?.residency.rasterBusy() ?? false)
      || this.cam.flying
    );
  }

  changedCount(): number {
    return this.scene?.changes.changedCount() ?? 0;
  }

  recentCount(): number {
    return this.scene?.changes.recentCount() ?? 0;
  }

  fitsInPlace(path: string, data: FileData): boolean {
    return this.scene?.fits(path, data) ?? false;
  }

  lastSource: RepoSource | null = null;

  fit(seconds = 0.45): void {
    if (!this.layout) return;
    this.invalidate();
    if (seconds <= 0) this.cam.fit(...this.layout.bounds);
    else this.cam.flyToRect(...this.layout.bounds, seconds);
  }

  search(query: string): Ranked[] {
    const q = query.trim();
    if (!this.layout || !this.scene) return [];
    this.current = null;
    if (!q) {
      this.matches = [];
      this.hitFiles = [];
      this.findToken++;
      this.scene.setHits(new Map(), null);
      this.scene.setSearch(null);
      this.invalidate();
      return [];
    }
    this.matches = rank(q, this.layout.files.map((f) => f.path));
    this.applyLit();
    return this.matches;
  }

  async findText(query: string, capPerFile = HITS_PER_FILE): Promise<ContentResult> {
    const q = query.trim();
    const token = ++this.findToken;
    if (!this.lastSource?.find || q.length < MIN_CONTENT_QUERY) {
      this.hitFiles = [];
      this.applyLit();
      return { files: 0, shown: 0, total: 0, stale: false };
    }
    let files: FileHits[] = [];
    try {
      files = await this.lastSource.find(q, capPerFile);
    } catch {
      files = [];
    }
    if (token !== this.findToken) return { files: 0, shown: 0, total: 0, stale: true };
    files = files.filter((f) => this.nodeByPath.has(f.path));
    const order = new Map(this.layout?.files.map((f, i) => [f.path, i]) ?? []);
    files.sort((a, b) => (order.get(a.path) ?? 1e9) - (order.get(b.path) ?? 1e9));
    this.hitFiles = files;
    this.applyLit();
    const { shown, total } = countHits(files);
    return { files: files.length, shown, total, stale: false };
  }

  get hits(): { path: string; line: number; col: number }[] {
    const out: { path: string; line: number; col: number }[] = [];
    for (const f of this.hitFiles) {
      for (let k = 0; k < f.at.length; k += 2) {
        out.push({ path: f.path, line: f.at[k], col: f.at[k + 1] });
      }
    }
    return out;
  }

  get steps(): { path: string; line: number | null }[] {
    const out: { path: string; line: number | null }[] = [];
    for (const m of this.matches) out.push({ path: m.path, line: null });
    for (const h of this.hits) out.push({ path: h.path, line: h.line });
    return out;
  }

  focusMatch(index: number): string | null {
    const steps = this.steps;
    if (steps.length === 0) return null;
    const at = ((index % steps.length) + steps.length) % steps.length;
    const step = steps[at];
    if (step.line === null) {
      this.current = null;
      this.applyLit();
      this.focusFile(step.path);
    } else {
      this.current = { path: step.path, line: step.line };
      this.applyLit();
      this.focusLine(step.path, step.line);
    }
    return step.path;
  }

  focusLine(path: string, line: number): void {
    const rect = this.scene?.lineRect(path, line);
    if (!rect) {
      this.focusFile(path);
      return;
    }
    const [x, y, w] = rect;
    const half = metrics.lineHeight * LINE_CONTEXT;
    this.invalidate();
    this.cam.flyToRect(x, y - half, x + w, y + metrics.lineHeight + half, 0.5);
  }

  private matches: Ranked[] = [];
  private hitFiles: FileHits[] = [];
  private current: { path: string; line: number } | null = null;
  private findToken = 0;

  private applyLit(): void {
    if (!this.scene) return;
    const lit = new Set<string>();
    for (const m of this.matches) lit.add(m.path);
    const hits = new Map<string, number[]>();
    for (const f of this.hitFiles) {
      lit.add(f.path);
      hits.set(f.path, f.at);
    }
    this.scene.setHits(hits, this.current);
    this.scene.setSearch(this.matches.length > 0 || this.hitFiles.length > 0 ? lit : null);
    this.invalidate();
  }

  focusFile(path: string, seconds = 0.5): void {
    const node = this.nodeByPath.get(path);
    if (!node) return;
    this.invalidate();
    const pad = metrics.lineHeight * 2;
    this.cam.flyToRect(
      node.x - pad, node.y - pad, node.x + node.w + pad, node.y + node.h + pad, seconds,
    );
  }

  focusDir(path: string, seconds = 0.5): void {
    const d = this.layout?.dirs.find((x) => x.path === path);
    if (!d) return;
    this.invalidate();
    this.cam.flyToRect(d.x, d.y, d.x + d.w, d.y + d.h, seconds);
  }

  fileAt(sx: number, sy: number): FileNode | null {
    if (!this.layout) return null;
    const [wx, wy] = this.cam.screenToWorld(sx, sy);
    for (const f of this.layout.files) {
      if (wx >= f.x && wx <= f.x + f.w && wy >= f.y && wy <= f.y + f.h) return f;
    }
    return null;
  }

  private watchContext(): void {
    this.canvas.addEventListener('webglcontextlost', (e) => {
      // A lost context is restored only if this event is cancelled: https://registry.khronos.org/webgl/specs/latest/1.0/#CONTEXT_LOST
      e.preventDefault();
      this.contextLost = true;
      this.running = false;
      cancelAnimationFrame(this.raf);
      this.onContext?.(true);
      console.warn('webgl context lost, waiting for it to come back');
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this.onContext?.(false);
      console.warn('webgl context restored, rebuilding the scene');
      this.scene = null;
      this.resize();
      if (this.lastSource) this.open(this.lastSource, true);
    });
  }

  contextLost = false;
  onContext: ((lost: boolean) => void) | null = null;

  diagnostics(): string {
    const gl = this.gl;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const lines = [
      `sanity ${location.href}`,
      `renderer   ${dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown'}`,
      `vendor     ${dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : 'unknown'}`,
      `window     ${window.innerWidth}x${window.innerHeight} css at dpr ${window.devicePixelRatio}`,
      `drawing    ${gl.drawingBufferWidth}x${gl.drawingBufferHeight}`,
      `limits     texture ${gl.getParameter(gl.MAX_TEXTURE_SIZE)}, `
        + `array layers ${gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)}, `
        + `units ${gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)}, `
        + `uniform vectors ${gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS)}`,
      `context    ${this.contextLost ? 'LOST' : 'ok'}`,
      `scene      ${this.stats.files} files, ${this.stats.visibleFiles} visible, `
        + `${this.stats.lod} at ${this.stats.pxPerLine.toFixed(2)} px/line`,
      `frame      ${this.stats.quads} quads, ${this.stats.cpuMs.toFixed(2)} ms cpu, `
        + `${this.stats.frameMs.toFixed(1)} ms, ${this.stats.vramMb.toFixed(0)} MB`,
    ];
    return lines.join('\n');
  }

  fillIn(paths: string[]): void {
    const source = this.lastSource;
    if (!source || !this.scene) return;
    for (const path of paths) {
      const buf = source.payload(path);
      if (!buf) continue;
      this.decoded.set(path, decodeFile(buf));
      if (this.nodeByPath.has(path)) this.pending.push(path);
    }
    this.invalidate();
  }

  private handled = false;

  followFit(): void {
    if (!this.handled) this.fit(FOLLOW_FIT_S);
  }

  invalidate(): void {
    this.dirty = true;
    if (this.capturing) return;
    if (!this.running) {
      this.running = true;
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  setLanguageTint(on: boolean): void {
    this.languageTint = on;
    if (this.scene) this.scene.tintLanguages = on;
    this.invalidate();
  }

  setDirLabels(on: boolean): void {
    this.dirLabels = on;
    if (this.scene) this.scene.labels = on;
    this.invalidate();
  }

  refreshTheme(): void {
    this.invalidate();
    this.pal = readPalette();
    this.scene?.setPalette(this.pal);
  }

  repaintTheme(): void {
    this.refreshTheme();
    this.drawNow();
  }

  private drawNow(): void {
    if (this.capturing || !this.scene) return;
    cancelAnimationFrame(this.raf);
    this.running = true;
    this.dirty = true;
    this.frame(performance.now());
  }

  touch(path: string, data?: FileData, warm = true, delay = 0): void {
    this.invalidate();
    this.scene?.changes.touch(path, data, warm, delay);
  }

  private waveDelays(paths: string[]): Map<string, number> {
    const out = new Map<string, number>();
    const at: [string, number][] = [];
    for (const p of paths) {
      const n = this.nodeByPath.get(p);
      if (n) at.push([p, n.x + n.w / 2 + n.y + n.h / 2]);
    }
    if (at.length < 2) return out;
    const lo = Math.min(...at.map(([, d]) => d));
    const hi = Math.max(...at.map(([, d]) => d));
    for (const [p, d] of at) out.set(p, hi > lo ? ((d - lo) / (hi - lo)) * timing.batchWave : 0);
    return out;
  }

  private headerAt(sx: number, sy: number): FileNode | null {
    if (!this.layout) return null;
    if (metrics.titleHeight * this.cam.zoom < MIN_HEADER_PX) return null;
    const [wx, wy] = this.cam.screenToWorld(sx, sy);
    for (const f of this.layout.files) {
      if (f.stub) continue;
      if (wx < f.x || wx > f.x + f.w) continue;
      if (wy < f.y || wy > f.y + metrics.titleHeight) continue;
      return f;
    }
    return null;
  }

  private fitAt(sx: number, sy: number): void {
    if ((this.scene?.dirLabels.labelAt(sx, sy) ?? null) !== null) return;
    this.handled = true;
    const hit = this.fileAt(sx, sy);
    if (hit) this.focusFile(hit.path);
    else this.fit();
  }

  private attachInput(): void {
    const c = this.canvas;
    const local = (e: PointerEvent): [number, number] => {
      const r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    const down = new Map<number, [number, number]>();
    let lastTap = { t: 0, x: 0, y: 0 };

    c.addEventListener('pointerdown', (e) => {
      down.set(e.pointerId, local(e));
      c.setPointerCapture(e.pointerId);
      if (down.size === 1) {
        this.dragging = true;
        this.moved = false;
      } else {
        this.moved = true;
      }
    });
    const lift = (e: PointerEvent) => {
      down.delete(e.pointerId);
      if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId);
      if (down.size === 0) this.dragging = false;
    };
    c.addEventListener('pointercancel', lift);
    c.addEventListener('pointerup', (e) => {
      const wasDrag = this.moved || down.size > 1;
      lift(e);
      if (wasDrag) return;
      if (e.pointerType === 'touch') {
        const [x, y] = local(e);
        const now = performance.now();
        const again = now - lastTap.t < DOUBLE_TAP_MS && Math.hypot(x - lastTap.x, y - lastTap.y) < DOUBLE_TAP_PX;
        lastTap = again ? { t: 0, x: 0, y: 0 } : { t: now, x, y };
        if (again) {
          this.fitAt(x, y);
          return;
        }
      }
      const dir = this.scene?.dirLabels.labelAt(...local(e)) ?? null;
      if (dir !== null) {
        this.focusDir(dir);
        return;
      }
      const hit = this.headerAt(...local(e));
      if (hit) this.onOpenFile?.(hit.path);
    });
    c.addEventListener('pointermove', (e) => {
      const was = down.get(e.pointerId);
      if (this.dragging && was) {
        const now = local(e);
        this.handled = true;
        if (down.size >= 2) {
          const [a, b] = [...down.values()].slice(0, 2);
          const other = a === was ? b : a;
          const mid0 = [(was[0] + other[0]) / 2, (was[1] + other[1]) / 2];
          const mid1 = [(now[0] + other[0]) / 2, (now[1] + other[1]) / 2];
          const d0 = Math.hypot(was[0] - other[0], was[1] - other[1]);
          const d1 = Math.hypot(now[0] - other[0], now[1] - other[1]);
          this.cam.panBy(mid1[0] - mid0[0], mid1[1] - mid0[1]);
          if (d0 > 0 && d1 > 0) this.cam.zoomAt(mid1[0], mid1[1], d1 / d0);
        } else {
          const dx = now[0] - was[0];
          const dy = now[1] - was[1];
          if (Math.abs(dx) + Math.abs(dy) > CLICK_SLOP_PX) this.moved = true;
          this.cam.panBy(dx, dy);
        }
        down.set(e.pointerId, now);
        this.invalidate();
        return;
      }
      const onLabel = (this.scene?.dirLabels.labelAt(...local(e)) ?? null) !== null;
      const hit = onLabel ? null : this.headerAt(...local(e));
      if (hit !== this.hovered) {
        this.invalidate();
        this.hovered = hit;
        if (this.scene) this.scene.hoveredPath = hit?.path ?? null;
      }
      c.style.cursor = hit || onLabel ? 'pointer' : '';
      const over = this.fileAt(...local(e));
      if (over?.path !== this.hoverPath) {
        this.hoverPath = over?.path ?? null;
        this.onHover?.(this.hoverPath);
      }
    });
    c.addEventListener('pointerleave', () => {
      this.invalidate();
      this.hovered = null;
      if (this.scene) this.scene.hoveredPath = null;
      c.style.cursor = '';
      if (this.hoverPath !== null) {
        this.hoverPath = null;
        this.onHover?.(null);
      }
    });

    c.addEventListener('dblclick', (e) => {
      const r = c.getBoundingClientRect();
      this.fitAt(e.clientX - r.left, e.clientY - r.top);
    });

    c.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const sx = e.clientX - r.left;
      const sy = e.clientY - r.top;
      this.onContextMenu?.({
        x: e.clientX,
        y: e.clientY,
        path: this.fileAt(sx, sy)?.path ?? null,
      });
    });
    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const r = c.getBoundingClientRect();
        this.handled = true;
        this.cam.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0022));
        this.invalidate();
      },
      { passive: false },
    );
  }

  private appearHeldAt = 0;
  private appearQuiet = 0;

  // Why the arrival waits for steady frames: https://github.com/milanofthe/sanity/issues/95
  private releaseAppear(frameMs: number): void {
    const s = this.scene;
    if (!s?.holdAppear) return;
    const written = this.pending.length === 0 && !s.residency.rasterBusy();
    this.appearQuiet = written && frameMs < APPEAR_STEADY_MS ? this.appearQuiet + 1 : 0;
    if (this.appearQuiet >= 3 || performance.now() - this.appearHeldAt > APPEAR_HOLD_MAX_MS) {
      s.holdAppear = false;
    }
  }

  private uploadBudget(): void {
    if (!this.scene) return;
    this.scene.residency.startWrites();
    if (!this.layout || this.pending.length === 0) return;
    const t0 = performance.now();
    while (
      this.pending.length > 0 && performance.now() - t0 < this.scene.residency.writeBudget()
      && !this.scene.residency.rasterSaturated()
    ) {
      const path = this.pending.pop()!;
      const node = this.nodeByPath.get(path);
      const data = this.decoded.get(path);
      if (node && data) this.scene.ensure(node, data);
      this.uploaded++;
    }
    this.scene.residency.spendWrites(performance.now() - t0);
  }

  private frame = (now: number): void => {
    this.cam.update(clock.now());
    const interval = now - this.lastFrame;
    const dt = Math.min(0.1, interval / 1000);
    this.frameMs = interval * 0.15 + this.frameMs * 0.85;
    this.lastFrame = now;

    const uploaded = this.pending.length;
    const tu = performance.now();
    this.uploadBudget();
    const ta = performance.now();
    this.releaseAppear(interval);

    const state = this.scene?.advance(dt) ?? { redraw: false, ticking: false };
    const advanceMs = performance.now() - ta;

    if (
      this.dirty
      || uploaded !== this.pending.length
      || this.cam.x !== this.shownAt.x
      || this.cam.y !== this.shownAt.y
      || this.cam.zoom !== this.shownAt.zoom
      || state.redraw
    ) {
      this.invalidate();
    }

    if (!this.dirty) {
      this.skipped++;
      if (state.ticking || this.pending.length > 0) {
        this.raf = requestAnimationFrame(this.frame);
        return;
      }
      this.running = false;
      return;
    }
    this.dirty = false;
    this.drawn++;
    this.shownAt.x = this.cam.x;
    this.shownAt.y = this.cam.y;
    this.shownAt.zoom = this.cam.zoom;

    const t0 = performance.now();
    if (this.scene && this.layout) {
      this.scene.render(this.cam, dt);
      const s = this.scene.stats;
      const media = this.scene.media?.stats();
      const pictureMs = media ? Math.max(0, media.uploadMs - this.pictureMsWas) : 0;
      this.pictureMsWas = media?.uploadMs ?? 0;
      this.stats = {
        files: this.layout.files.length,
        totalLines: this.layout.totalLines,
        visibleFiles: s.visibleFiles,
        lod: lodName(s.pxPerLine),
        pxPerLine: s.pxPerLine,
        quads: s.overviewQuads + s.spanQuads + s.glyphQuads + s.rectQuads,
        cpuMs: performance.now() - t0,
        frameMs: this.frameMs,
        vramMb: this.scene.gpuBytes() / 1048576,
        fill: this.fill,
        indexing: this.pending.length ? this.uploaded / this.layout.files.length : 0,
        bands:
          `${lodBands.tokensFrom}-${lodBands.tokensTo}/` +
          `${lodBands.textFrom}-${lodBands.textTo}`,
        settling: this.settling(),
        gapMs: interval,
        uploads: uploaded - this.pending.length,
        uploadMs: ta - tu,
        advanceMs,
        pictureMs,
        scene: s,
      };
      this.onStats?.(this.stats);
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  // Why an export lends the camera a viewport: https://github.com/milanofthe/sanity/issues/95
  async renderToBlob(req: ImageRequest): Promise<Blob> {
    if (!this.scene || !this.layout) throw new Error('nothing to render');
    const [maxW, maxH] = this.gl.getParameter(this.gl.MAX_VIEWPORT_DIMS) as Int32Array;
    const boxW = Math.max(64, Math.min(req.width, maxW, MAX_IMAGE_EDGE));
    const boxH = Math.max(64, Math.min(req.height, maxH, MAX_IMAGE_EDGE));

    const [rx0, ry0, rx1, ry1] =
      req.region === 'project' ? this.layout.bounds : this.cam.visibleRect();
    const cx = (rx0 + rx1) / 2;
    const cy = (ry0 + ry1) / 2;
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;
    const scale = Math.min(boxW / rw, boxH / rh);
    const width = Math.max(64, Math.round(rw * scale));
    const height = Math.max(64, Math.round(rh * scale));

    const keep = this.takeOver(this.scene, width, height);

    try {
      this.cam.zoom = scale;
      this.cam.x = cx;
      this.cam.y = cy;

      const done = () => this.pending.length === 0 && !this.settling();
      let last = performance.now();
      let stable = 0;
      for (let i = 0; i < 600 && stable < 2; i++) {
        this.uploadBudget();
        const now = performance.now();
        const dt = Math.min(0.1, (now - last) / 1000);
        last = now;
        this.scene.advance(dt);
        this.scene.render(this.cam, dt);
        await this.lastSource?.ready?.();
        await this.scene.media?.settled();
        if (done()) {
          stable++;
          continue;
        }
        stable = 0;
        await new Promise((r) => requestAnimationFrame(r));
      }

      const blob = await new Promise<Blob | null>((resolve) => {
        this.canvas.toBlob((b) => resolve(b), 'image/png');
      });
      if (blob && blob.size > 0) return blob;
      const url = this.canvas.toDataURL('image/png');
      const comma = url.indexOf(',');
      if (!url.startsWith('data:image/png') || comma < 0) {
        throw new Error('the image could not be encoded');
      }
      const raw = atob(url.slice(comma + 1));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      if (bytes.length === 0) throw new Error('the image came out empty');
      return new Blob([bytes], { type: 'image/png' });
    } finally {
      this.giveBack(keep);
    }
  }

  private capturing = false;
  private captureKeep: CameraKeep = { x: 0, y: 0, zoom: 1, vw: 1, vh: 1, dpr: 1 };

  beginCapture(width: number, height: number): HTMLCanvasElement {
    if (!this.scene || !this.layout) throw new Error('nothing to render');
    this.captureKeep = this.takeOver(this.scene, width, height);
    this.capturing = true;
    holdClock();
    this.cam.fit(...this.layout.bounds);
    return this.canvas;
  }

  private takeOver(scene: Scene, width: number, height: number): CameraKeep {
    const { x, y, zoom, vw, vh, dpr } = this.cam;
    const keep = { x, y, zoom, vw, vh, dpr };
    scene.holdAppear = false;
    cancelAnimationFrame(this.raf);
    this.running = false;
    this.canvas.width = width;
    this.canvas.height = height;
    this.cam.vw = width;
    this.cam.vh = height;
    this.cam.dpr = 1;
    this.cam.stop();
    return keep;
  }

  private giveBack(keep: CameraKeep): void {
    this.cam.stop();
    Object.assign(this.cam, keep);
    this.resize();
  }

  async captureFrame(dt: number): Promise<void> {
    if (!this.scene || !this.capturing) return;
    advanceClock(dt * 1000);
    this.cam.update(clock.now());
    let step = dt;
    for (let i = 0; i < CAPTURE_TRIES; i++) {
      this.uploadBudget();
      this.scene.advance(step);
      this.scene.render(this.cam, step);
      step = 0;
      await this.lastSource?.ready?.();
      await this.scene.media?.settled();
      const ready = this.pending.length === 0 && !this.scene.residency.rasterBusy()
        && !this.scene.detailPending();
      if (ready) return;
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  captureFit(seconds: number, inset = 0): void {
    if (!this.layout) return;
    const vh = this.cam.vh;
    this.cam.vh = vh - inset;
    const f = this.cam.fitFor(...this.layout.bounds);
    this.cam.vh = vh;
    const y = f.y + inset / 2 / f.zoom;
    if (seconds <= 0) {
      this.cam.stop();
      this.cam.x = f.x;
      this.cam.y = y;
      this.cam.zoom = f.zoom;
    } else {
      this.cam.flyTo(f.x, y, f.zoom, seconds);
    }
  }

  async captureSettle(): Promise<void> {
    await this.captureFrame(0);
    for (let i = 0; i < 600 && this.settling(); i++) await this.captureFrame(1 / 60);
  }

  forgetChanges(): void {
    this.scene?.changes.forgetChanges();
    this.invalidate();
  }

  setCaption(image: HTMLCanvasElement | OffscreenCanvas | null): void {
    this.scene?.setCaption(image);
  }

  endCapture(): void {
    if (!this.capturing) return;
    this.capturing = false;
    this.scene?.setCaption(null);
    releaseClock();
    this.giveBack(this.captureKeep);
  }

  get lineHeight(): number {
    return metrics.lineHeight;
  }

  bench(seconds = 12, onFrame?: (s: CanvasStats) => void): Promise<string> {
    return new Promise((resolve) => {
      const cpu: number[] = [];
      const wall: number[] = [];
      let seen = this.drawn;
      let last = 0;
      const t0 = performance.now();
      const fitZoom = this.layout
        ? Math.min(this.cam.vw / this.layout.root.w, this.cam.vh / this.layout.root.h)
        : 0.01;
      const step = () => {
        const t = (performance.now() - t0) / (seconds * 1000);
        if (t >= 1) {
          const pct = (xs: number[], q: number) => {
            const f = xs.slice().sort((a, b) => a - b);
            return f[Math.min(f.length - 1, Math.floor(f.length * q))];
          };
          const fmt = (xs: number[]) =>
            `median ${pct(xs, 0.5).toFixed(2)} p95 ${pct(xs, 0.95).toFixed(2)} ` +
            `p99 ${pct(xs, 0.99).toFixed(2)} max ${pct(xs, 1).toFixed(2)}`;
          const line =
            `bench over ${cpu.length} frames | cpu ms: ${fmt(cpu)} | frame ms: ${fmt(wall)}`;
          resolve(line);
          return;
        }
        const s = Math.sin(t * Math.PI);
        this.cam.zoom = fitZoom * (1 - s) + 1.6 * s;
        if (this.layout) {
          this.cam.x = this.layout.root.w * (0.15 + 0.7 * t);
          this.cam.y = this.layout.root.h * (0.2 + 0.6 * Math.sin(t * Math.PI * 2) ** 2);
        }
        this.invalidate();
        if (this.drawn !== seen) {
          seen = this.drawn;
          cpu.push(this.stats.cpuMs);
          onFrame?.(this.stats);
          const now = performance.now();
          if (last > 0) wall.push(now - last);
          last = now;
        }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.observer.disconnect();
    this.scene?.dispose();
    this.layouts.dispose();
  }
}

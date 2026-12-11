import { Camera } from '$lib/canvas/camera';
import { mediaKey } from '$lib/canvas/mediakey';
import { clock } from '$lib/canvas/clock';
import {
  BAR_INK, BASE_LEVEL, FAR_ENTER, metrics, overview, REST_QUIET_MS, timing, UPLOAD_BUDGET_MS,
} from '$lib/metrics';
import {
  applyTo, fadeOut, finished, IDENTITY, same, settleIn, slideFrom, transformFor,
  type PanelAnim, type Transform,
} from '$lib/canvas/anim';
import type { Rect } from '$lib/canvas/layout/treemap';
import { signatures, type Signature } from '$lib/canvas/linediff';
import { languageTint, lodWeights, spanBarHeight } from '$lib/canvas/lod';
import { familyColours, FAMILY_COUNT, familyOf, familyTints } from '$lib/canvas/language';
import { flashAt } from '$lib/canvas/recency';
import { NO_RUN, rowRuns } from '$lib/canvas/rowruns';
import { bandColour, dirColours, rgb } from '$lib/canvas/colour';
import { UiInk, type Palette } from '$lib/theme';
import { Kind, LineState, spanCol, spanKind, spanLen, type FileData } from '$lib/canvas/data/wire';
import {
  columnPitch, columnWidth, COLUMN_GUTTER, rowTop, textIndent, textOriginX, textOriginY,
} from '$lib/canvas/layout/panel';
import { lineAtRow, visualRowsCached, wrapOffsets } from '$lib/canvas/layout/wrap';
import { pageSheet, showsAllPages, type DirNode, type FileNode, type Layout, type MediaSize } from '$lib/canvas/layout/tree';
import { aggregateState, Changes, type LineChangeAnim } from '$lib/canvas/changes';
import { BASELINE_RATIO, GlyphAtlas } from './glyphatlas';
import type { Slot } from './codetex';
import { MediaTextures } from './mediatex';
import { isVector } from './imagedecode';
import { SpatialGrid } from '$lib/canvas/spatial';
import { FarView, LIVE, type ViewOpts, type WorldBox, EVERYWHERE } from './far';
import { Residency, type PendingWrite } from './residency';
import { LabelLayer } from './labels';
import {
  GLYPH_STRIDE, OVERVIEW_STRIDE, Passes, RECT_STRIDE, SPAN_STRIDE, writeRect, type ImageDraw,
} from './passes';
import { InstanceBuffer, textureBytes, type GL } from './gl';

export interface TextSource {
  lineText(path: string, line: number): string | null;
}

export interface SceneFile {
  node: FileNode;
  data: FileData;
  slot: Slot;
  detail: Slot | null;
  rows: Uint32Array;
  since: number;
  shownMark: number;
  state: LineState;
  family: number;
  anim: PanelAnim | null;
  leaving?: boolean;
  wroteRows: number;
  wroteCols: number;
  sig: Signature;
  change: LineChangeAnim | null;
  drawnAt: number;
  shownAt: number;
  ready: boolean;
  waited: number;
  writing: PendingWrite | null;
}

const NO_SLOT: Slot = { classIdx: 0, chunkIdx: 0, layer: 0, texRows: 0, level: BASE_LEVEL, released: true };

export interface FrameStats {
  streamMs: number;
  visibleFiles: number;
  overviewQuads: number;
  spanQuads: number;
  glyphQuads: number;
  rectQuads: number;
  pxPerLine: number;
  cpuMs: number;
  detailWrites: number;
  tiles: number;
  tileMs: number;
  restMs: number;
  far: boolean;
  tileLevel: number;
}

const CULL_MARGIN_PX = 64;

const HAIRLINE_PX = 1;
// Why a luminance step and not a wash: https://github.com/milanofthe/sanity/issues/85
const BAND_MIX = 0.12;
const CHANGE_MIX = 0.4;

const OVER_ALPHA = 2.5;

const GAP_PX = 2;
const GAP_OF_LINE = 0.16;

const SEARCH_DIM = 0.22;

const HIT_MIX = 0.22;
const HIT_MIX_CURRENT = 0.55;

const FLASH_WASH = 0.55;

// Why an arrival waits for its detail: https://github.com/milanofthe/sanity/issues/85
const ARRIVAL_WAIT_S = 0.8;

// Why a picture keeps off the edge of its panel: https://github.com/milanofthe/sanity/issues/85
const MEDIA_INSET_PX = 2;

export function mediaArea(n: FileNode, zoom: number): { left: number; top: number; availW: number; availH: number } {
  const inset = Math.min(MEDIA_INSET_PX / zoom, Math.min(n.w, n.h) / 6);
  const padX = Math.max(metrics.panelPadX, inset);
  const padBottom = Math.max(metrics.panelPadY, inset);
  const top = Math.max(metrics.titleHeight + metrics.panelPadY, inset);
  return {
    left: n.x + padX,
    top: n.y + top,
    availW: n.w - 2 * padX,
    availH: n.h - top - padBottom,
  };
}

// Why small pictures and pages are not asked for: https://github.com/milanofthe/sanity/issues/85
const MEDIA_MIN_PX = 4;

export const PAGE_MIN_PX = 24;

const STUB_MIN_PX = 1.5;

const DIR_BORDER_PX = 6;
const DIR_BORDER_MIN_PX = 2;

function titleFade(zoom: number): number {
  const px = metrics.titleHeight * zoom;
  return Math.min(1, Math.max(0, (px - 5) / 4));
}

function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

export class Scene {
  private gl: GL;
  private passes: Passes;
  readonly residency: Residency;
  readonly farView: FarView;
  readonly dirLabels: LabelLayer;
  readonly changes: Changes<SceneFile>;

  media: MediaTextures | null = null;
  private dpr = 1;
  private imageDraws: ImageDraw[] = [];
  private camNow: Camera | null = null;
  private camWas = { x: 0, y: 0, zoom: 0 };
  private cameraStill = false;
  private zoomedAt = 0;
  private zoomStill = false;

  private bgRects: InstanceBuffer;
  private fgRects: InstanceBuffer;
  private overviewByChunk = new Map<string, InstanceBuffer>();
  private spans: InstanceBuffer;
  private glyphs: InstanceBuffer;

  private caption: { tex: WebGLTexture; w: number; h: number } | null = null;

  setCaption(image: HTMLCanvasElement | OffscreenCanvas | null): void {
    const { gl } = this;
    if (!image) {
      if (this.caption) gl.deleteTexture(this.caption.tex);
      this.caption = null;
      return;
    }
    const tex = this.caption?.tex ?? gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.caption = { tex, w: image.width, h: image.height };
  }

  private drawCaption(cam: Camera): void {
    const c = this.caption;
    if (!c) return;
    const { gl } = this;
    const h = c.h / cam.dpr;
    this.passes.bindScreenTexture(this.passes.screen(cam), c.tex, c.w, c.h, [0, 0, 1, 1], [0, cam.vh - h, c.w / cam.dpr, h]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private branch = new Map<string, number>();

  setBranches(hues: Map<string, number>): void {
    this.branch = hues;
  }

  atlas: GlyphAtlas;

  private kindFlat: Float32Array;
  private spanFlat: Float32Array;

  files = new Map<string, SceneFile>();
  // Why a spatial grid: https://github.com/milanofthe/sanity/issues/85
  private fileGrid = new SpatialGrid([]);
  private dirGrid = new SpatialGrid([]);
  private byNode: (SceneFile | undefined)[] = [];
  private nodeIndex = new Map<string, number>();
  private dirIndex = new Map<string, number>();
  private animated = new Set<SceneFile>();
  private leaving = new Set<SceneFile>();
  private nearFiles: number[] = [];
  private nearDirs: number[] = [];
  private frameNo = 0;
  private passNo = 0;
  private offscreen = false;
  private lacking = false;

  private tintWas = false;
  private mediaGrid = new SpatialGrid([]);
  private mediaIdx: number[] = [];
  private nearMedia: number[] = [];

  private wasMoving = false;
  hoveredPath: string | null = null;

  labels = false;
  private labelsWas = false;

  sharpen = true;
  exactGlyphAtlas = true;
  tintLanguages = false;
  private langTint = 0;
  private familyFlat = new Float32Array(FAMILY_COUNT * 3);

  private matched: Set<string> | null = null;
  private matchedDirs = new Set<string>();
  private dimTf: Transform = { scale: 1, bx: 0, by: 0, alpha: 1 };

  private hits = new Map<string, number[]>();
  private current: { path: string; line: number } | null = null;

  setHits(hits: Map<string, number[]>, current: { path: string; line: number } | null): void {
    this.hits = hits;
    this.current = current;
    this.farView.invalidateAll();
  }

  lineRect(path: string, line: number): [number, number, number, number] | null {
    const f = this.files.get(path);
    if (!f || f.node.stub) return null;
    const g = f.node.geom;
    const row = f.rows[Math.min(line, Math.max(0, f.data.lineCount - 1))];
    const column = Math.min(g.columns - 1, Math.floor(row / g.linesPerColumn));
    const x = f.node.x + textOriginX + column * columnPitch(g);
    const y = rowTop(f.node.y, g, row, column);
    return [x, y, columnWidth(g), metrics.lineHeight];
  }

  setSearch(paths: Set<string> | null): void {
    this.matched = paths;
    this.matchedDirs.clear();
    this.farView.invalidateAll();
    if (!paths) return;
    for (const path of paths) {
      let cut = path.indexOf('/');
      while (cut > 0) {
        this.matchedDirs.add(path.slice(0, cut));
        cut = path.indexOf('/', cut + 1);
      }
    }
    this.matchedDirs.add('');
  }

  get searching(): boolean {
    return this.matched !== null;
  }

  private dim(): void {
    const tf = this.tf;
    this.dimTf.scale = tf.scale;
    this.dimTf.bx = tf.bx;
    this.dimTf.by = tf.by;
    this.dimTf.alpha = tf.alpha * SEARCH_DIM;
    this.tf = this.dimTf;
  }

  private viewRect: [number, number, number, number] = [0, 0, 0, 0];

  private tf: Transform = IDENTITY;
  private spread = 1;
  private dirAnims = new Map<string, PanelAnim>();
  private shownDirs = new Set<string>();
  arrival = { shown: 0, lacking: 0, dirs: 0 };
  private announced = new WeakSet<SceneFile>();
  animating = false;
  // Why the arrival is held: https://github.com/milanofthe/sanity/issues/85
  holdAppear = false;
  stats: FrameStats = {
    visibleFiles: 0, overviewQuads: 0, spanQuads: 0, glyphQuads: 0,
    rectQuads: 0, pxPerLine: 0, cpuMs: 0, streamMs: 0,
    detailWrites: 0, tiles: 0, tileMs: 0, restMs: 0, far: false, tileLevel: 0,
  };

  constructor(gl: GL, public layout: Layout, private text: TextSource, private pal: Palette) {
    this.gl = gl;
    this.passes = new Passes(gl);
    this.residency = new Residency(gl, this.files, pal.overview, {
      changed: () => this.onChange?.(),
      invalidate: (f) => this.farView.invalidateTiles(f),
    });
    this.atlas = new GlyphAtlas(gl);
    this.dirLabels = new LabelLayer(gl, this.passes, this.atlas);
    this.farView = new FarView(gl, this.passes, {
      draw: (cam, dt, opts) => this.drawView(cam, dt, opts),
      lacking: () => this.lacking,
      streaming: () => this.residency.streaming(),
      changing: (f) => this.changes.active.has(f),
      layout: () => this.layout,
      background: () => this.pal.surface.bg,
    });
    this.changes = new Changes(this.files, {
      write: (f, data) => this.residency.write(f, data, f.detail?.level ?? null, true),
      invalidate: (f) => this.farView.invalidateTiles(f),
    });
    this.kindFlat = new Float32Array(pal.token.length * 3);
    this.spanFlat = new Float32Array(pal.token.length * 3);

    this.bgRects = new InstanceBuffer(gl, RECT_STRIDE, 2048);
    this.fgRects = new InstanceBuffer(gl, RECT_STRIDE, 2048);
    this.spans = new InstanceBuffer(gl, SPAN_STRIDE, 65536);
    this.glyphs = new InstanceBuffer(gl, GLYPH_STRIDE, 65536);

    this.writeKindFlat();
    this.measureSpread();
    this.index();

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  dispose(): void {
    this.onChange = null;
    this.passes.dispose();
    for (const b of [this.bgRects, this.fgRects, this.spans, this.glyphs, ...this.overviewByChunk.values()]) b.dispose();
    this.dirLabels.dispose();
    this.residency.textures.dispose();
    this.atlas.dispose();
    this.farView.dispose();
    this.setCaption(null);
    this.media?.dispose();
  }

  // Why a relayout keeps the scene: https://github.com/milanofthe/sanity/issues/85
  relayout(layout: Layout): string[] {
    const wasDir = new Map(
      this.layout.dirs.map((d) => [d.path, { x: d.x, y: d.y, w: d.w, h: d.h }]),
    );
    this.layout = layout;
    this.measureSpread();

    this.dirAnims.clear();
    for (const d of layout.dirs) {
      const was = wasDir.get(d.path);
      if (was && !same(was, d)) this.dirAnims.set(d.path, slideFrom(was, d));
    }

    const byPath = new Map(layout.files.map((n) => [n.path, n]));

    let gone = false;
    for (const [path, f] of [...this.files]) {
      if (byPath.has(path)) continue;
      this.files.delete(path);
      gone = true;
      if (f.node.stub) {
        this.residency.dropDetail(f);
        continue;
      }
      this.residency.cancelWrite(f);
      f.anim = fadeOut(f.node);
      f.change = null;
      f.leaving = true;
      this.leaving.add(f);
    }
    if (gone) {
      for (const f of [...this.animated]) if (!this.files.has(f.node.path)) this.animated.delete(f);
      for (const f of [...this.changes.active]) if (!this.files.has(f.node.path)) this.changes.active.delete(f);
    }

    const rewrite: string[] = [];
    for (const node of layout.files) {
      const f = this.files.get(node.path);
      if (!f) {
        rewrite.push(node.path);
        continue;
      }

      const was: Rect = { x: f.node.x, y: f.node.y, w: f.node.w, h: f.node.h };
      const before = f.node.geom;
      const moved = !same(was, node);
      f.anim = moved ? slideFrom(was, node) : null;

      if (node.stub) {
        f.node = node;
        continue;
      }

      const colsChanged = before.cols !== node.geom.cols;
      if (colsChanged) f.rows = wrapOffsets(f.data.lineCols, node.geom.cols);
      const rows = f.rows[f.data.lineCount];

      if (rows !== f.wroteRows || node.geom.cols !== f.wroteCols) {
        rewrite.push(node.path);
      }

      f.node = node;
    }
    this.index();
    return rewrite;
  }

  private index(): void {
    const { files, dirs } = this.layout;
    this.fileGrid = new SpatialGrid(files);
    this.dirGrid = new SpatialGrid(dirs);
    this.nodeIndex.clear();
    files.forEach((n, i) => this.nodeIndex.set(n.path, i));
    this.dirIndex.clear();
    dirs.forEach((d, i) => this.dirIndex.set(d.path, i));
    this.byNode = new Array(files.length);
    for (const [path, f] of this.files) {
      const i = this.nodeIndex.get(path);
      if (i !== undefined) this.byNode[i] = f;
    }
    this.animated.clear();
    for (const f of this.files.values()) if (f.anim) this.animated.add(f);
    this.mediaIdx = [];
    files.forEach((n, i) => { if (n.media) this.mediaIdx.push(i); });
    this.mediaGrid = new SpatialGrid(this.mediaIdx.map((i) => files[i]));
    this.farView.clear();
  }

  private add(path: string, file: SceneFile): void {
    const existing = this.files.get(path);
    if (existing) {
      this.animated.delete(existing);
      this.changes.active.delete(existing);
    }
    this.files.set(path, file);
    const i = this.nodeIndex.get(path);
    if (i !== undefined) this.byNode[i] = file;
    if (file.anim) this.animated.add(file);
    this.changes.arrive(path, file);
  }

  private measureSpread(): void {
    const [x0, y0, x1, y1] = this.layout.bounds;
    this.spread = Math.max(1, Math.hypot(x1 - x0, y1 - y0) / 2);
  }

  // Why no arrival in a far view: https://github.com/milanofthe/sanity/issues/85
  private animFor(node: FileNode): PanelAnim | null {
    if (this.layout.files.length > FAR_ENTER) return null;
    const [bx0, by0, bx1, by1] = this.layout.bounds;
    const cx = (bx0 + bx1) / 2;
    const cy = (by0 + by1) / 2;
    const dist = Math.hypot(node.x + node.w / 2 - cx, node.y + node.h / 2 - cy);
    return settleIn(node, Math.min(1, dist / this.spread) * timing.appearStagger);
  }

  private writeKindFlat(): void {
    this.pal.token.forEach((hex, i) => {
      const [r, g, b] = rgb(hex);
      this.kindFlat[i * 3] = r;
      this.kindFlat[i * 3 + 1] = g;
      this.kindFlat[i * 3 + 2] = b;
    });
    this.familyFlat = familyTints(
      familyColours(this.pal.data, this.pal.surface.reducedInk),
    );
  }

  // Why the bars are averaged with the background: https://github.com/milanofthe/sanity/issues/85
  private writeSpanFlat(toGlyphs: number, barFill: number): void {
    const k = Math.min(1, Math.max(0, toGlyphs));
    const mix = Math.min(1, BAR_INK / Math.max(0.05, barFill));
    const [br, bg, bb] = rgb(this.pal.surface.panelBg);
    for (let i = 0; i < this.spanFlat.length; i += 3) {
      const back = [br, bg, bb];
      for (let c = 0; c < 3; c++) {
        const averaged = back[c] + (this.kindFlat[i + c] - back[c]) * mix;
        this.spanFlat[i + c] = averaged + (this.kindFlat[i + c] - averaged) * k;
      }
    }
  }

  setPalette(pal: Palette): void {
    this.pal = pal;
    this.kindFlat = new Float32Array(pal.token.length * 3);
    this.spanFlat = new Float32Array(pal.token.length * 3);
    this.writeKindFlat();
    this.residency.textures.setColors(pal.overview);
    for (const f of this.files.values()) {
      if (f.node.stub) continue;
      const w = f.writing;
      this.residency.write(f, w?.data ?? f.data, (w?.detail ?? f.detail)?.level ?? null, true);
    }
    this.farView.invalidateAll();
  }

  addFile(node: FileNode, data: FileData): void {
    if (node.stub) {
      this.add(node.path, {
        node, data,
        slot: NO_SLOT,
        detail: null,
        rows: new Uint32Array(1),
        since: Infinity, shownMark: 0, state: aggregateState(data), anim: this.animFor(node),
        family: familyOf(data.langId),
        wroteRows: 0, wroteCols: 0,
        sig: signatures(data.lineCount, data.lineCols, data.spanStart, data.spans),
        change: null,
        drawnAt: -1,
        shownAt: -1,
        ready: true,
        waited: 0,
        writing: null,
      });
      return;
    }
    const f: SceneFile = {
      node, data, slot: NO_SLOT, detail: null, rows: new Uint32Array(1), ready: false, since: Infinity, shownMark: 0,
      state: aggregateState(data),
      family: familyOf(data.langId),
      anim: this.animFor(node),
      wroteRows: 0, wroteCols: 0,
      sig: signatures(data.lineCount, data.lineCols, data.spanStart, data.spans),
      change: null,
      drawnAt: -1,
      shownAt: -1,
      waited: 0,
      writing: null,
    };
    this.add(node.path, f);
    this.residency.write(f, data, null, true);
  }

  onChange: (() => void) | null = null;

  detailPending(): boolean {
    return this.residency.streaming() || this.farView.tilesPending;
  }

  gpuBytes(): number {
    const c = this.caption;
    return this.residency.textures.stats().bytes + this.farView.bytes() + this.atlas.bytes()
      + (c ? textureBytes(c.w, c.h, false) : 0)
      + (this.media?.stats().bytes ?? 0);
  }

  ensure(node: FileNode, data: FileData): void {
    const f = this.files.get(node.path);
    if (!f) {
      this.addFile(node, data);
      return;
    }
    f.node = node;
    this.residency.write(f, data, f.detail?.level ?? null, true);
  }

  fits(path: string, data: FileData): boolean {
    const f = this.files.get(path);
    if (!f) return false;
    if (f.node.stub) return true;
    const geom = f.node.geom;
    const rows = visualRowsCached(data.lineCols, geom.cols);
    return rows <= geom.columns * geom.linesPerColumn && rows <= f.slot.texRows;
  }

  moving(): boolean {
    return this.wasMoving;
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  // Why advancing is apart from drawing: https://github.com/milanofthe/sanity/issues/85
  advance(dt: number): { redraw: boolean; ticking: boolean } {
    let { redraw, ticking } = this.changes.advance(dt);
    if (!this.cameraStill) {
      ticking = true;
      if (clock.now() - this.movedAt >= REST_QUIET_MS) redraw = true;
    }
    if (
      this.animating || this.residency.streamPending || this.farView.tilesPending || this.glyphsPending
      || this.residency.arrived.length > 0
      || this.media?.fading()
    ) {
      ticking = true;
      redraw = true;
    }
    this.wasMoving = redraw;
    return { redraw, ticking };
  }

  private pushRect(
    b: InstanceBuffer, x: number, y: number, w: number, h: number,
    fill: number, fillA: number, border: number, borderPx: number,
  ): void {
    writeRect(b, this.tf, this.pal.surface.bg, x, y, w, h, fill, fillA, border, borderPx);
  }

  render(cam: Camera, dt: number): void {
    this.residency.uploadArrived();
    const t0 = performance.now();
    this.glyphsPending = false;
    const moving =
      cam.x !== this.camWas.x || cam.y !== this.camWas.y || cam.zoom !== this.camWas.zoom;
    if (moving) this.movedAt = clock.now();
    if (cam.zoom !== this.camWas.zoom) this.zoomedAt = clock.now();
    this.zoomStill = clock.now() - this.zoomedAt >= REST_QUIET_MS;
    this.cameraStill = !moving && clock.now() - this.movedAt >= REST_QUIET_MS;
    this.camWas.x = cam.x;
    this.camWas.y = cam.y;
    this.camWas.zoom = cam.zoom;
    this.media?.tick(moving);
    this.camNow = cam;
    this.dpr = cam.dpr;
    if (moving) this.residency.wanted.clear();
    if (this.labels !== this.labelsWas) {
      this.labelsWas = this.labels;
      this.farView.invalidateAll();
    }
    if (this.tintLanguages !== this.tintWas) {
      this.tintWas = this.tintLanguages;
      this.farView.invalidateAll();
    }

    let visibleFiles: number;
    let overviewQuads = 0;
    let rectQuads = 0;
    this.farView.frameTiles = 0;
    this.farView.frameTileMs = 0;
    this.farView.frameRestMs = 0;
    this.residency.frameWrites = 0;
    const frame = ++this.frameNo;
    const sliding = this.animated.size > 0 || this.dirAnims.size > 0 || this.leaving.size > 0;
    if (this.farView.use(cam, sliding)) {
      visibleFiles = this.farView.render(cam, dt, this.liveOver(cam), this.cameraStill, frame);
    } else {
      this.farView.tilesPending = false;
      visibleFiles = this.drawView(cam, dt, LIVE);
      for (const b of this.overviewByChunk.values()) overviewQuads += b.count;
      rectQuads = this.bgRects.count + this.fgRects.count;
    }
    if (this.labels) this.drawLabels(cam);
    else this.dirLabels.placement = { labels: [], crumb: null };
    this.drawCaption(cam);

    this.stats = {
      visibleFiles,
      overviewQuads,
      spanQuads: this.spans.count,
      glyphQuads: this.glyphs.count,
      rectQuads,
      pxPerLine: metrics.lineHeight * cam.zoom,
      cpuMs: performance.now() - t0,
      streamMs: 0,
      detailWrites: 0,
      tiles: this.farView.frameTiles,
      tileMs: this.farView.frameTileMs,
      restMs: this.farView.frameRestMs,
      far: this.farView.far,
      tileLevel: this.farView.tileLevel(cam),
    };
    const ts = performance.now();
    this.residency.stream(frame);
    this.stats.streamMs = performance.now() - ts;
    this.stats.detailWrites = this.residency.frameWrites;
    this.residency.writeLeft = UPLOAD_BUDGET_MS;
  }

  private drawLabels(cam: Camera): void {
    this.dirLabels.draw(cam, this.pal, {
      dirs: this.layout.dirs, grid: this.dirGrid, near: this.nearDirs, shown: this.shownDirs,
      anims: this.dirAnims, index: this.dirIndex, branch: this.branch, matched: this.matched,
      matchedDirs: this.matchedDirs, dim: SEARCH_DIM,
    });
  }

  private liveOver(cam: Camera): Set<SceneFile> {
    const [lx0, ly0, lx1, ly1] = cam.visibleRect(0);
    const live = new Set<SceneFile>(this.changes.active);
    if (this.hoveredPath) {
      const h = this.files.get(this.hoveredPath);
      if (h) live.add(h);
    }
    for (const i of this.mediaGrid.near(lx0, ly0, lx1, ly1, this.nearMedia)) {
      const f = this.byNode[this.mediaIdx[i]];
      if (f) live.add(f);
    }
    return live;
  }

  private drawView(cam: Camera, dt: number, opts: ViewOpts): number {
    const { gl } = this;
    const pxPerLine = metrics.lineHeight * cam.zoom;
    const stillWas = this.cameraStill;
    if (opts.bake) this.cameraStill = false;
    this.offscreen = opts.target !== null;
    this.lacking = false;
    this.measureInk(cam.zoom, cam.dpr);

    const w = lodWeights(pxPerLine);
    this.langTint = this.tintLanguages ? languageTint(pxPerLine) : 0;
    const overviewFade = w.overview;
    const spanFade = w.spans;
    const glyphFade = w.glyphs;

    this.passes.setView(cam);
    const [vx0, vy0, vx1, vy1] = this.cullBox(cam, opts.damage ?? EVERYWHERE);
    this.viewRect = [vx0, vy0, vx1, vy1];

    this.bgRects.reset();
    this.fgRects.reset();
    this.spans.reset();
    this.glyphs.reset();
    this.imageDraws.length = 0;
    for (const b of this.overviewByChunk.values()) b.reset();

    let stillAnimating = false;

    const dirs = this.layout.dirs;
    const dirIdx = opts.dirs ? this.dirGrid.near(vx0, vy0, vx1, vy1, this.nearDirs) : [];
    if (opts.dirs && this.dirAnims.size > 0) {
      const have = new Set(dirIdx);
      for (const path of this.dirAnims.keys()) {
        const i = this.dirIndex.get(path);
        if (i !== undefined && !have.has(i)) dirIdx.push(i);
      }
    }
    // Outermost first: https://github.com/milanofthe/sanity/issues/85
    dirIdx.sort((a, b) => a - b);
    const arrival = { shown: 0, lacking: 0, dirs: 0 };
    this.arrival = arrival;
    for (const i of dirIdx) {
      const d = dirs[i];
      if (!this.shownDirs.has(d.path)) continue;
      arrival.dirs++;
      this.tf = IDENTITY;
      const anim = this.dirAnims.get(d.path);
      if (anim) {
        anim.t += dt;
        if (finished(anim)) this.dirAnims.delete(d.path);
        else {
          stillAnimating = true;
          this.tf = transformFor(d, anim);
        }
      }
      const drawn = this.tf === IDENTITY ? d : applyTo(this.tf, d);
      if (
        drawn.x > vx1 || drawn.y > vy1
        || drawn.x + drawn.w < vx0 || drawn.y + drawn.h < vy0
      ) {
        continue;
      }
      if (this.matched && !this.matchedDirs.has(d.path)) this.dim();
      this.pushDir(d, cam.zoom);
    }
    this.tf = IDENTITY;

    const pass = ++this.passNo;
    let visibleFiles = 0;
    const draw = (f: SceneFile): void => {
      if (f.drawnAt === pass) return;
      if (opts.skip?.(f)) return;
      const n = f.node;

      this.tf = IDENTITY;
      if (!f.ready) {
        f.drawnAt = pass;
        f.shownAt = this.frameNo;
        return;
      }
      if (f.anim) {
        const arriving = f.anim.a0 === 0 && !f.anim.out;
        const lacking = arriving && f.anim.t <= f.anim.delay && f.waited < ARRIVAL_WAIT_S
          && this.lacksDetail(f, overviewFade, pxPerLine, cam.zoom);
        const held = this.holdAppear && arriving;
        if (!held && lacking) {
          if (f.anim.t >= f.anim.delay) f.waited += dt;
          f.anim.t = Math.min(f.anim.t + dt, f.anim.delay);
        } else if (!held) {
          f.anim.t += dt;
        }
        if (finished(f.anim)) {
          f.anim = null;
          this.animated.delete(f);
          if (f.leaving) return;
        } else {
          stillAnimating = true;
          this.tf = transformFor(n, f.anim);
        }
      }
      f.drawnAt = pass;
      f.shownAt = this.frameNo;
      if (this.tf.alpha >= 1 / 255 && !this.announced.has(f)) {
        this.announce(f);
        if (f.anim && f.anim.a0 === 0 && !f.anim.out) {
          arrival.shown++;
          if (this.lacksDetail(f, overviewFade, pxPerLine, cam.zoom)) arrival.lacking++;
        }
      }

      const drawn = this.tf === IDENTITY ? n : applyTo(this.tf, n);
      if (
        drawn.x > vx1 || drawn.y > vy1
        || drawn.x + drawn.w < vx0 || drawn.y + drawn.h < vy0
      ) {
        return;
      }
      visibleFiles++;

      const hit = this.matched?.has(n.path) ?? true;
      if (!hit) this.dim();

      if (f.node.stub) {
        this.pushStub(f, cam.zoom);
        return;
      }

      this.pushPanel(f);
      if (f.node.media) this.pushMedia(f, cam.zoom);
      else this.pushColumnRules(f, cam.zoom);
      this.pushHeader(f, cam.zoom, !opts.bake && f.node.path === this.hoveredPath);
      this.pushPanelBorder(f, this.matched !== null && hit);
      if (overviewFade > 0.004) this.pushOverview(f, overviewFade, pxPerLine, cam.zoom);
      if (spanFade > 0.004) this.pushSpans(f, spanFade, pxPerLine, vx0, vy0, vx1, vy1);
      if (glyphFade > 0.004) {
        this.pushGlyphs(f, glyphFade, vx0, vy0, vx1, vy1);
        this.pushLineNumbers(f, glyphFade, vx0, vy0, vx1, vy1);
      }
      const over = w.overview >= 0.5;
      this.pushGutter(f, cam.zoom, vy0, vy1, over);
      this.pushChangeBands(f, vy0, vy1, over);
      if (spanFade > 0.004 || glyphFade > 0.004) this.pushHits(f, vy0, vy1);
    };
    if (opts.only) {
      for (const f of opts.only) draw(f);
    } else {
      if (!opts.bake) for (const f of this.leaving) draw(f);
      for (const f of this.animated) draw(f);
      for (const i of this.fileGrid.near(vx0, vy0, vx1, vy1, this.nearFiles)) {
        const f = this.byNode[i];
        if (f) draw(f);
      }
    }
    if (opts.live) {
      for (const f of this.leaving) {
        if (f.anim) continue;
        this.residency.textures.release(f.slot);
        this.residency.dropDetail(f);
        this.leaving.delete(f);
      }
    }
    this.tf = IDENTITY;
    if (opts.live) this.animating = stillAnimating;
    this.cameraStill = stillWas;
    this.offscreen = false;

    const target = opts.target;
    const passes = this.passes;
    passes.viewW = target ? target.w : gl.drawingBufferWidth;
    passes.viewH = target ? target.h : gl.drawingBufferHeight;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, passes.viewW, passes.viewH);
    if (opts.damage) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(...this.scissorBox(cam, opts.damage));
    }
    if (opts.clear) {
      const [br, bg, bb] = rgb(this.pal.surface.bg);
      gl.clearColor(br, bg, bb, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    passes.drawRects(this.bgRects);
    passes.drawOverview(this.overviewByChunk, this.residency.textures, this.sharpen, this.langTint, this.familyFlat);
    passes.drawImages(this.imageDraws);
    this.writeSpanFlat(glyphFade, spanBarHeight(pxPerLine));
    passes.drawSpans(this.spans, this.spanFlat);
    this.drawGlyphs(pxPerLine, cam.dpr);
    passes.drawRects(this.fgRects);

    if (opts.damage) gl.disable(gl.SCISSOR_TEST);
    if (target) gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return visibleFiles;
  }

  private cullBox(cam: Camera, damage: WorldBox): [number, number, number, number] {
    const [x0, y0, x1, y1] = cam.visibleRect(CULL_MARGIN_PX);
    const m = (2 * CULL_MARGIN_PX) / cam.zoom;
    return [
      Math.max(x0, damage[0] - m), Math.max(y0, damage[1] - m),
      Math.min(x1, damage[2] + m), Math.min(y1, damage[3] + m),
    ];
  }

  private scissorBox(cam: Camera, damage: WorldBox): [number, number, number, number] {
    const w = this.passes.viewW;
    const h = this.passes.viewH;
    const kx = w / cam.vw;
    const ky = h / cam.vh;
    const x0 = Math.max(0, Math.floor(w / 2 + ((damage[0] - cam.x) * cam.zoom - CULL_MARGIN_PX) * kx));
    const x1 = Math.min(w, Math.ceil(w / 2 + ((damage[2] - cam.x) * cam.zoom + CULL_MARGIN_PX) * kx));
    const y0 = Math.max(0, Math.floor(h / 2 - ((damage[3] - cam.y) * cam.zoom + CULL_MARGIN_PX) * ky));
    const y1 = Math.min(h, Math.ceil(h / 2 - ((damage[1] - cam.y) * cam.zoom - CULL_MARGIN_PX) * ky));
    return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
  }

  private pushDir(d: DirNode, zoom: number): void {
    const { tint, edge } = dirColours(this.pal, this.branch.get(d.path) ?? -1, d.depth);
    const weight = Math.max(DIR_BORDER_MIN_PX, DIR_BORDER_PX - d.depth);
    this.pushRect(this.bgRects, d.x, d.y, d.w, d.h, tint, 1, 0, 0);
    this.pushRect(this.fgRects, d.x, d.y, d.w, d.h, tint, 0, edge, weight);

    if (this.labels) return;
    const px = metrics.dirLabelHeight * zoom;
    const fade = Math.min(1, Math.max(0, (px - 6) / 5));
    if (fade <= 0.004 || !d.name) return;
    const room = Math.floor((d.w - 2 * metrics.dirPad) / metrics.charWidth);
    if (room < 3) return;
    const shown = d.name.length <= room ? d.name : `${d.name.slice(0, Math.max(1, room - 2))}..`;
    this.pushText(
      shown, d.x + metrics.dirPad,
      this.chromeTop(d.y + metrics.dirPad - metrics.dirLabelHeight, metrics.dirLabelHeight),
      UiInk.DirLabel, fade, room,
    );
  }

  // Why the visible ink is centred: https://github.com/milanofthe/sanity/issues/85
  private chromeTop(top: number, barH: number): number {
    const em = this.inkEm;
    const cap = this.inkBaseline - em * this.atlas.capRatio;
    const tail = this.inkBaseline + em * this.atlas.descenderRatio;
    return top + (barH - (tail - cap)) / 2 - cap;
  }

  private inkEm = 0;
  private inkBaseline = 0;
  private inkExact = false;
  private glyphsPending = false;

  private measureInk(zoom: number, dpr: number): void {
    const nominal = metrics.charWidth / this.atlas.advanceRatio;
    const scalePx = zoom * dpr;
    this.inkExact = this.cameraStill && this.exactGlyphAtlas && this.atlas.hasExact(nominal * scalePx);
    if (this.inkExact && GlyphAtlas.oneToOne(nominal * scalePx)) {
      const size = GlyphAtlas.exactSize(nominal * scalePx);
      this.inkEm = size / scalePx;
      this.inkBaseline = GlyphAtlas.baselineAt(size) / scalePx;
    } else {
      this.inkEm = nominal;
      this.inkBaseline = nominal * BASELINE_RATIO;
    }
  }

  // Why a line is lifted by its overhang: https://github.com/milanofthe/sanity/issues/85
  private lineLift(): number {
    const bottom = this.inkBaseline + this.inkEm * this.atlas.descenderRatio;
    return -Math.max(0, bottom - metrics.lineHeight);
  }

  private pushText(
    str: string, x: number, y: number, ink: number, fade: number, maxChars: number,
  ): number {
    if (fade <= 0.004 || maxChars <= 0) return 0;
    const b = this.glyphs;
    const em = metrics.charWidth / this.atlas.advanceRatio;
    const n = Math.min(str.length, maxChars);
    for (let i = 0; i < n; i++) {
      const idx = this.atlas.index(str.charCodeAt(i));
      if (idx < 0) continue;
      const o = b.alloc();
      const d = b.data;
      const tf = this.tf;
      d[o] = (x + i * metrics.charWidth) * tf.scale + tf.bx;
      d[o + 1] = y * tf.scale + tf.by;
      d[o + 2] = idx;
      d[o + 3] = ink;
      d[o + 4] = em * tf.scale;
      d[o + 5] = fade * tf.alpha;
    }
    return n * metrics.charWidth;
  }

  private pushHeader(f: SceneFile, zoom: number, hovered: boolean): void {
    const n = f.node;
    const fade = titleFade(zoom);

    this.pushRect(
      this.bgRects, n.x, n.y, n.w, metrics.titleHeight,
      hovered ? this.pal.surface.accent : this.pal.surface.panelBgAlt,
      hovered ? 0.3 : 1, 0, 0,
    );
    const rule = HAIRLINE_PX / Math.max(zoom, 1e-6);
    this.pushRect(
      this.fgRects, n.x, n.y + metrics.titleHeight - rule, n.w, rule,
      this.pal.surface.border, 1, 0, 0,
    );
    if (fade <= 0.004) return;

    const room = Math.floor((n.w - 2 * metrics.panelPadX) / metrics.charWidth);
    if (room <= 0) return;

    const x = n.x + metrics.panelPadX;
    const y = this.chromeTop(n.y, metrics.titleHeight);
    const dot = n.name.lastIndexOf('.');
    const ext = dot > 0 ? n.name.slice(dot + 1) : '';
    const dir = n.path.slice(0, Math.max(0, n.path.length - n.name.length - 1));
    const media = n.media;
    const lines = f.node.stub
      ? ''
      : media
        ? media.kind === 'document'
          ? `${media.pages > 0 ? compactCount(media.pages) : '?'}p`
          : `${media.w}x${media.h}`
        : compactCount(f.data.lineCount);

    let right = room;
    const badge = ext && room > n.name.length + ext.length + 3 ? ext : '';
    if (badge) {
      right -= badge.length;
      this.pushText(badge, x + right * metrics.charWidth, y, UiInk.Badge, fade, badge.length);
      right -= 1;
    }
    if (lines && right > n.name.length + lines.length + 3) {
      right -= lines.length;
      this.pushText(lines, x + right * metrics.charWidth, y, UiInk.Path, fade, lines.length);
    } else {
      right = room - (badge ? badge.length + 1 : 0);
    }

    const budget = Math.max(1, right - 2);
    const shownName =
      n.name.length <= budget ? n.name : `..${n.name.slice(-(Math.max(1, budget - 2)))}`;
    const dirRoom = budget - shownName.length;
    let shownDir = '';
    if (dir && dirRoom > 3) {
      const full = `${dir}/`;
      shownDir =
        full.length <= dirRoom ? full : `..${full.slice(full.length - (dirRoom - 2))}`;
    }
    if (shownDir) {
      this.pushText(shownDir, x, y, UiInk.Path, fade * 0.8, shownDir.length);
    }
    this.pushText(
      shownName, x + shownDir.length * metrics.charWidth, y, UiInk.Name, fade,
      shownName.length,
    );
  }

  private pushMedia(f: SceneFile, zoom: number): void {
    const n = f.node;
    const m = n.media;
    if (!m) return;
    const { left, top, availW, availH } = mediaArea(n, zoom);
    if (availW <= 0 || availH <= 0 || availH * zoom < 2) return;
    const mw = m.w > 0 ? m.w : 595;
    const mh = m.h > 0 ? m.h : 842;
    if (showsAllPages(m)) {
      this.pushPages(n, m, zoom, left, top, availW, availH, mw, mh);
      return;
    }
    const scale = Math.min(availW / mw, availH / mh);
    const w = mw * scale;
    const h = mh * scale;
    const x = left + (availW - w) / 2;
    const y = top + (availH - h) / 2;

    this.pushPicture(mediaKey(n.path, m.version), n.path, m, x, y, w, h, mw, mh, zoom);
  }

  private pushPages(
    n: FileNode, m: MediaSize, zoom: number,
    left: number, top: number, availW: number, availH: number, pw: number, ph: number,
  ): void {
    const { cols, rows, gap, w: gridW, h: gridH } = pageSheet(m.pages, pw, ph);
    const s = Math.min(availW / gridW, availH / gridH);
    const x0 = left + (availW - gridW * s) / 2;
    const y0 = top + (availH - gridH * s) / 2;
    const stepX = (pw + gap) * s;
    const stepY = (ph + gap) * s;
    const [vx0, vy0, vx1, vy1] = this.viewRect;
    const c0 = Math.max(0, Math.floor((vx0 - x0) / stepX));
    const c1 = Math.min(cols - 1, Math.floor((vx1 - x0) / stepX));
    const r0 = Math.max(0, Math.floor((vy0 - y0) / stepY));
    const r1 = Math.min(rows - 1, Math.floor((vy1 - y0) / stepY));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const page = r * cols + c;
        if (page >= m.pages) break;
        this.pushPicture(
          mediaKey(n.path, m.version, page), n.path, m,
          x0 + c * stepX, y0 + r * stepY, pw * s, ph * s, pw, ph, zoom,
        );
      }
    }
  }

  private pushPicture(
    key: string, path: string, m: MediaSize,
    x: number, y: number, w: number, h: number, mw: number, mh: number, zoom: number,
  ): void {
    const onScreen = w * zoom * this.dpr;
    const sourceW = m.kind === 'image' && !isVector(path) ? mw : Infinity;
    const tf = this.tf;
    const cam = this.camNow;
    const still = this.cameraStill && cam !== null && tf.scale === 1 && tf.bx === 0 && tf.by === 0;
    let pxW = 0;
    let pxH = 0;
    if (still && cam) {
      const [sx, sy, , , rx, ry] = this.passes.pixels;
      pxW = Math.round(rx + (x + w) * sx) - Math.round(rx + x * sx);
      pxH = Math.round(ry + y * sy) - Math.round(ry + (y + h) * sy);
    }
    const floor = m.kind === 'image' ? MEDIA_MIN_PX : PAGE_MIN_PX;
    const held =
      (w * zoom < floor
        ? this.media?.have(key)
        : still && pxW > 0 && pxH > 0
          ? this.media?.wantExact(key, pxW, pxH, sourceW)
          : this.media?.want(key, onScreen, mw / mh, sourceW)) ?? null;

    const paper = m.kind === 'document' || held?.translucent === true;
    const back = paper ? this.pal.surface.paper : this.pal.surface.reducedBg;
    this.pushRect(this.bgRects, x, y, w, h, back, 1, 0, 0);
    if (held) {
      const at = tf === IDENTITY ? { x, y, w, h } : applyTo(tf, { x, y, w, h });
      this.imageDraws.push({
        tex: held.tex, x: at.x, y: at.y, w: at.w, h: at.h, fade: tf.alpha,
        prev: held.prev, mix: this.media?.mix(held) ?? 1,
        exact: held.exact && still && held.w === pxW && held.h === pxH,
        tw: held.w, th: held.h,
      });
      return;
    }
    if (h * zoom > 4) {
      this.pushRect(
        this.fgRects, x, y, w, h, back, 0,
        this.pal.surface.border, 1,
      );
    }
  }

  private pushStub(f: SceneFile, zoom: number): void {
    const n = f.node;
    const floor = STUB_MIN_PX / Math.max(zoom, 1e-6);
    const w = Math.max(n.w, floor * 4);
    const h = Math.max(n.h, floor);
    const flash = flashAt(f.since);
    const hot = flash > 0.02;
    const borderPx = h * zoom > 4 ? 1 : 0;
    this.pushRect(this.bgRects, n.x, n.y, w, h, this.pal.surface.reducedBg, 1, 0, 0);
    if (borderPx > 0) {
      this.pushRect(
        this.fgRects, n.x, n.y, w, h,
        this.pal.surface.reducedBg, 0,
        hot ? this.pal.surface.ink : this.pal.surface.border,
        borderPx,
      );
    }
    if (h * zoom < 5) return;
    const inset = metrics.panelPadX;
    const room = Math.floor((w - 2 * inset) / metrics.charWidth);
    const fade = titleFade(zoom);
    if (fade > 0.004 && room >= 3) {
      const name = n.name.length <= room
        ? n.name
        : `..${n.name.slice(-(room - 2))}`;
      this.pushText(
        name, n.x + inset, this.chromeTop(n.y, metrics.titleHeight),
        UiInk.Path, fade * 0.85, room,
      );
      return;
    }
    this.pushRect(
      this.fgRects, n.x + inset, n.y + h / 2 - 0.5, Math.max(0, w - 2 * inset), 1,
      this.pal.surface.reducedInk, 0.65, 0, 0,
    );
  }

  private pushColumnRules(f: SceneFile, zoom: number): void {
    const g = f.node.geom;
    if (g.columns < 2) return;
    if (g.pitch * zoom < 24) return;

    const n = f.node;
    const top = n.y + textOriginY;
    const height = n.h - textOriginY - metrics.panelPadY - 1;
    if (height <= 0) return;
    const w = HAIRLINE_PX / Math.max(zoom, 1e-6);

    for (let c = 1; c < g.columns; c++) {
      const x = n.x + textOriginX + c * g.pitch - COLUMN_GUTTER / 2 - w / 2;
      this.pushRect(this.bgRects, x, top, w, height, this.pal.surface.border, 1, 0, 0);
    }
  }

  // Why a flash washes the whole panel in the ink: https://github.com/milanofthe/sanity/issues/85
  private pushPanel(f: SceneFile): void {
    const n = f.node;
    const s = this.pal.surface;
    const flash = flashAt(f.since);
    const bg = f.leaving
      ? bandColour(s.panelBg, s.deleted, FLASH_WASH)
      : flash > 0.004 ? bandColour(s.panelBg, s.ink, FLASH_WASH * flash) : s.panelBg;
    this.pushRect(this.bgRects, n.x, n.y, n.w, n.h, bg, 1, 0, 0);
  }

  private pushPanelBorder(f: SceneFile, found: boolean): void {
    const n = f.node;
    const flash = flashAt(f.since);
    const hot = flash > 0.02;
    const s = this.pal.surface;
    const border = f.leaving ? s.deleted : found ? s.accent : hot ? s.ink : s.border;
    const borderPx = f.leaving || found
      ? HAIRLINE_PX + 2
      : hot ? HAIRLINE_PX + 2 * flash : HAIRLINE_PX;
    this.pushRect(this.fgRects, n.x, n.y, n.w, n.h, this.pal.surface.panelBg, 0, border, borderPx);
  }

  private overviewBuffer(classIdx: number, chunkIdx: number): InstanceBuffer {
    const key = `${classIdx}:${chunkIdx}`;
    let b = this.overviewByChunk.get(key);
    if (!b) {
      b = new InstanceBuffer(this.gl, OVERVIEW_STRIDE, 1024);
      this.overviewByChunk.set(key, b);
    }
    return b;
  }

  private announce(f: SceneFile): void {
    this.announced.add(f);
    const path = f.node.path;
    const arriving = f.anim !== null && f.anim.a0 === 0 && !f.anim.out;
    for (let cut = path.lastIndexOf('/'); ; cut = path.lastIndexOf('/', cut - 1)) {
      const dir = cut < 0 ? '' : path.slice(0, cut);
      if (this.dirIndex.has(dir) && !this.shownDirs.has(dir)) {
        this.shownDirs.add(dir);
        if (arriving) {
          this.dirAnims.set(dir, { s0: 1, dx0: 0, dy0: 0, a0: 0, delay: 0, dur: timing.appear, t: 0 });
        }
      }
      if (cut <= 0) break;
    }
  }

  private lacksDetail(f: SceneFile, overviewFade: number, pxPerLine: number, zoom: number): boolean {
    const n = f.node;
    if (n.stub) return false;
    const m = n.media;
    if (m) {
      if (showsAllPages(m)) return false;
      if (n.w * zoom < (m.kind === 'image' ? MEDIA_MIN_PX : PAGE_MIN_PX)) return false;
      return this.media !== null && this.media.have(mediaKey(n.path, m.version)) === null;
    }
    if (overviewFade <= 0.004) return false;
    const need = this.levelNeeded(f, pxPerLine, zoom, f.rows[f.data.lineCount]);
    return need < BASE_LEVEL && (!f.detail || f.detail.level > need);
  }

  private levelNeeded(f: SceneFile, pxPerLine: number, zoom: number, totalRows: number): number {
    const scale = this.dpr * this.tf.scale;
    const rowPx = pxPerLine * scale;
    const colPx = columnWidth(f.node.geom) * zoom * scale;
    const texPerRow = f.slot.texRows / Math.max(1, totalRows);
    const lv = Math.floor(Math.log2(texPerRow / Math.max(1e-6, rowPx)));
    const lh = Math.floor(Math.log2(overview.texCols / Math.max(1e-6, colPx)));
    return Math.max(0, Math.min(BASE_LEVEL, lv, lh));
  }

  private pushOverview(f: SceneFile, fade: number, pxPerLine: number, zoom: number): void {
    if (!f.ready && !f.detail) return;
    const { node: n } = f;
    const g = n.geom;
    const need = this.levelNeeded(f, pxPerLine, zoom, f.rows[f.data.lineCount]);
    if (need < BASE_LEVEL && (!f.detail || f.detail.level > need)) {
      if (this.offscreen) this.lacking = true;
      const s = zoom * this.tf.scale;
      if (this.zoomStill) this.residency.wanted.ask(f, need, n.w * n.h * s * s);
    }
    const slot = f.detail ?? f.slot;
    const b = this.overviewBuffer(slot.classIdx, slot.chunkIdx);
    const vTotal = this.residency.textures.vExtent(slot);
    const pitch = columnPitch(g);
    const colW = columnWidth(g);
    const colHeight = g.linesPerColumn * metrics.lineHeight;
    // Off the data, not the node: https://github.com/milanofthe/sanity/issues/85
    const totalRows = f.rows[f.data.lineCount];

    for (let c = 0; c < g.columns; c++) {
      const first = c * g.linesPerColumn;
      if (first >= totalRows) break;
      const last = Math.min(totalRows, first + g.linesPerColumn);
      const v0 = (first / totalRows) * vTotal;
      const v1 = (last / totalRows) * vTotal;
      const h = ((last - first) / g.linesPerColumn) * colHeight;

      const o = b.alloc();
      const d = b.data;
      const tf = this.tf;
      d[o] = (n.x + textOriginX + c * pitch + textIndent(g)) * tf.scale + tf.bx;
      d[o + 1] = (n.y + textOriginY) * tf.scale + tf.by;
      d[o + 2] = colW * tf.scale;
      d[o + 3] = h * tf.scale;
      d[o + 4] = 0; d[o + 5] = v0; d[o + 6] = 1; d[o + 7] = v1;
      d[o + 8] = slot.layer;
      d[o + 9] = fade * tf.alpha;
      d[o + 10] = f.family;
    }
  }

  private movedAt = 0;

  private bandKeys = new Int32Array(0);
  private markKeys = new Int32Array(0);
  private runs: number[] = [];
  private cracks: number[] = [];
  private runTuple: [number, number, number, number] = [0, 0, 0, 0];
  private runRect: [number, number, number] = [0, 0, 0];

  private *visibleRuns(
    f: SceneFile, vx0: number, vy0: number, vx1: number, vy1: number,
  ): Generator<[column: number, colX: number, firstRow: number, lastRow: number]> {
    const g = f.node.geom;
    const pitch = columnPitch(g);
    const colW = columnWidth(g);
    const yBase = f.node.y + textOriginY;
    const indent = textIndent(g);
    const totalRows = f.rows[f.data.lineCount];

    for (let c = 0; c < g.columns; c++) {
      const colX = f.node.x + textOriginX + c * pitch + indent;
      if (colX > vx1 || colX + colW < vx0) continue;
      const rowFrom = Math.max(0, Math.floor((vy0 - yBase) / metrics.lineHeight));
      const rowTo = Math.min(
        g.linesPerColumn - 1,
        Math.ceil((vy1 - yBase) / metrics.lineHeight),
      );
      if (rowTo < rowFrom) continue;
      const first = c * g.linesPerColumn + rowFrom;
      const last = Math.min(totalRows - 1, c * g.linesPerColumn + rowTo);
      if (last < first) continue;
      const t = this.runTuple;
      t[0] = c;
      t[1] = colX;
      t[2] = first;
      t[3] = last;
      yield t;
    }
  }

  private riLine = 0;
  private riWrap = 0;
  private riY = 0;

  private rowInfo(f: SceneFile, row: number, column: number): void {
    const line = lineAtRow(f.rows, row);
    this.riLine = line;
    this.riWrap = row - f.rows[line];
    this.riY = rowTop(f.node.y, f.node.geom, row, column);
  }

  private pushSpans(
    f: SceneFile, fade: number, pxPerLine: number,
    vx0: number, vy0: number, vx1: number, vy1: number,
  ): void {
    const b = this.spans;
    const d0 = f.data;
    const g = f.node.geom;
    const cols = g.cols;
    const h = metrics.lineHeight * spanBarHeight(pxPerLine);
    const yOff = (metrics.lineHeight - h) * 0.5;
    // Why the loop invariants are hoisted: https://github.com/milanofthe/sanity/issues/85
    const cw = metrics.charWidth;
    const scale = this.tf.scale;
    const bx = this.tf.bx;
    const by = this.tf.by;
    const alpha = fade * this.tf.alpha;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      const firstLine = lineAtRow(f.rows, firstRow);
      const lastLine = lineAtRow(f.rows, lastRow);
      const rows = lastRow - firstRow + 1;
      b.reserve(d0.spanStart[lastLine + 1] - d0.spanStart[firstLine] + rows);
      const dd = b.data;
      let o = b.count * SPAN_STRIDE;

      for (let row = firstRow; row <= lastRow; row++) {
        this.rowInfo(f, row, c);
        const line = this.riLine;
        const y = this.riY + yOff;
        const from = this.riWrap * cols;
        const to = from + cols;
        const s0 = d0.spanStart[line];
        const s1 = d0.spanStart[line + 1];
        for (let s = s0; s < s1; s++) {
          const p = d0.spans[s];
          const col = spanCol(p);
          const end = col + spanLen(p);
          if (end <= from || col >= to) continue;
          const lo = col > from ? col : from;
          const hi = end < to ? end : to;
          dd[o] = (colX + (lo - from) * cw) * scale + bx;
          dd[o + 1] = y * scale + by;
          dd[o + 2] = (hi - lo) * cw * scale;
          dd[o + 3] = h * scale;
          dd[o + 4] = spanKind(p);
          dd[o + 5] = alpha;
          o += SPAN_STRIDE;
        }
      }
      b.count = o / SPAN_STRIDE;
    }
  }

  private pushLineNumbers(
    f: SceneFile, fade: number, vx0: number, vy0: number, vx1: number, vy1: number,
  ): void {
    const g = f.node.geom;
    if (g.numberCols === 0) return;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      for (let row = firstRow; row <= lastRow; row++) {
        this.rowInfo(f, row, c);
        const line = this.riLine;
        const wrap = this.riWrap;
        const y = this.riY + this.lineLift();
        if (wrap !== 0) continue;
        const label = String(line + 1);
        const x = colX - (label.length + 1) * metrics.charWidth;
        this.pushText(label, x, y, UiInk.Path, fade * 0.7, label.length);
      }
    }
  }

  private pushGlyphs(
    f: SceneFile, fade: number, vx0: number, vy0: number, vx1: number, vy1: number,
  ): void {
    const b = this.glyphs;
    const g = f.node.geom;
    const cols = g.cols;
    const d0 = f.data;
    const cw = metrics.charWidth;
    const scale = this.tf.scale;
    const bx = this.tf.bx;
    const by = this.tf.by;
    const em = (metrics.charWidth / this.atlas.advanceRatio) * scale;
    const alpha = fade * this.tf.alpha;
    const lift = this.lineLift() * scale;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      b.reserve((lastRow - firstRow + 1) * cols);
      const dd = b.data;
      let o = b.count * GLYPH_STRIDE;

      for (let row = firstRow; row <= lastRow; row++) {
        this.rowInfo(f, row, c);
        const line = this.riLine;
        const y = this.riY * scale + by + lift;
        const text = this.text.lineText(f.node.path, line);
        if (!text) continue;
        const from = this.riWrap * cols;
        const to = Math.min(from + cols, text.length);
        const s0 = d0.spanStart[line];
        const s1 = d0.spanStart[line + 1];

        // Why over the columns and not the spans: https://github.com/milanofthe/sanity/issues/85
        let cursor = s0;
        for (let k = from; k < to; k++) {
          const idx = this.atlas.index(text.charCodeAt(k));
          if (idx < 0) continue;
          while (cursor < s1 && spanCol(d0.spans[cursor]) + spanLen(d0.spans[cursor]) <= k) {
            cursor++;
          }
          const p = cursor < s1 ? d0.spans[cursor] : 0;
          const covers = cursor < s1 && spanCol(p) <= k;
          dd[o] = (colX + (k - from) * cw) * scale + bx;
          dd[o + 1] = y;
          dd[o + 2] = idx;
          dd[o + 3] = covers ? spanKind(p) : Kind.Plain;
          dd[o + 4] = em;
          dd[o + 5] = alpha;
          o += GLYPH_STRIDE;
        }
      }
      b.count = o / GLYPH_STRIDE;
    }
  }

  private drawGlyphs(pxPerLine: number, dpr: number): void {
    if (this.glyphs.count === 0) return;
    const em = (metrics.charWidth / this.atlas.advanceRatio) * (pxPerLine / metrics.lineHeight);
    if (this.cameraStill && this.exactGlyphAtlas && !this.inkExact) {
      this.atlas.stepExact(em * dpr);
      this.glyphsPending = true;
    }
    const exact = this.inkExact;
    const level = this.atlas.pick(em * dpr, exact);

    // Why the em of the panels and not the size of the atlas: https://github.com/milanofthe/sanity/issues/85
    const scalePx = (pxPerLine / metrics.lineHeight) * dpr;
    const oneToOne = exact && GlyphAtlas.oneToOne(em * dpr);
    const emWorld = oneToOne
      ? metrics.charWidth / this.atlas.advanceRatio
      : level.size / Math.max(1e-6, scalePx);
    this.passes.drawGlyphRun(level, this.kindFlat, emWorld, oneToOne, this.glyphs);
  }

  private pushGutter(f: SceneFile, zoom: number, vy0: number, vy1: number, over: boolean): void {
    if (f.state === LineState.Unchanged) return;
    const w = Math.max(2, metrics.charWidth * 0.4);
    const [vx0, vx1] = [-Infinity, Infinity];
    const colW = columnWidth(f.node.geom);
    const fade = f.shownMark;
    if (fade <= 0.02) return;

    const thick = Math.max(GAP_PX / zoom, metrics.lineHeight * GAP_OF_LINE);

    const lh = metrics.lineHeight;
    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      const n = lastRow - firstRow + 1;
      this.growKeys(n);
      const bands = this.bandKeys;
      const marks = this.markKeys;
      const cracks = this.cracks;
      cracks.length = 0;
      for (let row = firstRow; row <= lastRow; row++) {
        this.rowInfo(f, row, c);
        const st = f.data.lineState[this.riLine];
        let band = NO_RUN;
        let mark = NO_RUN;
        if (st === LineState.GapAbove || st === LineState.GapBelow) {
          const below = st === LineState.GapBelow;
          const rows = f.rows[this.riLine + 1] - f.rows[this.riLine];
          if (below ? this.riWrap === rows - 1 : this.riWrap === 0) {
            cracks.push(below ? this.riY + lh : this.riY, this.changeColour(st));
          }
        } else if (st !== LineState.Unchanged) {
          band = this.changeColour(st);
          if (this.riWrap === 0) mark = band;
        }
        bands[row - firstRow] = band;
        marks[row - firstRow] = mark;
      }
      for (const [y, h, colour] of this.runRects(f, bands, n, firstRow, c)) {
        this.pushBand(colX, y, colW, h, colour, BAND_MIX * fade, over);
      }
      for (const [y, h, colour] of this.runRects(f, marks, n, firstRow, c)) {
        this.pushRun(this.fgRects, colX - w - 1, y, w, h, colour, 0.85 * fade);
      }
      for (let k = 0; k < cracks.length; k += 2) {
        this.pushRect(
          this.fgRects, colX - w - 1, cracks[k] - thick / 2, colW + w + 1, thick,
          cracks[k + 1], 0.9 * fade, 0, 0,
        );
      }
    }
  }

  private *runRects(
    f: SceneFile, keys: Int32Array, n: number, firstRow: number, column: number,
  ): Generator<[y: number, h: number, key: number]> {
    const runs = rowRuns(keys, n, this.runs);
    const t = this.runRect;
    for (let r = 0; r < runs.length; r += 3) {
      t[0] = rowTop(f.node.y, f.node.geom, firstRow + runs[r], column);
      t[1] = (runs[r + 1] - runs[r]) * metrics.lineHeight;
      t[2] = runs[r + 2];
      yield t;
    }
  }

  private growKeys(n: number): void {
    if (this.bandKeys.length >= n) return;
    this.bandKeys = new Int32Array(n * 2);
    this.markKeys = new Int32Array(n * 2);
  }

  private pushHits(f: SceneFile, vy0: number, vy1: number): void {
    const at = this.hits.get(f.node.path);
    if (!at || at.length === 0) return;
    const [vx0, vx1] = [-Infinity, Infinity];
    const colW = columnWidth(f.node.geom);
    const g = f.node.geom;
    const here = this.current?.path === f.node.path ? this.current.line : -1;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      for (let k = 0; k < at.length; k += 2) {
        const line = at[k];
        if (line >= f.data.lineCount) continue;
        const from = f.rows[line];
        const to = line + 1 <= f.data.lineCount ? f.rows[line + 1] : from + 1;
        const mix = line === here ? HIT_MIX_CURRENT : HIT_MIX;
        const band = bandColour(this.pal.surface.panelBg, this.pal.surface.accent, mix);
        for (let row = from; row < to; row++) {
          if (row < firstRow || row > lastRow) continue;
          const y = rowTop(f.node.y, g, row, c);
          this.pushRect(this.bgRects, colX, y, colW, metrics.lineHeight, band, 1, 0, 0);
        }
      }
    }
  }

  private changeColour(st: number): number {
    if (st === LineState.Added || st === LineState.Modified) return this.pal.surface.added;
    return this.pal.surface.deleted;
  }

  private pushBand(
    x: number, y: number, w: number, h: number, colour: number, mix: number, over: boolean,
  ): void {
    if (mix <= 0.004) return;
    if (over) {
      this.pushRun(this.fgRects, x, y, w, h, colour, Math.min(1, mix * OVER_ALPHA));
    } else {
      this.pushRun(this.bgRects, x, y, w, h, bandColour(this.pal.surface.panelBg, colour, mix), 1);
    }
  }

  private pushRun(
    b: InstanceBuffer, x: number, y: number, w: number, h: number, fill: number, fillA: number,
  ): void {
    const rows = h / metrics.lineHeight;
    const pixelRows = Math.max(1, h * this.tf.scale * Math.abs(this.passes.pixels[1]));
    const layers = Math.max(1, rows / pixelRows);
    const t = this.tf.alpha;
    this.pushRect(b, x, y, w, h, fill, (1 - (1 - fillA * t) ** layers) / t, 0, 0);
  }

  private pushChangeBands(f: SceneFile, vy0: number, vy1: number, over: boolean): void {
    const ch = f.change;
    if (!ch) return;
    const [vx0, vx1] = [-Infinity, Infinity];
    const colW = columnWidth(f.node.geom);

    if (ch.t < 0) return;
    const removing = ch.phase === 'remove';
    const rows = removing ? ch.removedRows : ch.addedRows;
    if (rows.length === 0) return;
    const colour = removing ? this.pal.surface.deleted : this.pal.surface.added;
    const e = Math.min(1, ch.t / (removing ? timing.changeOut : timing.changeIn));
    const mix = removing
      ? CHANGE_MIX * (1 - e)
      : BAND_MIX + (CHANGE_MIX - BAND_MIX) * (1 - e);
    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      const n = lastRow - firstRow + 1;
      this.growKeys(n);
      const keys = this.bandKeys;
      keys.fill(NO_RUN, 0, n);
      for (const line of rows) {
        const from = Math.max(f.rows[line], firstRow);
        const to = Math.min(line + 1 <= f.data.lineCount ? f.rows[line + 1] : f.rows[line] + 1, lastRow + 1);
        if (to > from) keys.fill(colour, from - firstRow, to - firstRow);
      }
      for (const [y, h] of this.runRects(f, keys, n, firstRow, c)) {
        this.pushBand(colX, y, colW, h, colour, mix, over);
      }
    }
  }

}

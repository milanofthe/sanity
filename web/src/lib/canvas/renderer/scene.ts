// The scene: owns the GPU resources, decides the level of detail per file and
// builds this frame's instance data.
//
// The load-bearing property is that detail and count trade off against each
// other. Zoomed out, every file in view is a handful of textured quads, so the
// frame cost is proportional to the files on screen and nothing else; a
// spatial grid finds them without walking the rest. Zoomed in, token
// and glyph geometry appears, but by then only a few files intersect the
// viewport and only a few hundred of their lines do, so the instance count
// stays in the tens of thousands no matter how large the repository is.

import { Camera } from '$lib/canvas/camera';
import { mediaKey } from '$lib/canvas/mediakey';
import { clock } from '$lib/canvas/clock';
import { metrics, overview, timing } from '$lib/metrics';
import {
  applyTo, fadeOut, finished, IDENTITY, same, settleIn, slideFrom, transformFor,
  type PanelAnim, type Transform,
} from '$lib/canvas/anim';
import type { Rect } from '$lib/canvas/layout/treemap';
import { diffLines, seams, signatures, type Seam, type Signature } from '$lib/canvas/linediff';
import { languageTint, lodWeights, spanBarHeight } from '$lib/canvas/lod';
import { familyColours, FAMILY_COUNT, familyOf, familyTints } from '$lib/canvas/language';
import { flashAt, markStep, recent } from '$lib/canvas/recency';
import { NO_RUN, rowRuns } from '$lib/canvas/rowruns';
import { bandColour, dirColours, lerp, rgb } from '$lib/canvas/colour';
import { UiInk, type Palette } from '$lib/theme';
import { Kind, LineState, spanCol, spanKind, spanLen, type FileData } from '$lib/canvas/data/wire';
import {
  columnPitch, columnWidth, COLUMN_GUTTER, textIndent, textOriginX, textOriginY,
} from '$lib/canvas/layout/panel';
import { lineAtRow, visualRowsCached, wrapOffsets } from '$lib/canvas/layout/wrap';
import { pageSheet, showsAllPages, type DirNode, type FileNode, type Layout, type MediaSize } from '$lib/canvas/layout/tree';
import { BASELINE_RATIO, GlyphAtlas, type AtlasLevel } from './glyphatlas';
import { BASE_LEVEL, OverviewTextures, type Slot } from './codetex';
import { DetailQueue } from './detailqueue';
import { MediaTextures } from './mediatex';
import { isVector } from './imagedecode';
import { SpatialGrid } from '$lib/canvas/spatial';
import {
  labelAt, MIN_LABELLED, PLATE_PAD, placeLabels, type Placement, type ScreenDir,
} from '$lib/canvas/dirlabels';
import { TILE_GUTTER, TileCache, tileWorld } from './tiles';
import { sharedPool, type RasterLevel, type RasterPool } from './rasterpool';
import {
  createProgram, instanceAttribs, quadAttrib, textureBytes, uniforms, unitQuad,
  InstanceBuffer, type GL,
} from './gl';
import {
  glyphFS, glyphVS, overviewFS, overviewVS, rectFS, rectVS, spanFS, spanVS,
  imageVS, imageFS,
} from './shaders';

/** Supplies the actual characters of a line, only ever asked for lines that
 *  are about to be drawn as readable text. The synthetic repo and the Rust
 *  backend both sit behind this. */
export interface TextSource {
  lineText(path: string, line: number): string | null;
}

export interface SceneFile {
  node: FileNode;
  data: FileData;
  /** The overview at `BASE_LEVEL`, which every file holds. */
  slot: Slot;
  /** A finer level of the same overview, held while the panel is large
   *  enough on screen to need it; see `pushOverview`. */
  detail: Slot | null;
  /**
   * Screen row each source line starts on, at this panel's column width.
   *
   * Cached per file because every drawing pass walks screen rows and has to
   * map back to source lines, and recomputing a prefix sum over a 20,000 line
   * file per frame would undo the point of the level-of-detail system. Rebuilt
   * whenever the layout changes the width.
   */
  rows: Uint32Array;
  /**
   * Seconds since this file last changed, or Infinity if it has not changed
   * while the canvas has been open.
   *
   * One clock, read two ways: a bright flash over the panel for half a second,
   * and bands on the changed lines for a few seconds. See recency.ts, for both
   * and for what the ninety second glow this replaced got wrong.
   */
  since: number;
  /** The mark strength as last drawn, quantised, so a frame is only spent
   *  when it visibly moves. */
  shownMark: number;
  /** Aggregate git state of the file, drives the panel border. */
  state: LineState;
  /** Which language family's colour this file takes at the outermost zoom. */
  family: number;
  /** Settle animation, or null once it has finished. */
  anim: PanelAnim | null;
  /** Its file is gone and it is fading out; see `leaving`. */
  leaving?: boolean;
  /** Screen rows the texture was last written for, and the column width it
   *  was written at. A relayout compares against these to decide whether the
   *  layer still holds the right picture. */
  wroteRows: number;
  wroteCols: number;
  /** Per-line signatures of the content on screen, to diff the next version
   *  against. */
  sig: Signature;
  /** A change being shown, or null. */
  change: LineChangeAnim | null;
  /** Number of the frame that last drew this panel, so one that is both
   *  animating and in view is drawn once. */
  drawnAt: number;
  /** Its overview has been written. Until then the panel is drawn without
   *  one: the base is rasterised on a worker while a project opens. */
  ready: boolean;
  /** Seconds its arrival has waited for the detail it is to be shown with;
   *  see `ARRIVAL_WAIT_S`. */
  waited: number;
  writing: PendingWrite | null;
}

const NO_SLOT: Slot = { classIdx: 0, chunkIdx: 0, layer: 0, texRows: 0, level: BASE_LEVEL, released: true };

interface Arrived {
  f: SceneFile;
  w: PendingWrite;
  slot: Slot;
  levels: RasterLevel[];
}

interface PendingWrite {
  data: FileData;
  cols: number;
  rows: Uint32Array;
  base: Slot | null;
  detail: Slot | null;
  left: number;
}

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
interface LineChangeAnim {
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



export interface FrameStats {
  /** Time spent writing overview detail after the frame was drawn. */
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

/**
 * Time a frame may spend on the main thread writing overviews: uploading what
 * the workers sent back, handing over the files of a project being opened, and
 * asking for detail for panels that just grew large enough on screen to need
 * it, in that order. Detail is asked for after the frame is drawn, so what is
 * on screen never waits for it; what it writes shows on a later frame.
 */
const UPLOAD_BUDGET_MS = 6;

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

/** How a view is drawn; see `drawView`. */
interface ViewOpts {
  /** Where to: a tile's framebuffer, or the canvas when null. */
  target: { fbo: WebGLFramebuffer; w: number; h: number } | null;
  /** Exactly these files rather than whatever the grid finds in view. */
  only: Iterable<SceneFile> | null;
  /** Files to leave out: in a tile, those drawn live over it instead. */
  skip: ((f: SceneFile) => boolean) | null;
  /** Directory boxes as well. */
  dirs: boolean;
  /** Clear to the background first. */
  clear: boolean;
  /** The canvas's own view, which advances and reports the animations. */
  live: boolean;
  /** Rendering into a tile: no hover, no exact glyph atlas. */
  bake: boolean;
  damage?: WorldBox;
}

const LIVE: ViewOpts = {
  target: null, only: null, skip: null, dirs: true, clear: true, live: true, bake: false,
};

/**
 * Panels in view past which the canvas is drawn from tiles.
 *
 * Measured with the whole project in view: a frame of 1300 panels costs 0.9
 * milliseconds, 10,000 cost 5.3 and 30,000 cost 16. Below a few thousand the
 * live view is cheap and exactly current, and above it the tiles pay. Two
 * numbers, so hovering around one of them does not switch every frame.
 */
const FAR_ENTER = 4000;
const FAR_LEAVE = 3000;

/** Time a frame may spend rendering tiles. */
const TILE_BUDGET_MS = 6;

/** How long a tile rendered without all its detail waits before it is
 *  rendered again, and how many times it is. */
const TILE_RETRY_MS = 400;
const TILE_RETRIES = 3;

/** Shortest time between two renders of the rest image for changes inside
 *  it, as opposed to the view moving; see `renderFar`. */
const REST_MIN_MS = 250;

/** Time a frame at rest may spend making the tiles for its view. */
const REST_TILE_BUDGET_MS = 4;

const CULL_MARGIN_PX = 64;
type WorldBox = readonly [number, number, number, number];
const EVERYWHERE: WorldBox = [-Infinity, -Infinity, Infinity, Infinity];

/** How long the camera has to be still before the view counts as at rest:
 *  the exact glyph atlas, pictures 1:1, and in the far view the rest image. */
const REST_QUIET_MS = 150;

/** Slots of the label inks, in place of the token kinds the glyph pass
 *  normally colours by; see `writeLabelInk`. */
const LabelInk = {
  Text: 0,
  Faint: 1,
} as const;

const RECT_STRIDE = 12;
const OVERVIEW_STRIDE = 11;
const SPAN_STRIDE = 6;
const GLYPH_STRIDE = 6;

/**
 * The single hairline used for every separation inside a panel: its border,
 * the rule under its header, and the rules between its code columns.
 *
 * One device pixel at full strength, whatever the zoom. Defined once because
 * these three were drawn from three places with three different weights, and a
 * border at full opacity next to a separator at 0.85 reads as two kinds of
 * line for no reason: a panel's edge and the divisions inside it are the same
 * kind of statement and should look it.
 */
const HAIRLINE_PX = 1;
/**
 * How far a changed line's band steps away from the panel's own brightness,
 * towards the change colour's.
 *
 * A luminance step rather than a translucent wash over the text, and rather
 * than a plain mix. A wash at any useful strength turned light code on a dark
 * panel into light code on a light band, because `--added` is near white in
 * the sanity theme. A plain mix has the same problem. Stepping the luminance
 * keeps the contrast between the code and what it sits on bounded whatever the
 * palette says, and works on a light theme without a second rule; see
 * `bandColour`.
 *
 * `BAND` is the standing mark on a line that differs from the baseline, kept
 * low because the code is what should be read. `CHANGE` is the strength at the
 * start of a change, which settles back to `BAND`.
 */
const BAND_MIX = 0.12;
const CHANGE_MIX = 0.4;

/** Alpha per unit of mix for a band drawn over the overview texture; see
 *  `pushBand`. A change at its peak is fully opaque there: at that zoom a
 *  line is a pixel, and a pixel at forty percent is not a signal. */
const OVER_ALPHA = 2.5;

/**
 * How thick the crack marking a removal is: at least this many CSS pixels,
 * and at most this fraction of a line.
 *
 * Both ends matter. It has to hold together at the zoom where the gutter marks
 * first come up, which is two or three pixels a line, and it must not grow
 * into something that reads as a line of its own when the text is large, since
 * what it stands for is precisely the absence of lines.
 */
const GAP_PX = 2;
const GAP_OF_LINE = 0.16;

/**
 * How much of its brightness a panel keeps while a search passes it by.
 *
 * Far enough down that the matches read as the only thing on the canvas, not
 * so far that the project's shape disappears: the point of searching on a map
 * is still the map.
 */
const SEARCH_DIM = 0.22;

/** Strength of the band on a line a search found, and on the one the camera
 *  is on. Both above the standing change band, since a query is a question
 *  being asked right now. */
const HIT_MIX = 0.22;
const HIT_MIX_CURRENT = 0.55;

/**
 * How far a panel's background is washed towards the recency colour at the
 * peak of its flash.
 *
 * Strong, unlike the standing tint this replaced, because it is over in half a
 * second: what it has to do is catch the eye across a canvas of a thousand
 * panels, and then get out of the way.
 */
const FLASH_WASH = 0.55;

/**
 * Longest a panel's arrival waits for what it is to be shown with: the
 * overview at the detail its size on screen asks for, or its picture.
 *
 * A panel used to arrive as soon as its coarsest overview was written, which
 * at the opening zoom is a few smudges, and sharpen in place over the next
 * second, its picture popping in after it: every frame there, filled in
 * afterwards. Waiting for the detail shows each panel once, as it is. Capped,
 * so a detail that is slow to come costs a moment and not the panel.
 */
const ARRIVAL_WAIT_S = 0.8;

/**
 * Least space between a picture and the edge of its panel, in CSS pixels.
 *
 * The padding is in world units and the panel's edge is a hairline in screen
 * pixels, so out at the overview the padding came to a fraction of a pixel
 * (and below the picture it is none at all) and the picture reached the
 * edge: drawn after the directories, it painted over the directory's frame
 * wherever a panel sat against one, and the panel's own frame disappeared
 * into it. Two pixels keep the hairline and a pixel of air.
 */
const MEDIA_INSET_PX = 2;

/** Where a picture may go inside its panel at this zoom: under the title,
 *  inside the padding, and no closer to the edge than `MEDIA_INSET_PX`
 *  where the panel has room for that. */
export function mediaArea(n: FileNode, zoom: number): { left: number; top: number; availW: number; availH: number } {
  // Never more than a sixth of the panel, or a panel a few pixels tall at
  // the overview is all inset and its picture is not drawn at all.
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

/** On-screen floor for a stub panel, in CSS pixels. */
/** CSS pixels of picture width below which an image is not fetched at all.
 *
 *  Only what would be a dot. It was 24, from when a small picture meant a
 *  decode of its source; but both sources hold a thumbnail of every image by
 *  the time it is on screen (see sources/thumbs.ts), so a small one is a 128
 *  pixel decode, and leaving it out left a project's pictures as empty sheets
 *  at the overview zoom until somebody zoomed in. Four pixels still shows the
 *  colour of a plot. */
const MEDIA_MIN_PX = 4;

/** The same for a document's page, which has no thumbnail: each one is
 *  rasterised to order, and at 4 pixels the overview of a project with one
 *  expanded slide deck asked for 94 of them. */
export const PAGE_MIN_PX = 24;

/**
 * How much of a line box a token bar is worth, as ink.
 *
 * A bar stands in for a word, and a word is mostly background: rasterising
 * the 86 characters code is made of at the atlas size puts the ink at 15.2
 * percent of a character cell, which is 21.3 percent of a line box. So the
 * bar's colour is the average of the glyph and what is behind it, and this is
 * the weight.
 *
 * It is not that 21.3 percent, though, and the difference is worth stating:
 * the overview texture the bars take over from is rasterised with its own
 * saturation weighting and comes out far stronger than the ink alone. Averaged
 * at the honest 0.21 the panel loses a third of its luminance the moment the
 * bars arrive. Measured across the hand-over, as spread in mean luminance:
 *
 *   0.21   18.8, the bars are visibly weaker than both neighbours
 *   0.30   16.0
 *   0.42   12.3
 *   0.55    8.8
 *   0.68    6.7, flattest, and still an average rather than the flat token
 *          colour a bar used to be drawn in
 */
const BAR_INK = 0.68;

const STUB_MIN_PX = 1.5;

/**
 * Border width of a top-level directory, in device pixels. Each level in loses
 * one, down to `DIR_BORDER_MIN_PX`.
 *
 * Heavier than the hairline that panels use, and deliberately so: a region
 * boundary encloses many panels and has to be readable as the stronger
 * statement of the two. At four dropping to one, the inner levels were the
 * same weight as the panels inside them and the nesting disappeared.
 */
const DIR_BORDER_PX = 6;
const DIR_BORDER_MIN_PX = 2;

/**
 * Line count for a header, short enough to fit one.
 *
 * Thousands are abbreviated because the exact figure is not what the header is
 * for: a glance should say whether a file is small, large or enormous, and four
 * characters of panel width is a fair price for that. The status bar carries
 * the exact totals.
 */
function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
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
function aggregateState(data: FileData): LineState {
  for (let i = 0; i < data.lineState.length; i++) {
    const st = data.lineState[i];
    if (st !== LineState.Unchanged) return st as LineState;
  }
  return LineState.Unchanged;
}



export class Scene {
  private gl: GL;
  private quad: WebGLBuffer;

  private progRect: WebGLProgram;
  private progOverview: WebGLProgram;
  private progImage: WebGLProgram;
  /** Pictures on the GPU, at the resolution the zoom asks for. Absent until a
   *  source that can hand over image bytes is opened. */
  media: MediaTextures | null = null;
  /** Device pixel ratio of the frame being drawn, for asking the picture
   *  cache for a resolution in real pixels. */
  private dpr = 1;
  /** Pictures placed this frame, drawn after the panels so they sit on top of
   *  their own background. */
  private imageDraws: {
    tex: WebGLTexture; x: number; y: number; w: number; h: number; fade: number;
    /** Texture it is fading from, and how far in it is. */
    prev: WebGLTexture | null; mix: number;
    /** Drawn 1:1 at the texture's own size; see `imageVS`. */
    exact: boolean; tw: number; th: number;
  }[] = [];
  /** The camera of the frame being built, for placing pictures on the pixel
   *  grid. */
  private camNow: Camera | null = null;
  /** Where the camera was in the previous frame, to tell a moving view from a
   *  still one; see the call to `media.tick`. */
  private camWas = { x: 0, y: 0, zoom: 0 };
  /** Set from that, and read by the glyph pass: an exact atlas is worth
   *  rasterising for a view somebody is looking at, not for one being flown
   *  through. */
  private cameraStill = false;
  private zoomedAt = 0;
  private zoomStill = false;
  private progSpan: WebGLProgram;
  private progGlyph: WebGLProgram;
  private uRect: Record<string, WebGLUniformLocation | null>;
  private uOverview: Record<string, WebGLUniformLocation | null>;
  private uImage: Record<string, WebGLUniformLocation | null>;
  private uSpan: Record<string, WebGLUniformLocation | null>;
  private uGlyph: Record<string, WebGLUniformLocation | null>;

  private bgRects: InstanceBuffer;
  private fgRects: InstanceBuffer;
  private overviewByChunk = new Map<string, InstanceBuffer>();
  private spans: InstanceBuffer;
  private glyphs: InstanceBuffer;
  /** The directory labels, drawn over everything in screen space; see
   *  `drawLabels`. One glyph buffer per size, since each size is its own
   *  atlas and its own draw. */
  private labelRects: InstanceBuffer;
  private labelGlyphs = new Map<number, InstanceBuffer>();
  private labelCam = new Camera();

  /**
   * A line over the bottom of the frame, in screen space and over everything:
   * the commit a video is showing. A picture rather than glyphs, since a
   * commit's subject can hold anything, emoji and CJK included, and the atlas
   * has a few hundred cells.
   */
  private caption: { tex: WebGLTexture; w: number; h: number } | null = null;

  /** Show `image` as the caption, in device pixels, or none. */
  setCaption(image: HTMLCanvasElement | OffscreenCanvas | null): void {
    const { gl } = this;
    if (!image) {
      if (this.caption) gl.deleteTexture(this.caption.tex);
      this.caption = null;
      return;
    }
    const tex = this.caption?.tex ?? gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // Premultiplied, as every picture texture is; see imageFS.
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
    const lc = this.labelCam;
    lc.vw = cam.vw;
    lc.vh = cam.vh;
    lc.dpr = cam.dpr;
    lc.zoom = 1;
    lc.x = cam.vw / 2;
    lc.y = cam.vh / 2;
    const h = c.h / cam.dpr;
    // Texel on pixel, along the bottom edge.
    this.bindScreenTexture(lc, c.tex, c.w, c.h, [0, 0, 1, 1], [0, cam.vh - h, c.w / cam.dpr, h]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private bindScreenTexture(
    cam: Camera,
    tex: WebGLTexture,
    texW: number,
    texH: number,
    uv: readonly [number, number, number, number],
    rect: readonly [number, number, number, number],
  ): void {
    const { gl } = this;
    this.useScreenImage(cam, 1);
    gl.uniform2f(this.uImage.uTexPx, texW, texH);
    gl.uniform4f(this.uImage.uUv, ...uv);
    gl.uniform4f(this.uImage.uRect, ...rect);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    quadAttrib(gl, this.progImage, this.quad);
  }

  private useScreenImage(cam: Camera, exact: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.viewW = gl.drawingBufferWidth;
    this.viewH = gl.drawingBufferHeight;
    gl.viewport(0, 0, this.viewW, this.viewH);
    this.setView(cam);
    gl.useProgram(this.progImage);
    gl.uniformMatrix3fv(this.uImage.uView, false, this.view);
    this.pixelUniforms(this.uImage);
    gl.uniform1i(this.uImage.uTex, 0);
    gl.uniform2f(this.uImage.uViewport, this.viewW, this.viewH);
    gl.uniform1f(this.uImage.uExact, exact);
    gl.uniform1f(this.uImage.uFade, 1);
  }
  /** Ink per label slot: see `writeLabelInk`. */
  private labelInk = new Float32Array(16 * 3);
  /** What the last frame placed, for what a click lands on. */
  private placement: Placement = { labels: [], crumb: null };
  private screenDirs: ScreenDir[] = [];
  /** Hue per directory, as an index into the theme's data hues or -1; see
   *  `branchHues`. */
  private branch = new Map<string, number>();

  setBranches(hues: Map<string, number>): void {
    this.branch = hues;
  }

  textures: OverviewTextures;
  atlas: GlyphAtlas;

  private view = new Float32Array(9);
  /** The same camera for the passes that round to the pixel grid; see
   *  `Camera.writePixels`. */
  private pixels = new Float32Array(6);

  private setView(cam: Camera): void {
    cam.writeMatrix(this.view);
    cam.writePixels(this.pixels);
  }

  private pixelUniforms(u: Record<string, WebGLUniformLocation | null>): void {
    const p = this.pixels;
    this.gl.uniform2f(u.uPxScale, p[0], p[1]);
    this.gl.uniform4f(u.uPxOrigin, p[2], p[3], p[4], p[5]);
  }
  private kindFlat: Float32Array;
  /**
   * Token colours for the span bars, between the overview's damped palette and
   * the full one.
   *
   * A bar stands for a run of characters and the background between them, so
   * its colour is the average of the two rather than the ink's own colour.
   * Without that the first hand-over is a step: the texture paints a line in
   * the damped `--ov-*` colours and the bars painted the same line in full
   * token colours, which measured 0.33 mean luminance against the texture's
   * 0.14 and the real glyphs' 0.18, on the same panel at the same zoom. The
   * canvas brightened when the bars arrived, or darkened on a light theme.
   *
   * Rebuilt per frame from the glyph weight, so a bar starts out matching the
   * texture it replaces and ends up matching the text that replaces it. Twelve
   * kinds of three floats: the cost is not worth caching.
   */
  private spanFlat: Float32Array;
  private ovFlat: Float32Array;

  files = new Map<string, SceneFile>();
  /**
   * What is where, so a frame asks for what is in view instead of walking
   * the project.
   *
   * It used to walk every file and directory and test each against the view,
   * which is linear in the project whatever is on screen: measured with
   * nothing in view at all, 1.5 milliseconds a frame at ten thousand files
   * and 2.3 at thirty thousand. Built from the layout, so it is rebuilt on a
   * relayout and nowhere else.
   */
  private fileGrid = new SpatialGrid([]);
  private dirGrid = new SpatialGrid([]);
  /** Scene file per layout node, by the node's index in `layout.files`, which
   *  is what the grid answers with. Empty until the file has been added. */
  private byNode: (SceneFile | undefined)[] = [];
  private nodeIndex = new Map<string, number>();
  private dirIndex = new Map<string, number>();
  /**
   * Panels in a settle animation. Drawn from this list rather than found in
   * the grid, because an animating panel is drawn away from the rectangle the
   * grid knows it by, sliding in from wherever it was.
   */
  private animated = new Set<SceneFile>();
  /** Panels whose files are gone, fading out before their textures are let
   *  go; see `fadeOut`. Not in `files`: a file of the same name can arrive
   *  while one is still leaving. */
  private leaving = new Set<SceneFile>();
  /** Files with a clock running: a flash, marks fading, or a change playing.
   *  `advance` walks these instead of every file. */
  private active = new Set<SceneFile>();
  private nearFiles: number[] = [];
  private nearDirs: number[] = [];
  private frameNo = 0;
  /** Size of the target being drawn into, in device pixels. */
  private viewW = 1;
  private viewH = 1;

  /** The far zoom, cached; see tiles.ts. */
  private tiles: TileCache;
  /** Whether the last frame was drawn from tiles, for the hysteresis. */
  private far = false;
  /** Tiles in view still missing or out of date, so the loop keeps going. */
  private tilesPending = false;
  /** Drawing into a tile; see `drawView`. */
  private baking = false;
  /** A panel in the tile being drawn lacked the detail it needed. */
  private bakeLacking = false;
  /** The tint as last drawn into the tiles. */
  private tintWas = false;
  /** Pictures, which are drawn live over the tiles rather than baked in:
   *  their textures change with the zoom and fade in when they arrive. */
  private mediaGrid = new SpatialGrid([]);
  private mediaIdx: number[] = [];
  private nearMedia: number[] = [];

  /** Files holding a detail level, for eviction. */
  private detailed = new Set<SceneFile>();
  /** What those detail layers take, in bytes. */
  private detailBytes = 0;
  /** Panels this frame found needing a finer level than they hold, with the
   *  level and how large they are on screen, which decides who goes first. */
  private wanted = new DetailQueue<SceneFile>();
  /** Set while there is streaming left to do or a layer was just written,
   *  so the loop draws another frame. */
  private streamPending = false;
  /** Whether anything was moving on the last frame drawn; see `moving`. */
  private wasMoving = false;
  /** Path whose header the pointer is over, for the hover highlight. */
  hoveredPath: string | null = null;

  /**
   * Name the directories in screen space, with a breadcrumb, instead of in
   * their frames; see `drawLabels`. An option, off by default: the names in
   * the frames are part of the canvas and quiet, and these sit over it.
   */
  labels = false;
  /** The option as last drawn into the tiles, which hold the frame names. */
  private labelsWas = false;

  /** Sharpen the overview texture's vertical interpolation. Off only for the
   *  measurement that shows what it is worth. */
  sharpen = true;
  /** Rasterise the glyph atlas at the exact size the zoom asks for once the
   *  camera is still. Off only for the measurement that shows what it is
   *  worth: with it off, glyphs come from the nearest fixed level and are
   *  scaled, which is what text-check compares against. */
  exactGlyphAtlas = true;
  /** Draw the far zoom from tiles. Off only for the measurement that
   *  compares the two: far-check draws the same view both ways. */
  tiled = true;
  /** Colour the overview by language family. Off by default: what the canvas
   *  is for is the shape of a project and what changed in it, and a second
   *  colour scheme on top of the syntax colours is a third thing competing for
   *  the same pixels. Switched on from the View menu, and by lang-check, which
   *  measures what it separates. */
  tintLanguages = false;
  /** How much of the overview's colour comes from the language rather than the
   *  tokens on this frame. Written by `render` from the zoom. */
  private langTint = 0;
  /** One tint vector per language family, flattened for the uniform. */
  private familyFlat = new Float32Array(FAMILY_COUNT * 3);

  /**
   * Paths matching the search, or null when nothing is being searched.
   *
   * Everything else is drawn dimmed rather than hidden. Hiding would answer
   * "where is this file" by removing the thing that makes the answer legible:
   * the shape of the project around it. Dimming keeps the map and marks the
   * destination on it.
   */
  private matched: Set<string> | null = null;
  /** Directories holding a match, so a lit panel is not inside a dark box. */
  private matchedDirs = new Set<string>();
  /** Scratch transform for a dimmed panel, so dimming allocates nothing. */
  private dimTf: Transform = { scale: 1, bx: 0, by: 0, alpha: 1 };

  /**
   * Content hits per path, as flat line and column pairs.
   *
   * Separate from the matching path set because they answer different
   * questions and are drawn differently: a path match lights a whole panel,
   * a content hit marks the lines inside it.
   */
  private hits = new Map<string, number[]>();
  /** The hit the camera is on, so it can be drawn as the current one. */
  private current: { path: string; line: number } | null = null;

  setHits(hits: Map<string, number[]>, current: { path: string; line: number } | null): void {
    this.hits = hits;
    this.current = current;
    this.tiles.invalidateAll();
    this.damageRest();
  }

  /**
   * World rectangle of one source line, for the camera to fly to.
   *
   * Follows the same wrap offsets and column geometry the text pass draws
   * from, rather than a second calculation of where a line is: those two
   * drifting apart is how a search flies to the wrong place in a panel that
   * wraps into eleven columns.
   */
  lineRect(path: string, line: number): [number, number, number, number] | null {
    const f = this.files.get(path);
    if (!f || f.node.stub) return null;
    const g = f.node.geom;
    const row = f.rows[Math.min(line, Math.max(0, f.data.lineCount - 1))];
    const column = Math.min(g.columns - 1, Math.floor(row / g.linesPerColumn));
    const x = f.node.x + textOriginX + column * columnPitch(g);
    const y =
      f.node.y + textOriginY + (row - column * g.linesPerColumn) * metrics.lineHeight;
    return [x, y, columnWidth(g), metrics.lineHeight];
  }

  /** Take a set of matching paths, or null to stop searching. */
  setSearch(paths: Set<string> | null): void {
    this.matched = paths;
    this.matchedDirs.clear();
    this.tiles.invalidateAll();
    this.damageRest();
    if (!paths) return;
    // Every directory on the way to a match, so the boxes around it stay lit.
    for (const path of paths) {
      let cut = path.indexOf('/');
      while (cut > 0) {
        this.matchedDirs.add(path.slice(0, cut));
        cut = path.indexOf('/', cut + 1);
      }
    }
    this.matchedDirs.add('');
  }

  /** Whether a search is running. */
  get searching(): boolean {
    return this.matched !== null;
  }

  /** Dim what the search did not match, by folding it into the transform the
   *  settle animation already applies. */
  private dim(): void {
    const tf = this.tf;
    this.dimTf.scale = tf.scale;
    this.dimTf.bx = tf.bx;
    this.dimTf.by = tf.by;
    this.dimTf.alpha = tf.alpha * SEARCH_DIM;
    this.tf = this.dimTf;
  }

  /** The world rect the view being drawn covers, with its margin. */
  private viewRect: [number, number, number, number] = [0, 0, 0, 0];

  /** Transform in force while the current panel's geometry is pushed. */
  private tf: Transform = IDENTITY;
  /** Longest distance from the layout centre, for the appearance stagger. */
  private spread = 1;
  /**
   * Settle animations for the directory regions, by path.
   *
   * Kept apart from the files because a directory has no scene state of its
   * own: it is read straight out of the layout every frame. Without these the
   * frames jump to their new places while the panels inside them are still
   * sliding, which reads as the regions tearing loose from their contents and
   * was the largest part of what a relayout looked like.
   */
  private dirAnims = new Map<string, PanelAnim>();
  /** Directories that have shown a panel, by path. A directory is drawn only
   *  once the first panel in it is, and arrives with that panel: the
   *  project used to open as a set of empty boxes that filled in. */
  private shownDirs = new Set<string>();
  /** The last frame's arrival, for scripts/arrival-check.mjs: panels that
   *  arrived in it, how many of those without the detail they are to be
   *  shown with, and how many directories were drawn. */
  arrival = { shown: 0, lacking: 0, dirs: 0 };
  /** Panels whose directories have been told they are showing. */
  private announced = new WeakSet<SceneFile>();
  /** True while at least one panel is still animating, so the frame loop can
   *  tell whether the picture is still changing on its own. */
  animating = false;
  /**
   * Keep the panels of a project that just opened at the start of their
   * arrival, drawn but invisible, until the app lets them go.
   *
   * The first frames that draw a new project's textures are the expensive
   * ones: measured in Chromium on the GPU, opening the demo, frames of 200 to
   * 570 milliseconds, gone when nothing is drawn and still there with any
   * one pass left out, so it is the textures reaching the GPU rather than
   * anything a pass does. The arrival ran through them, clamped to a tenth of
   * a second per frame, and was three or four jumps instead of a bloom.
   * Drawn invisibly, those frames pay for the upload, and the arrival plays
   * once frames come at their normal rate; see `CanvasApp.releaseAppear`.
   */
  holdAppear = false;
  /** True while a change is still playing out on some file. */
  changing = false;
  stats: FrameStats = {
    visibleFiles: 0, overviewQuads: 0, spanQuads: 0, glyphQuads: 0,
    rectQuads: 0, pxPerLine: 0, cpuMs: 0, streamMs: 0,
    detailWrites: 0, tiles: 0, tileMs: 0, restMs: 0, far: false, tileLevel: 0,
  };
  private frameTiles = 0;
  private frameTileMs = 0;
  private frameRestMs = 0;
  private frameWrites = 0;

  constructor(gl: GL, public layout: Layout, private text: TextSource, private pal: Palette) {
    this.gl = gl;
    this.quad = unitQuad(gl);
    this.textures = new OverviewTextures(gl, pal.overview);
    this.atlas = new GlyphAtlas(gl);
    this.kindFlat = new Float32Array(pal.token.length * 3);
    this.spanFlat = new Float32Array(pal.token.length * 3);
    this.ovFlat = new Float32Array(pal.token.length * 3);

    this.progRect = createProgram(gl, rectVS, rectFS, 'rect');
    this.progOverview = createProgram(gl, overviewVS, overviewFS, 'overview');
    this.progImage = createProgram(gl, imageVS, imageFS, 'image');
    this.progSpan = createProgram(gl, spanVS, spanFS, 'span');
    this.progGlyph = createProgram(gl, glyphVS, glyphFS, 'glyph');
    this.uRect = uniforms(gl, this.progRect, ['uPxScale', 'uPxOrigin', 'uViewport']);
    this.uOverview = uniforms(gl, this.progOverview, [
      'uView', 'uTex', 'uTexRows', 'uSharp', 'uLangTint', 'uFamily[0]',
    ]);
    this.uImage = uniforms(gl, this.progImage, [
      'uView', 'uPxScale', 'uPxOrigin', 'uTex', 'uRect', 'uFade', 'uViewport', 'uExact', 'uTexPx',
      'uUv',
    ]);
    this.uSpan = uniforms(gl, this.progSpan, ['uView', 'uKind[0]']);
    this.uGlyph = uniforms(gl, this.progGlyph, [
      'uPxScale', 'uPxOrigin', 'uKind[0]', 'uAtlas', 'uCell', 'uGridCols', 'uGridRows',
      'uPhases', 'uViewport', 'uBoxPx', 'uEmWorld',
    ]);

    this.tiles = new TileCache(gl);
    this.bgRects = new InstanceBuffer(gl, RECT_STRIDE, 2048);
    this.fgRects = new InstanceBuffer(gl, RECT_STRIDE, 2048);
    this.spans = new InstanceBuffer(gl, SPAN_STRIDE, 65536);
    this.glyphs = new InstanceBuffer(gl, GLYPH_STRIDE, 65536);
    this.labelRects = new InstanceBuffer(gl, RECT_STRIDE, 256);

    this.writeKindFlat();
    this.measureSpread();
    this.index();

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  dispose(): void {
    const { gl } = this;
    this.onChange = null;
    for (const p of [this.progRect, this.progOverview, this.progImage, this.progSpan, this.progGlyph]) gl.deleteProgram(p);
    gl.deleteBuffer(this.quad);
    for (const b of [
      this.bgRects, this.fgRects, this.spans, this.glyphs, this.labelRects,
      ...this.overviewByChunk.values(), ...this.labelGlyphs.values(),
    ]) b.dispose();
    this.textures.dispose();
    this.atlas.dispose();
    this.tiles.dispose();
    if (this.rest) {
      gl.deleteTexture(this.rest.tex);
      gl.deleteFramebuffer(this.rest.fbo);
      this.rest = null;
    }
    this.setCaption(null);
    this.media?.dispose();
  }

  /**
   * Take a new layout without rebuilding the scene.
   *
   * Rebuilding is what `open` used to do on every relayout, and it costs what
   * a first load costs: measured on a 989 file project, 1813 ms of which 1380
   * was re-uploading textures that had not changed, with the canvas
   * progressively refilling from empty the whole time. The reorder animation
   * was invisible underneath it.
   *
   * What actually has to change depends on the edit, and the two regimes are
   * far apart. Measured on the same project, adding five lines to one file:
   *
   * | case | panels keeping their rect | keeping their column geometry |
   * |---|---|---|
   * | the common edit | 100% | 100% |
   * | one that reshuffles | 0% | 17.6% |
   *
   * So the common edit needs nothing at all, and even a reshuffle keeps a
   * sixth of the textures. Returns the paths whose texture content has to be
   * written again, for the caller to spread over frames; everything else is
   * done by the time this returns.
   */
  relayout(layout: Layout): string[] {
    const wasDir = new Map(
      this.layout.dirs.map((d) => [d.path, { x: d.x, y: d.y, w: d.w, h: d.h }]),
    );
    this.layout = layout;
    this.measureSpread();

    // The regions move with their contents.
    this.dirAnims.clear();
    for (const d of layout.dirs) {
      const was = wasDir.get(d.path);
      if (was && !same(was, d)) this.dirAnims.set(d.path, slideFrom(was, d));
    }

    const byPath = new Map(layout.files.map((n) => [n.path, n]));

    // Files that are gone give their texture layer back, or a watched project
    // would leak one per save.
    let gone = false;
    for (const [path, f] of [...this.files]) {
      if (byPath.has(path)) continue;
      this.files.delete(path);
      gone = true;
      // Faded out where it was, holding its texture until it has; see
      // `fadeOut`. A placeholder has nothing to fade.
      if (f.node.stub) {
        this.dropDetail(f);
        continue;
      }
      this.cancelWrite(f);
      f.anim = fadeOut(f.node);
      f.change = null;
      f.leaving = true;
      this.leaving.add(f);
    }
    if (gone) {
      for (const f of [...this.animated]) if (!this.files.has(f.node.path)) this.animated.delete(f);
      for (const f of [...this.active]) if (!this.files.has(f.node.path)) this.active.delete(f);
    }

    const rewrite: string[] = [];
    for (const node of layout.files) {
      const f = this.files.get(node.path);
      if (!f) {
        // New file. The caller adds it, which is where its texture comes from.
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

      // The wrap offsets follow the new column width immediately, even when
      // the texture write is deferred: the draw passes walk screen rows, so
      // leaving them disagreeing with the geometry would stretch the overview
      // for however many frames the write takes to arrive.
      const colsChanged = before.cols !== node.geom.cols;
      if (colsChanged) f.rows = wrapOffsets(f.data.lineCols, node.geom.cols);
      const rows = f.rows[f.data.lineCount];

      // Only noted, not acted on: the layer is swapped in `ensure`, at the
      // moment the new content is written. Releasing it here would blank the
      // panel for however many frames the rewrite takes to arrive, which on a
      // reshuffling edit is most of a second and most of the panels.
      if (rows !== f.wroteRows || node.geom.cols !== f.wroteCols) {
        rewrite.push(node.path);
      }

      f.node = node;
    }
    this.index();
    return rewrite;
  }

  /** Rebuild the grids and the node lookup from the current layout. */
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
    // Every position may have moved.
    this.tiles.clear();
    this.damageRest();
  }

  /** Put a file in the map and where the grid's answers find it. */
  private add(path: string, file: SceneFile): void {
    const existing = this.files.get(path);
    if (existing) {
      this.animated.delete(existing);
      this.active.delete(existing);
    }
    this.files.set(path, file);
    const i = this.nodeIndex.get(path);
    if (i !== undefined) this.byNode[i] = file;
    if (file.anim) this.animated.add(file);
    const delay = this.toMark.get(path);
    if (delay !== undefined) {
      this.toMark.delete(path);
      this.markAdded(file, delay);
    }
  }

  /** Half the layout's diagonal, which the appearance stagger is spread over. */
  private measureSpread(): void {
    const [x0, y0, x1, y1] = this.layout.bounds;
    this.spread = Math.max(1, Math.hypot(x1 - x0, y1 - y0) / 2);
  }

  /**
   * How a panel that was not on screen before arrives: it settles into its
   * slot, delayed by its distance from the centre so a project blooms outward
   * rather than appearing as one block.
   *
   * A panel that was already here is handled by `relayout`, which knows where
   * it was and slides it from there.
   */
  private animFor(node: FileNode): PanelAnim | null {
    // Not for a project large enough to open in the far view. A panel there
    // is a few pixels across and the settling cannot be seen, and a panel
    // animating keeps the view from being drawn from tiles: opening a hundred
    // thousand files drew every one of them live on every frame until the
    // last had arrived.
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
    // One tint vector per language family, from the palette's data hues.
    // Worked out here rather than per frame: it changes with the theme and
    // nothing else.
    this.familyFlat = familyTints(
      familyColours(this.pal.data, this.pal.surface.reducedInk),
    );
    // The damped palette the overview textures are rasterised with. Held
    // separately so the bars can start from it.
    this.pal.overview.forEach((hex, i) => {
      const [r, g, b] = rgb(hex);
      this.ovFlat[i * 3] = r;
      this.ovFlat[i * 3 + 1] = g;
      this.ovFlat[i * 3 + 2] = b;
    });
  }

  /**
   * Bar colours for this frame.
   *
   * A bar stands in for a word, and a word is mostly background: the ink of
   * the rasterised font covers 15.2 percent of a character cell, which is
   * 21.3 percent of a line box. Drawn in the token's own colour a bar is
   * therefore a solid block where the text it replaces is a few strokes, and
   * that is the step you see at the hand-over, in both directions. So the
   * colour is the average of the glyph and what is behind it, weighted by how
   * much of the line the bar covers: a shorter bar has to be stronger to carry
   * the same ink.
   *
   * From there it moves to the full token colour as the glyphs come up, since
   * by then the glyphs are drawing the ink and the bars are only supporting
   * them.
   */
  private writeSpanFlat(toGlyphs: number, barFill: number): void {
    const k = Math.min(1, Math.max(0, toGlyphs));
    const mix = Math.min(1, BAR_INK / Math.max(0.05, barFill));
    const [br, bg, bb] = rgb(this.pal.surface.panelBg);
    for (let i = 0; i < this.spanFlat.length; i += 3) {
      const back = [br, bg, bb];
      for (let c = 0; c < 3; c++) {
        // The bar as the average of glyph and background.
        const averaged = back[c] + (this.kindFlat[i + c] - back[c]) * mix;
        this.spanFlat[i + c] = averaged + (this.kindFlat[i + c] - averaged) * k;
      }
    }
  }

  /**
   * Adopt a new theme. Token and surface colours are uniforms and change for
   * free, but the overview colours are baked into the texture layers, so every
   * file has to be re-rasterised. At a few hundred files that is a visible
   * blink, which is why it happens on an explicit theme switch and nowhere
   * else.
   */
  setPalette(pal: Palette): void {
    this.pal = pal;
    this.kindFlat = new Float32Array(pal.token.length * 3);
    this.spanFlat = new Float32Array(pal.token.length * 3);
    this.ovFlat = new Float32Array(pal.token.length * 3);
    this.writeKindFlat();
    this.textures.setColors(pal.overview);
    for (const f of this.files.values()) {
      if (f.node.stub) continue;
      // Every overview again, on the workers when there are some: a theme
      // switch on a hundred thousand files would otherwise hold the window
      // for half a minute. Each panel keeps its old colours until its new
      // ones are in.
      const w = f.writing;
      this.write(f, w?.data ?? f.data, (w?.detail ?? f.detail)?.level ?? null, true);
    }
    this.tiles.invalidateAll();
    this.damageRest();
  }

  addFile(node: FileNode, data: FileData): void {
    // Stubs draw from geometry alone, so they get no texture layer. On a repo
    // whose artefacts outweigh its source this is most of the memory saved.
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
      waited: 0,
      writing: null,
    };
    this.add(node.path, f);
    this.write(f, data, null, true);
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
  private write(f: SceneFile, data: FileData, detail: number | null, base: boolean): void {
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
          this.onChange?.();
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

  private uploadArrived(): void {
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

  private arrived: Arrived[] = [];
  private writeLeft = UPLOAD_BUDGET_MS;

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
    if (w.base) this.invalidateTiles(f);
    this.onChange?.();
  }

  private show(f: SceneFile, data: FileData, rows: Uint32Array): void {
    f.data = data;
    f.state = aggregateState(data);
    f.family = familyOf(data.langId);
    f.rows = rows;
  }

  private cancelWrite(f: SceneFile): void {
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

  private baseWrites = 0;
  private detailWrites = 0;

  /** Rasterises the base overviews of a project being opened; see
   *  rasterpool.ts. Null where workers are not available. */
  private pool: RasterPool | null = sharedPool();

  /** Called when something arrived that changes the picture, so the frame
   *  loop, which parks when nothing moves, draws again. */
  onChange: (() => void) | null = null;

  /** The workers have as much as they can use; hand over more later. */
  rasterSaturated(): boolean {
    return this.pool?.saturated ?? false;
  }

  /** Detail this view asked for and has not got yet: overview levels still
   *  to be written, or tiles still to be made. */
  detailPending(): boolean {
    return this.streaming() || this.tilesPending;
  }

  private streaming(): boolean {
    return this.streamPending || this.detailWrites > 0;
  }

  gpuBytes(): number {
    const r = this.rest;
    const c = this.caption;
    return this.textures.stats().bytes + this.tiles.bytes() + this.atlas.bytes()
      + (r ? textureBytes(r.w, r.h, false) : 0) + (c ? textureBytes(c.w, c.h, false) : 0)
      + (this.media?.stats().bytes ?? 0);
  }

  /** Overviews still out on a worker, other than detail streaming in. */
  rasterBusy(): boolean {
    return this.baseWrites > 0;
  }

  /**
   * Add a file, or rewrite one already here whose column width changed.
   *
   * The caller works through a queue of paths and does not have to know which
   * case each one is: after a relayout some are new panels and some are
   * existing panels whose texture no longer matches their geometry.
   */
  ensure(node: FileNode, data: FileData): void {
    const f = this.files.get(node.path);
    if (!f) {
      this.addFile(node, data);
      return;
    }
    f.node = node;
    this.write(f, data, f.detail?.level ?? null, true);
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
    if (f.change?.pending) this.write(f, f.change.pending, f.detail?.level ?? null, true);
    f.change = null;

    const next = signatures(data.lineCount, data.lineCols, data.spanStart, data.spans);
    const diff = diffLines(f.sig, next);

    // Nothing to play: identical content, or so much of it changed that
    // animating each line individually would say less than replacing the
    // panel. A checkout is the second case.
    if (diff.wholesale || (diff.removed.length === 0 && diff.added.length === 0)) {
      this.write(f, data, f.detail?.level ?? null, true);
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
  private warmUp(f: SceneFile, delay: number): void {
    f.since = -delay;
    f.shownMark = delay > 0 ? 0 : 1;
  }

  /**
   * Advance a change by `dt`, swapping the content when the removal is done.
   *
   * Returns true while there is still something to draw, so the frame loop
   * knows the picture is changing on its own.
   */
  private advanceChange(f: SceneFile, dt: number): boolean {
    const ch = f.change;
    if (!ch) return false;
    ch.t += dt;
    if (ch.phase === 'remove') {
      if (ch.t < timing.changeOut) return true;
      // The old lines are gone; now the new ones arrive, once their overview
      // is written, so the panel never shows them over the old one.
      if (ch.pending && f.data !== ch.pending && f.writing?.data !== ch.pending) {
        this.write(f, ch.pending, f.detail?.level ?? null, true);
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
   * Whether a file still fits the panel it was laid out into.
   *
   * A texture slot is allocated for a fixed number of rows, so a file that
   * grew past it would be written truncated. The caller uses this to decide
   * between an in-place update and a relayout; asking here rather than in the
   * caller keeps the row count and the slot size in one place.
   */
  fits(path: string, data: FileData): boolean {
    const f = this.files.get(path);
    if (!f) return false;
    if (f.node.stub) return true;
    const geom = f.node.geom;
    const rows = visualRowsCached(data.lineCols, geom.cols);
    return rows <= geom.columns * geom.linesPerColumn && rows <= f.slot.texRows;
  }

  /**
   * Whether anything in the scene changes the picture on its own next frame.
   *
   * Panel animations, a change playing, and heat decaying, which moves a
   * border colour a little every frame for ninety seconds. The renderer skips
   * a frame when nothing here is true and nothing outside has changed.
   *
   * Answered from the last frame drawn rather than recomputed, which would be
   * another walk over every file before every frame. One frame of over-drawing
   * when something stops is the price, and it is not visible.
   */
  moving(): boolean {
    return this.wasMoving;
  }

  /** Files that differ from the baseline, by their own drawn state. */
  /** Whether a path has a panel in this scene. */
  has(path: string): boolean {
    return this.files.has(path);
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

  /** Created files whose panels have not arrived yet, with their delays;
   *  see `markCreated`. */
  private toMark = new Map<string, number>();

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
        this.write(f, f.change.pending, f.detail?.level ?? null, true);
      }
      f.change = null;
      f.since = Infinity;
      f.shownMark = 0;
      f.data.lineState.fill(LineState.Unchanged);
      f.state = LineState.Unchanged;
      this.invalidateTiles(f);
    }
    this.active.clear();
    this.toMark.clear();
    this.changing = false;
  }

  private markAdded(f: SceneFile, delay = 0): void {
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

  private pushRect(
    b: InstanceBuffer, x: number, y: number, w: number, h: number,
    fill: number, fillA: number, border: number, borderPx: number,
  ): void {
    const tf = this.tf;
    // Something faded all the way out is not drawn at all. Its border would
    // otherwise be drawn in the canvas colour below, which is not what is
    // behind a panel inside a directory: every panel waiting to arrive showed
    // as a dark outline on its directory's fill.
    if (tf.alpha < 1 / 255) return;
    const o = b.alloc();
    const d = b.data;
    d[o] = x * tf.scale + tf.bx;
    d[o + 1] = y * tf.scale + tf.by;
    d[o + 2] = w * tf.scale;
    d[o + 3] = h * tf.scale;
    // Unpacked in place. `rgb` returns a tuple, and two of those per
    // rectangle is several thousand arrays a frame for the collector.
    d[o + 4] = ((fill >> 16) & 0xff) / 255;
    d[o + 5] = ((fill >> 8) & 0xff) / 255;
    d[o + 6] = (fill & 0xff) / 255;
    d[o + 7] = fillA * tf.alpha;
    // A border has no alpha of its own in the instance data, so a transform
    // that fades something out has to fade the border by blending it into the
    // background instead. Without this a dimmed panel kept its bright outline,
    // and a search that dimmed nine hundred panels still showed nine hundred
    // frames at full strength: the grid, not the matches, was what you saw.
    const edge = tf.alpha < 1 ? lerp(border, this.pal.surface.bg, 1 - tf.alpha) : border;
    // The border width is in device pixels, so it is the one thing that must
    // not scale: a hairline is a hairline at every zoom, and that is what
    // keeps it from shimmering.
    d[o + 8] = ((edge >> 16) & 0xff) / 255;
    d[o + 9] = ((edge >> 8) & 0xff) / 255;
    d[o + 10] = (edge & 0xff) / 255;
    d[o + 11] = borderPx;
  }

  private drawRects(b: InstanceBuffer): void {
    if (b.count === 0) return;
    const { gl } = this;
    gl.useProgram(this.progRect);
    this.pixelUniforms(this.uRect);
    gl.uniform2f(this.uRect.uViewport, this.viewW, this.viewH);
    b.upload();
    quadAttrib(gl, this.progRect, this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
    instanceAttribs(gl, this.progRect, RECT_STRIDE, [
      ['aRect', 4, 0], ['aFill', 4, 4], ['aBorder', 4, 8],
    ]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
  }

  /**
   * Advance everything that moves on its own, and say what it costs.
   *
   * Apart from `render` because the two questions are different: this one is
   * "has anything changed", which has to be asked on a clock whatever is on
   * screen, and drawing is the expensive answer to it. A glow fades over
   * ninety seconds and a frame costs 0.7 milliseconds, so asking and drawing
   * in one place meant 5400 frames for one save and an app that never parked
   * while an agent worked. Ticking is a few microseconds: one walk over the
   * files, no GL.
   *
   * `redraw` says the picture would come out different, `ticking` says
   * something is still in flight and the loop has to keep asking.
   */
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
        this.invalidateTiles(f);
      }
    }
    // Reported apart from the glow, which also ticks but for ninety seconds:
    // `settling` means a motion is in progress, and something waiting for the
    // canvas to come to rest must not wait for a fade.
    this.changing = changing;
    // Stopped, but not drawn at rest yet: kept going until the view has been
    // still for long enough, and then drawn once more, sharp, without anyone
    // having to move the camera again.
    if (!this.cameraStill) {
      ticking = true;
      if (clock.now() - this.movedAt >= REST_QUIET_MS) redraw = true;
    }
    if (
      this.animating || this.streamPending || this.tilesPending || this.glyphsPending || this.arrived.length > 0
      || this.media?.fading()
    ) {
      ticking = true;
      redraw = true;
    }
    this.wasMoving = redraw;
    return { redraw, ticking };
  }

  render(cam: Camera, dt: number): void {
    this.uploadArrived();
    const t0 = performance.now();
    this.glyphsPending = false;
    // The clock eviction order is measured in, and the device ratio the
    // picture resolution is asked for in; both are per frame. Whether the
    // camera moved into this frame goes with it: picture decoding waits for
    // the view to come to rest rather than chasing a pan.
    const moving =
      cam.x !== this.camWas.x || cam.y !== this.camWas.y || cam.zoom !== this.camWas.zoom;
    if (moving) this.movedAt = clock.now();
    if (cam.zoom !== this.camWas.zoom) this.zoomedAt = clock.now();
    this.zoomStill = clock.now() - this.zoomedAt >= REST_QUIET_MS;
    // At rest only once it has stayed there a moment, not in the first frame
    // without movement. Input arrives at its own rate rather than once per
    // frame, and anything else that keeps the loop going, detail streaming in
    // or a picture fading, draws frames between two steps of a zoom. Each of
    // those counted as rest, so every other frame of a gesture drew the text
    // from the exact atlas and the pictures 1:1, and the one after from the
    // nominal ones: 159 switches in 160 frames of a wheel zoom, which is the
    // flicker.
    this.cameraStill = !moving && clock.now() - this.movedAt >= REST_QUIET_MS;
    this.camWas.x = cam.x;
    this.camWas.y = cam.y;
    this.camWas.zoom = cam.zoom;
    this.media?.tick(moving);
    this.camNow = cam;
    this.dpr = cam.dpr;
    // Asked for by a view that is no longer on screen.
    if (moving) this.wanted.clear();
    if (this.labels !== this.labelsWas) {
      this.labelsWas = this.labels;
      this.tiles.invalidateAll();
      this.damageRest();
    }
    if (this.tintLanguages !== this.tintWas) {
      this.tintWas = this.tintLanguages;
      this.tiles.invalidateAll();
      this.damageRest();
    }

    let visibleFiles: number;
    let overviewQuads = 0;
    let rectQuads = 0;
    this.frameTiles = 0;
    this.frameTileMs = 0;
    this.frameRestMs = 0;
    this.frameWrites = 0;
    if (this.farView(cam)) {
      visibleFiles = this.renderFar(cam, dt);
    } else {
      this.tilesPending = false;
      visibleFiles = this.drawView(cam, dt, LIVE);
      for (const b of this.overviewByChunk.values()) overviewQuads += b.count;
      rectQuads = this.bgRects.count + this.fgRects.count;
    }
    if (this.labels) this.drawLabels(cam);
    else this.placement = { labels: [], crumb: null };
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
      tiles: this.frameTiles,
      tileMs: this.frameTileMs,
      restMs: this.frameRestMs,
      far: this.far,
      tileLevel: this.tileLevel(cam),
    };
    // After the frame is drawn and measured: what it writes shows next frame.
    const ts = performance.now();
    this.stream(this.frameNo);
    this.stats.streamMs = performance.now() - ts;
    this.stats.detailWrites = this.frameWrites;
    this.writeLeft = UPLOAD_BUDGET_MS;
  }

  /**
   * Draw the scene as seen by `cam` into a target: the canvas, or a tile.
   *
   * One pass for both, so a tile is exactly what the live view would have
   * drawn there. Returns how many panels it drew.
   */
  private drawView(cam: Camera, dt: number, opts: ViewOpts): number {
    const { gl } = this;
    const pxPerLine = metrics.lineHeight * cam.zoom;
    // A tile is not a view anybody holds still on: no exact glyph atlas for
    // it, and no exact pictures, which are not in tiles anyway.
    const stillWas = this.cameraStill;
    if (opts.bake) this.cameraStill = false;
    this.baking = opts.bake;
    this.measureInk(cam.zoom, cam.dpr);

    // A partition of one across the three representations; see lod.ts for why
    // that property is worth having a module and a test for.
    const w = lodWeights(pxPerLine);
    this.langTint = this.tintLanguages ? languageTint(pxPerLine) : 0;
    const overviewFade = w.overview;
    const spanFade = w.spans;
    const glyphFade = w.glyphs;

    this.setView(cam);
    const [vx0, vy0, vx1, vy1] = this.cullBox(cam, opts.damage ?? EVERYWHERE);
    this.viewRect = [vx0, vy0, vx1, vy1];

    this.bgRects.reset();
    this.fgRects.reset();
    this.spans.reset();
    this.glyphs.reset();
    this.imageDraws.length = 0;
    for (const b of this.overviewByChunk.values()) b.reset();

    let stillAnimating = false;

    // Directory boxes, outermost first, which is the layout's order: a child
    // drawn before its parent would be washed over by the parent's fill. So
    // the ones in view and the ones sliding are gathered by index and sorted.
    const dirs = this.layout.dirs;
    const dirIdx = opts.dirs ? this.dirGrid.near(vx0, vy0, vx1, vy1, this.nearDirs) : [];
    if (opts.dirs && this.dirAnims.size > 0) {
      // A relayout can slide every directory at once, so not `includes`.
      const have = new Set(dirIdx);
      for (const path of this.dirAnims.keys()) {
        const i = this.dirIndex.get(path);
        if (i !== undefined && !have.has(i)) dirIdx.push(i);
      }
    }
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
      // A directory with nothing matching inside it recedes with its files,
      // so the lit panels are not sitting in bright boxes.
      if (this.matched && !this.matchedDirs.has(d.path)) this.dim();
      this.pushDir(d, cam.zoom);
    }
    this.tf = IDENTITY;

    const frame = ++this.frameNo;
    let visibleFiles = 0;
    const draw = (f: SceneFile): void => {
      if (f.drawnAt === frame) return;
      if (opts.skip?.(f)) return;
      const n = f.node;

      // Advance the settle animation and work out the transform before
      // culling, because a panel sliding in from off screen is visible at its
      // animated position while its target is not yet in view, and the other
      // way round on the way out.
      this.tf = IDENTITY;
      // A panel is shown with its contents or not at all: until its texture
      // is written it is not drawn, and its arrival waits with it. It used to
      // settle in as an empty frame and have its contents pop in after, a
      // few frames or, while a large folder was being read, seconds later.
      if (!f.ready) {
        f.drawnAt = frame;
        return;
      }
      if (f.anim) {
        // A panel settling in waits, invisible, while the arrival is held;
        // see `holdAppear`. A relayout's slide does not.
        // And one arriving after that waits, invisible, for the detail it is
        // to be shown with; see `ARRIVAL_WAIT_S`.
        const arriving = f.anim.a0 === 0 && !f.anim.out;
        const lacking = arriving && f.anim.t <= f.anim.delay && f.waited < ARRIVAL_WAIT_S
          && this.lacksDetail(f, overviewFade, pxPerLine, cam.zoom);
        if (this.holdAppear && arriving) {
          // Held as a whole; see above.
        } else if (lacking) {
          // Its turn in the wave comes as it would, and then waits there.
          if (f.anim.t >= f.anim.delay) f.waited += dt;
          f.anim.t = Math.min(f.anim.t + dt, f.anim.delay);
        } else {
          f.anim.t += dt;
        }
        if (finished(f.anim)) {
          f.anim = null;
          this.animated.delete(f);
          // Faded all the way: not drawn again, and let go of below.
          if (f.leaving) return;
        } else {
          stillAnimating = true;
          this.tf = transformFor(n, f.anim);
        }
      }
      // Marked before culling: advancing the animation twice in one frame,
      // once from each list, would run it at double speed.
      f.drawnAt = frame;
      if (this.tf.alpha >= 1 / 255 && !this.announced.has(f)) {
        this.announce(f);
        if (f.anim && f.anim.a0 === 0 && !f.anim.out) {
          arrival.shown++;
          if (this.lacksDetail(f, overviewFade, pxPerLine, cam.zoom)) arrival.lacking++;
        }
      }

      // The rect as it will actually be drawn.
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

      // A stub is a frame and a hatch, at every zoom level. It says the file
      // is there and stops: no overview texture, no tokens, no glyphs, and no
      // area proportional to its size. That is the whole point of the mode.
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
      // The change bands at every zoom, not only where the lines can be
      // read: out where a panel is a few pixels of texture, a band across
      // the lines that changed is the only thing that says where in the file
      // it was. Over the texture there, behind the text here.
      const over = w.overview >= 0.5;
      this.pushGutter(f, cam.zoom, vy0, vy1, over);
      this.pushChangeBands(f, vy0, vy1, over);
      if (spanFade > 0.004 || glyphFade > 0.004) this.pushHits(f, vy0, vy1);
    };
    // Sliding panels first, from their own list, then whatever else is in
    // view. A panel in both is drawn once.
    if (opts.only) {
      for (const f of opts.only) draw(f);
    } else {
      // The ones leaving first, so the neighbours sliding into their place
      // are drawn over them.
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
        this.textures.release(f.slot);
        this.dropDetail(f);
        this.leaving.delete(f);
      }
    }
    this.tf = IDENTITY;
    if (opts.live) this.animating = stillAnimating;
    this.cameraStill = stillWas;
    this.baking = false;

    // Draw.
    const target = opts.target;
    this.viewW = target ? target.w : gl.drawingBufferWidth;
    this.viewH = target ? target.h : gl.drawingBufferHeight;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, this.viewW, this.viewH);
    if (opts.damage) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(...this.scissorBox(cam, opts.damage));
    }
    if (opts.clear) {
      const [br, bg, bb] = rgb(this.pal.surface.bg);
      gl.clearColor(br, bg, bb, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    this.drawRects(this.bgRects);
    this.drawOverview();
    this.drawImages();
    this.writeSpanFlat(glyphFade, spanBarHeight(pxPerLine));
    this.drawSpans();
    this.drawGlyphs(pxPerLine, cam.dpr);
    this.drawRects(this.fgRects);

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
    const w = this.viewW;
    const h = this.viewH;
    const kx = w / cam.vw;
    const ky = h / cam.vh;
    const x0 = Math.max(0, Math.floor(w / 2 + ((damage[0] - cam.x) * cam.zoom - CULL_MARGIN_PX) * kx));
    const x1 = Math.min(w, Math.ceil(w / 2 + ((damage[2] - cam.x) * cam.zoom + CULL_MARGIN_PX) * kx));
    const y0 = Math.max(0, Math.floor(h / 2 - ((damage[3] - cam.y) * cam.zoom + CULL_MARGIN_PX) * ky));
    const y1 = Math.min(h, Math.ceil(h / 2 - ((damage[1] - cam.y) * cam.zoom - CULL_MARGIN_PX) * ky));
    return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
  }

  /**
   * A directory box: a tinted fill behind its contents and a frame in front.
   *
   * Alternating two shades by depth, which is what this did first, says
   * nothing about which directory you are looking at, and at four levels deep
   * the boxes were indistinguishable. The hue comes from the directory's
   * branch, see `branchHues`, and keeping it to the frame and a wash rather
   * than a fill leaves the code itself as the only saturated thing on screen.
   *
   * The name sits in the frame's own strip, so it never overlaps a panel,
   * unless the labels are on, which draw it in screen space instead; see
   * `drawLabels`.
   */
  private pushDir(d: DirNode, zoom: number): void {
    const { tint, edge } = dirColours(this.pal, this.branch.get(d.path) ?? -1, d.depth);
    // Thicker the further out, so the nesting is readable at a glance. A
    // uniform hairline made a four-level tree look flat, and a border in world
    // units would vanish when zoomed out, so this is in device pixels and
    // clamped to at least one.
    const weight = Math.max(DIR_BORDER_MIN_PX, DIR_BORDER_PX - d.depth);
    // Fill behind everything, frame in front, for the same reason panels split
    // theirs: the children are drawn in between.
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

  /**
   * Draw a string at a world position, one glyph per instance.
   *
   * Goes through the same pass as code, which is the point: header text lives
   * in world space and scales with its panel, instead of being a DOM label
   * blended over the canvas at its own independent size. The overlay it
   * replaces looked pasted on precisely because it did not share the panel's
   * transform.
   *
   * Returns the width drawn, so runs can be laid out one after another.
   */
  /**
   * Top of a glyph box for a line of chrome text centred in a bar `barH` tall.
   *
   * The box is 1.4 em, which at the size the chrome is drawn at is 16.3 world
   * units against a 14 unit title bar, and it is drawn downwards from the
   * position given. So a name with a descender in it, `simulation.py` among
   * them, had its tail land below the header's rule where the panel's own
   * content paints over it. Centring what is actually visible, cap height to
   * descender, puts it back inside the bar and reads better besides.
   */
  private chromeTop(top: number, barH: number): number {
    const em = this.inkEm;
    const cap = this.inkBaseline - em * this.atlas.capRatio;
    const tail = this.inkBaseline + em * this.atlas.descenderRatio;
    return top + (barH - (tail - cap)) / 2 - cap;
  }

  /**
   * The em and baseline glyphs are drawn at on this frame, in world units.
   *
   * The nominal ones while the camera moves, since a fixed level is scaled to
   * exactly the nominal em. At rest the exact atlas is built at a whole pixel
   * size and drawn 1:1, so the ink is up to half a pixel larger or smaller
   * than nominal and its baseline sits wherever the cell's rounded baseline
   * puts it. Placing text by the nominal numbers then let a descender on a
   * panel's last line reach most of a pixel past the panel's edge.
   */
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

  /**
   * How far a line of text is lifted inside its row, in world units.
   *
   * A glyph box is 1.4 em tall against a 14 unit line and is drawn downwards
   * from the row's top, so a descender reaches past the row. On the last line
   * of a panel that is past the panel's own bottom edge, where the frame and
   * whatever is behind it cut it off. Lifted by exactly that overhang and no
   * more: centring the line the way a header is centred moves it 2.3 units up
   * in a 14 unit row, which reads as the text sitting in the wrong place and
   * measurably softens it.
   *
   * Every pass that draws inside a row uses this, the line numbers included.
   * They did not at first, which left the numbers a pixel below their code.
   */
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

  /**
   * The panel header: name, the directory it sits in, and its type.
   *
   * One line tall, laid out by what fits. The name always wins; the type badge
   * and then the path appear as the panel gets wider. Truncation is two dots
   * rather than an ellipsis, from when the glyph atlas held ASCII only.
   */
  private pushHeader(f: SceneFile, zoom: number, hovered: boolean): void {
    const n = f.node;
    const px = metrics.titleHeight * zoom;
    // Below this the glyphs are noise and the bar alone reads as a header.
    const fade = Math.min(1, Math.max(0, (px - 5) / 4));

    this.pushRect(
      this.bgRects, n.x, n.y, n.w, metrics.titleHeight,
      hovered ? this.pal.surface.accent : this.pal.surface.panelBgAlt,
      hovered ? 0.3 : 1, 0, 0,
    );
    // Rule along the header's bottom edge, in the foreground pass so the code
    // below cannot paint over it. Same hairline as the border and the column
    // rules, so the header reads as part of the same frame.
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
    // The live count, for the same reason: the header would otherwise keep
    // showing what the file had when it was laid out. A picture has no lines,
    // so it says what it is instead: pixels for an image, pages for a
    // document.
    const media = n.media;
    const lines = f.node.stub
      ? ''
      : media
        ? media.kind === 'document'
          ? `${media.pages > 0 ? compactCount(media.pages) : '?'}p`
          : `${media.w}x${media.h}`
        : compactCount(f.data.lineCount);

    // Right-aligned, in order: the type badge, then the line count. Both are
    // dropped before the name when space runs short, the badge first because
    // the extension is also visible in the name itself.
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

    // The path as it would be typed, directory and name in one run, the
    // directory dimmed. It used to be the name first and the directory after
    // it, which reads backwards: `simulation.py src/pathsim` is not where the
    // file is, it is two facts in the wrong order. The status bar already
    // wrote it this way, so now both do.
    const budget = Math.max(1, right - 2);
    const shownName =
      n.name.length <= budget ? n.name : `..${n.name.slice(-(Math.max(1, budget - 2)))}`;
    // Whatever is left in front of the name, cut from the front so the part
    // nearest the file survives.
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

  /**
   * A stub panel: framed, filled flat, with a rule across it so it does not
   * read as an empty file.
   *
   * Grown to a floor of a pixel and a half on screen. A stub exists to say the
   * file is there, and a stub that vanishes when you zoom out has failed at
   * exactly the moment the overview matters. The floor is deliberately small:
   * any larger and stubs would out-shout the real files around them.
   */
  /**
   * The area a picture occupies, at the picture's own proportion.
   *
   * A placeholder, until the image itself is decoded and uploaded per level of
   * detail; see issue #20. Drawn rather than left blank because a panel with
   * nothing in it reads as a bug, which is exactly what an empty panel was
   * until an hour ago, and because the shape is already information: you can
   * see that a file is a wide plot or a portrait page before anything is
   * loaded.
   */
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
    // Contained, so the proportion is the picture's and the panel keeps its
    // padding whichever way the two disagree.
    const scale = Math.min(availW / mw, availH / mh);
    const w = mw * scale;
    const h = mh * scale;
    const x = left + (availW - w) / 2;
    const y = top + (availH - h) / 2;

    this.pushPicture(mediaKey(n.path, m.version), n.path, m, x, y, w, h, mw, mh, zoom);
  }

  /**
   * An expanded document: every page in a grid, each a picture of its own,
   * keyed by its page (see canvas/mediakey.ts), so the picture pipeline asks for a page only when it
   * is on screen and large enough, at the size it is shown, and lets go of it
   * the way it lets go of any picture.
   *
   * Only the pages in view are visited. A document of four hundred pages at
   * a zoom where a dozen are on screen is a dozen pictures and a dozen sheets
   * of paper, not four hundred of each.
   */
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

  /**
   * One picture into a rect: the texture at the size the rect is on screen,
   * or the sheet it will be drawn on while that is still coming. `key` is
   * what the picture pipeline holds it by, `path` the file it is of.
   */
  private pushPicture(
    key: string, path: string, m: MediaSize,
    x: number, y: number, w: number, h: number, mw: number, mh: number, zoom: number,
  ): void {
    // The picture itself, at the resolution this size on screen needs, or the
    // area it will occupy while that is still being decoded. Asked for by
    // screen pixels, not by world units: the same panel needs eight times the
    // texture in a 4K export that it needs in the window.
    //
    // Below a certain size on screen it is not asked for at all. A panel 30
    // pixels across shows a smudge whatever is in it, and a project of 119
    // screenshots opened at the overview zoom is 119 source decodes, two
    // seconds of them, for 119 smudges. Whatever is already decoded keeps
    // being drawn, so zooming out never costs anything.
    const onScreen = w * zoom * this.dpr;
    // A drawing has no resolution of its own: it is drawn at whatever size
    // it is wanted, like a document page, rather than capped at the size its
    // header claims.
    const sourceW = m.kind === 'image' && !isVector(path) ? mw : Infinity;
    // At rest, and not mid-animation, the picture is made for exactly the
    // pixels it covers: from where its edges land on the pixel grid, the same
    // rounding the panel's own rectangle gets, so the two meet exactly.
    const tf = this.tf;
    const cam = this.camNow;
    const still = this.cameraStill && cam !== null && tf.scale === 1 && tf.bx === 0 && tf.by === 0;
    let pxW = 0;
    let pxH = 0;
    if (still && cam) {
      // The numbers the shader rounds; see `Camera.writePixels`.
      const [sx, sy, , , rx, ry] = this.pixels;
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

    // What goes under it. Much of what a repository holds in pictures is ink
    // with nothing behind it: pathsim's figures average an alpha of 6.6 of
    // 255, and on the canvas background they are invisible, so anything that
    // carries no background of its own gets a sheet of paper instead. A
    // document gets one before it has loaded, so the placeholder already
    // reads as a page; its pages themselves are rendered on white.
    const paper = m.kind === 'document' || held?.translucent === true;
    const back = paper ? this.pal.surface.paper : this.pal.surface.reducedBg;
    this.pushRect(this.bgRects, x, y, w, h, back, 1, 0, 0);
    if (held) {
      // Where the panel is drawn this frame rather than where it is going: a
      // panel sliding to a new place in a relayout carries its picture with
      // it. The rects above are moved by `pushRect`; this one is not a rect.
      const at = tf === IDENTITY ? { x, y, w, h } : applyTo(tf, { x, y, w, h });
      this.imageDraws.push({
        tex: held.tex, x: at.x, y: at.y, w: at.w, h: at.h, fade: tf.alpha,
        prev: held.prev, mix: this.media?.mix(held) ?? 1,
        // 1:1 only when it was made for exactly the pixels this rect covers
        // right now; otherwise it is scaled onto the rect like any level.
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

  /** One draw call per picture; see shaders.ts for why it is not instanced. */
  private drawImages(): void {
    const { gl } = this;
    if (this.imageDraws.length === 0) return;
    gl.useProgram(this.progImage);
    gl.uniformMatrix3fv(this.uImage.uView, false, this.view);
    this.pixelUniforms(this.uImage);
    gl.uniform1i(this.uImage.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    quadAttrib(gl, this.progImage, this.quad);
    gl.uniform2f(this.uImage.uViewport, this.viewW, this.viewH);
    gl.uniform4f(this.uImage.uUv, 0, 0, 1, 1);
    for (const d of this.imageDraws) {
      gl.uniform4f(this.uImage.uRect, d.x, d.y, d.w, d.h);
      // What it is fading from, underneath and scaled to the rect, then the
      // new texture over it at the fade's strength.
      if (d.prev && d.mix < 1) {
        gl.bindTexture(gl.TEXTURE_2D, d.prev);
        gl.uniform1f(this.uImage.uExact, 0);
        gl.uniform1f(this.uImage.uFade, d.fade);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      gl.bindTexture(gl.TEXTURE_2D, d.tex);
      gl.uniform1f(this.uImage.uExact, d.exact ? 1 : 0);
      gl.uniform2f(this.uImage.uTexPx, d.tw, d.th);
      // A picture appearing for the first time fades in over its
      // placeholder the same way, with nothing underneath to fade from.
      gl.uniform1f(this.uImage.uFade, d.fade * d.mix);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  private pushStub(f: SceneFile, zoom: number): void {
    const n = f.node;
    const floor = STUB_MIN_PX / Math.max(zoom, 1e-6);
    const w = Math.max(n.w, floor * 4);
    const h = Math.max(n.h, floor);
    const flash = flashAt(f.since);
    const hot = flash > 0.02;
    // Below a couple of pixels a border would be the whole panel.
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
    // Its name, once there is room to read one. A chip used to be a box with a
    // line through it at every zoom, which says "a file is here" and stops:
    // with three hundred of them that is a striped field and no information.
    // The name is what makes a placeholder worth drawing.
    const px = metrics.titleHeight * zoom;
    const fade = Math.min(1, Math.max(0, (px - 5) / 4));
    if (fade > 0.004 && room >= 3) {
      const name = n.name.length <= room
        ? n.name
        // From the end, so the extension survives: `solver_esdirk43.py` says
        // more as `..dirk43.py` than as `solver_es..`.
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

  /**
   * A hairline down the middle of each gutter between code columns.
   *
   * A panel that wraps its lines into columns reads as one block of text
   * without them: the eye has no way to tell whether the next column continues
   * the file or starts something new, and at the zoom where the wrapping
   * matters the gutter alone is only a couple of pixels wide. The rule stops
   * short of the header so it does not cut through the file name.
   */
  private pushColumnRules(f: SceneFile, zoom: number): void {
    const g = f.node.geom;
    if (g.columns < 2) return;
    // Below this the rules would be denser than the content they separate.
    if (g.pitch * zoom < 24) return;

    const n = f.node;
    const top = n.y + textOriginY;
    // A world unit short of the bottom, so the rule reads as a separator
    // between columns rather than as part of the frame.
    const height = n.h - textOriginY - metrics.panelPadY - 1;
    if (height <= 0) return;
    // One device pixel whatever the zoom: a rule in world units would vanish
    // zoomed out and turn heavy zoomed in.
    const w = HAIRLINE_PX / Math.max(zoom, 1e-6);

    for (let c = 1; c < g.columns; c++) {
      // Centre of the gutter between column c-1 and column c.
      const x = n.x + textOriginX + c * g.pitch - COLUMN_GUTTER / 2 - w / 2;
      this.pushRect(this.bgRects, x, top, w, height, this.pal.surface.border, 1, 0, 0);
    }
  }

  /** Panel background. The border is a separate pass; see `pushPanelBorder`. */
  private pushPanel(f: SceneFile): void {
    const n = f.node;
    // A file written a moment ago gets its whole panel washed towards the
    // recency colour, not only its border.
    //
    // The border alone was the signal, and out at the zoom where a project
    // fits the window it is the *only* one, because the line bands come up
    // with the token geometry at about two pixels a line. A ten pixel panel
    // with a coloured outline reads as a box among a thousand boxes. The wash
    // is what makes "something happened over there" visible from across the
    // canvas, and it fades with the same glow.
    //
    // In the ink colour rather than a colour of its own: red and green say
    // what happened to the lines, and a red flash on every change read as
    // every change being a deletion. A panel whose file is gone is the one
    // that is red, while it fades.
    const s = this.pal.surface;
    const flash = flashAt(f.since);
    const bg = f.leaving
      ? bandColour(s.panelBg, s.deleted, FLASH_WASH)
      : flash > 0.004 ? bandColour(s.panelBg, s.ink, FLASH_WASH * flash) : s.panelBg;
    this.pushRect(this.bgRects, n.x, n.y, n.w, n.h, bg, 1, 0, 0);
  }

  /**
   * The panel's border, drawn after its contents.
   *
   * Separate from the background because everything inside a panel is drawn
   * over that background: the header bar spans the full panel width and the
   * column rules run its full height, so both painted over the border and left
   * panels looking broken along their edges. A border that encloses its
   * contents has to be painted after them.
   */
  private pushPanelBorder(f: SceneFile, found: boolean): void {
    const n = f.node;
    // Two signals, deliberately different in strength.
    //
    // `heat` is recency: someone wrote this file a moment ago. It warms the
    // border fully and thickens it, and it fades.
    //
    // `state` is standing: this file differs from the baseline. It only tints
    // the border, at hairline width, because it does not fade and should not
    // shout. This was left out at first on the assumption that nearly every
    // file differs from the baseline, which measurement contradicted: on a
    // 1063 file project one commit touches 0.4% of files, five touch 1.5% and
    // twenty touch 8.5%. Uncommitted work is a handful of files, which is
    // exactly the thing worth seeing from the outermost zoom.
    // One signal now, not two: a panel is warm for a while after it was
    // written and cools off. The standing "differs from a baseline" tint went
    // with the baseline itself, since changes are shown per save.
    //
    // A search match takes the accent and the extra weight for as long as the
    // query stands. It reads as one of the same family of signals rather than
    // a mode of its own, and it outranks recency while it is on: someone who
    // typed a name is looking for that file, not for the last thing written.
    const flash = flashAt(f.since);
    const hot = flash > 0.02;
    const s = this.pal.surface;
    const border = f.leaving ? s.deleted : found ? s.accent : hot ? s.ink : s.border;
    const borderPx = f.leaving || found
      ? HAIRLINE_PX + 2
      : hot ? HAIRLINE_PX + 2 * flash : HAIRLINE_PX;
    // Transparent fill, so this draws only the outline over what is there.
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

  /**
   * The finest mip level a panel can show at this zoom, `BASE_LEVEL` at most.
   *
   * The level at which the texture has no more texels than the panel has
   * pixels, on whichever axis gives out first. Vertically a texel row stands
   * for one or more screen rows, horizontally 128 texels span a column.
   */
  /**
   * A panel has started to show: every directory it is in that has not shown
   * yet arrives now, fading in alongside it, or at once when the panel is not
   * arriving but simply there.
   */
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

  /**
   * Whether a panel is not yet what it will look like at this zoom: its
   * overview coarser than its size on screen asks for, or its picture not
   * decoded. Asked of a panel about to arrive; see `ARRIVAL_WAIT_S`. The
   * frame it is asked in also asks for what is missing, since the panel is
   * still drawn, invisibly, while it waits.
   */
  private lacksDetail(f: SceneFile, overviewFade: number, pxPerLine: number, zoom: number): boolean {
    const n = f.node;
    if (n.stub) return false;
    const m = n.media;
    if (m) {
      // An expanded document is many pictures, asked for page by page as
      // they come into view; the panel does not wait for all of them.
      if (showsAllPages(m)) return false;
      // Nor for a picture too small to be fetched at all.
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
    // Not rasterised yet: the panel is drawn without it for the moment.
    if (!f.ready && !f.detail) return;
    const { node: n } = f;
    const g = n.geom;
    // The detail when there is one, even a coarser one than this zoom asks
    // for: it is still finer than the base.
    const need = this.levelNeeded(f, pxPerLine, zoom, f.rows[f.data.lineCount]);
    if (need < BASE_LEVEL && (!f.detail || f.detail.level > need)) {
      if (this.baking || this.restDrawing) this.bakeLacking = true;
      const s = zoom * this.tf.scale;
      if (this.zoomStill) this.wanted.ask(f, need, n.w * n.h * s * s);
    }
    const slot = f.detail ?? f.slot;
    const b = this.overviewBuffer(slot.classIdx, slot.chunkIdx);
    const vTotal = this.textures.vExtent(slot);
    const pitch = columnPitch(g);
    const colW = columnWidth(g);
    const colHeight = g.linesPerColumn * metrics.lineHeight;
    // Screen rows, wrapped lines included, which is what the texture holds
    // and what the columns are filled with.
    //
    // Off the data rather than off the node: the node carries the line count
    // the layout was built from, and a file that has since lost lines has a
    // shorter `rows`, so indexing it with the node's count read past the end.
    // That is `undefined`, every number derived from it became NaN, and the
    // panel drew nothing at all -- for good, not just for the animation. An
    // edit that removed lines made its file disappear from the overview,
    // which is the zoom this whole app is meant to be watched at.
    const totalRows = f.rows[f.data.lineCount];

    for (let c = 0; c < g.columns; c++) {
      const first = c * g.linesPerColumn;
      if (first >= totalRows) break;
      const last = Math.min(totalRows, first + g.linesPerColumn);
      // The texture holds the file as a single column, so each code column
      // samples its own slice of the v range.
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

  /** Mark the tiles under a file as out of date. */
  private invalidateTiles(f: SceneFile): void {
    const n = f.node;
    this.tiles.invalidate(n.x, n.y, n.w, n.h);
    this.damageRest([n.x, n.y, n.x + n.w, n.y + n.h]);
  }

  private damageRest(box: WorldBox = EVERYWHERE): void {
    const r = this.rest;
    if (!r) return;
    const d = r.dirty;
    r.dirty = d === null ? box : [
      Math.min(d[0], box[0]), Math.min(d[1], box[1]), Math.max(d[2], box[2]), Math.max(d[3], box[3]),
    ];
  }

  /**
   * The far view at rest: the view rendered once, exactly as the live frame
   * would draw it, and drawn 1:1 while the camera holds still.
   *
   * The tiles are for moving. Drawn at rest they are soft, because they are
   * resampled twice, once into the tile and once onto the screen, and at
   * thirty thousand files they were 7.3 off the live picture per channel. A
   * frame at rest still happens, for the pointer moving over panels and for a
   * change being shown, and drawing thirty thousand panels for each of those
   * is what this avoids: they are drawn live over the rest image instead.
   */
  private rest: {
    tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number;
    x: number; y: number; zoom: number; dpr: number; dirty: WorldBox | null;
    lacking: boolean; renderedAt: number; retries: number;
  } | null = null;

  /** Whether the rest image still shows this view. */
  private restFits(cam: Camera): boolean {
    const r = this.rest;
    const { gl } = this;
    return r !== null && r.dirty === null && r.x === cam.x && r.y === cam.y && r.zoom === cam.zoom
      && r.w === gl.drawingBufferWidth && r.h === gl.drawingBufferHeight;
  }

  private renderRest(cam: Camera, skip: (f: SceneFile) => boolean): void {
    const { gl } = this;
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    let r = this.rest;
    if (!r || r.w !== w || r.h !== h) {
      if (r) {
        gl.deleteTexture(r.tex);
        gl.deleteFramebuffer(r.fbo);
      }
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      // Linear: drawn 1:1 at rest it samples texel centres and is exact, and
      // drawn shifted or scaled under the tiles while moving it is smooth.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fbo = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      r = {
        tex, fbo, w, h, x: 0, y: 0, zoom: 0, dpr: 1, dirty: EVERYWHERE,
        lacking: false, renderedAt: 0, retries: 0,
      };
      this.rest = r;
    }
    const moved = r.x !== cam.x || r.y !== cam.y || r.zoom !== cam.zoom || r.dpr !== cam.dpr;
    if (moved) r.retries = 0;
    const damage = moved || r.dirty === null ? EVERYWHERE : r.dirty;
    this.bakeLacking = false;
    this.restDrawing = true;
    this.drawView(cam, 0, {
      target: { fbo: r.fbo, w, h }, only: null, skip, dirs: true, clear: true,
      live: false, bake: false, damage,
    });
    this.restDrawing = false;
    r.x = cam.x;
    r.y = cam.y;
    r.zoom = cam.zoom;
    r.dpr = cam.dpr;
    r.dirty = null;
    r.lacking = this.bakeLacking || (damage !== EVERYWHERE && r.lacking);
    r.renderedAt = performance.now();
  }
  /** Set while the rest image is drawn, so missing detail is noted. */
  private restDrawing = false;
  /** When the camera last moved, for how long the view has been at rest. */
  private movedAt = 0;

  /**
   * Whether this frame is drawn from tiles.
   *
   * By how many panels are in view, estimated from the area of the layout
   * the view covers rather than counted, since counting a hundred thousand
   * panels is the cost this exists to avoid. Never while anything is
   * sliding: a relayout moves panels between tiles every frame.
   */
  private farView(cam: Camera): boolean {
    const inView = this.estimateInView(cam);
    const sliding = this.animated.size > 0 || this.dirAnims.size > 0 || this.leaving.size > 0;
    this.far = this.tiled && !sliding && inView > (this.far ? FAR_LEAVE : FAR_ENTER);
    return this.far;
  }

  /** Camera for rendering one tile, gutter included. */
  private tileCam = new Camera();

  private renderTile(level: number, tx: number, ty: number, dpr: number): void {
    const t = this.tiles.take(level, tx, ty, this.frameNo);
    const size = tileWorld(level);
    const texel = 2 ** level;
    const cam = this.tileCam;
    cam.dpr = dpr;
    cam.vw = this.tiles.side / dpr;
    cam.vh = this.tiles.side / dpr;
    cam.zoom = 1 / (texel * dpr);
    cam.x = tx * size + size / 2;
    cam.y = ty * size + size / 2;
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.tiles.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
    this.bakeLacking = false;
    this.drawView(cam, 0, {
      target: { fbo: this.tiles.fbo, w: this.tiles.side, h: this.tiles.side },
      only: null,
      skip: (f) => Boolean(f.node.media) || this.active.has(f),
      dirs: true,
      clear: true,
      live: false,
      bake: true,
    });
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    t.dirty = false;
    t.lacking = this.bakeLacking;
    t.renderedAt = performance.now();
  }

  /**
   * A frame from tiles: the tiles in view, rendered or refreshed inside a
   * time budget, then what is live drawn over them.
   *
   * Where a tile of the level in use is not there yet, the levels either
   * side of it stand in, coarser first, so zooming through the far range is
   * never a hole. Only if nothing at all covers the view is it drawn live,
   * which is the frame this replaced, and then only until the tiles exist.
   */
  private renderFar(cam: Camera, dt: number): number {
    const { gl } = this;
    const frame = ++this.frameNo;
    // Drawn live over the tiles or the rest image: what is changing, the
    // panel under the pointer, and the pictures.
    const [lx0, ly0, lx1, ly1] = cam.visibleRect(0);
    // Tile indices covering the view at a level.
    const range = (l: number): [number, number, number, number] => {
      const s = tileWorld(l);
      return [Math.floor(lx0 / s), Math.floor(ly0 / s), Math.floor(lx1 / s), Math.floor(ly1 / s)];
    };
    const live = new Set<SceneFile>(this.active);
    if (this.hoveredPath) {
      const h = this.files.get(this.hoveredPath);
      if (h) live.add(h);
    }
    for (const i of this.mediaGrid.near(lx0, ly0, lx1, ly1, this.nearMedia)) {
      const f = this.byNode[this.mediaIdx[i]];
      if (f) live.add(f);
    }
    const drawLive = () => {
      if (live.size === 0) return;
      this.drawView(cam, dt, {
        target: null, only: live, skip: null, dirs: false, clear: false, live: false, bake: false,
      });
    };

    // At rest in the sense `render` sets: a single frame without movement in
    // the middle of a pan drew the rest image, a full live frame, 65
    // milliseconds at a hundred thousand files.
    if (this.cameraStill) {
      const r = this.rest;
      // Drawn again once the detail it lacked has had time to arrive, as the
      // tiles are; see TILE_RETRY_MS.
      const now = performance.now();
      if (r && r.lacking && r.retries < TILE_RETRIES && !this.streaming()
        && now - r.renderedAt >= TILE_RETRY_MS) {
        r.retries++;
        this.damageRest();
      }
      // Out of date only because something in it changed, not because the
      // view moved: kept a little longer. While a large project loads every
      // frame adds panels to it, and drawing it again for each of them was a
      // full live frame, 55 milliseconds at a hundred thousand files, every
      // frame, for four minutes.
      const stale = r !== null && r.dirty !== null && r.x === cam.x && r.y === cam.y
        && r.zoom === cam.zoom && now - r.renderedAt < REST_MIN_MS;
      const drewRest = !stale && !this.restFits(cam);
      if (drewRest) {
        const tr = performance.now();
        this.renderRest(cam, (f) => live.has(f));
        this.frameRestMs += performance.now() - tr;
      }
      const rr = this.rest!;
      this.tilesPending = stale || rr.dirty !== null || (rr.lacking && rr.retries < TILE_RETRIES);
      // Rendered with y up, so drawn with v flipped.
      this.bindScreenTexture(cam, rr.tex, rr.w, rr.h, [0, 1, 1, 0], [lx0, ly0, lx1 - lx0, ly1 - ly0]);
      gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
      gl.uniform4f(this.uImage.uUv, 0, 0, 1, 1);
      drawLive();
      // Tiles for this view, made while nothing else is happening, so the
      // first pan away from it already has them. Not in a frame that just
      // drew the rest image, which has spent its time.
      if (!drewRest) {
        const work = this.tileWork(this.tileLevel(cam), range, REST_TILE_BUDGET_MS, cam.dpr);
        if (work.pending) this.tilesPending = true;
      }
      return this.estimateInView(cam);
    }
    const level = this.tileLevel(cam);

    const work = this.tileWork(level, range, TILE_BUDGET_MS, cam.dpr);
    const missing = work.missing;
    this.tilesPending = work.pending;

    // Nothing at all covers the view: this frame live, as before tiles.
    if (missing > 0 && !this.rest && this.tiles.size <= work.done) {
      this.tilesPending = true;
      return this.drawView(cam, dt, LIVE);
    }

    // Tiles, coarse to fine, so a finer one covers what a coarser one only
    // stood in for.
    this.useScreenImage(cam, 0);
    const [br, bg, bb] = rgb(this.pal.surface.bg);
    gl.clearColor(br, bg, bb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Rendered with y up, so drawn with v flipped; and only the inside of
    // the gutter.
    const g = TILE_GUTTER / this.tiles.side;
    gl.uniform4f(this.uImage.uUv, g, 1 - g, 1 - g, g);
    gl.activeTexture(gl.TEXTURE0);
    quadAttrib(gl, this.progImage, this.quad);
    // The view as it was at rest, under everything, so a pan starting from
    // rest has no holes while the tiles for it are still being made.
    const rest = this.rest;
    if (missing > 0 && rest && rest.dirty === null) {
      const ww = rest.w / (rest.zoom * rest.dpr);
      const wh = rest.h / (rest.zoom * rest.dpr);
      gl.uniform4f(this.uImage.uUv, 0, 1, 1, 0);
      gl.bindTexture(gl.TEXTURE_2D, rest.tex);
      gl.uniform4f(this.uImage.uRect, rest.x - ww / 2, rest.y - wh / 2, ww, wh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.uniform4f(this.uImage.uUv, g, 1 - g, 1 - g, g);
    }
    const levels = missing > 0 ? [level + 2, level + 1, level - 1, level] : [level];
    for (const l of levels) {
      const s = tileWorld(l);
      const [ax0, ay0, ax1, ay1] = range(l);
      for (let ty = ay0; ty <= ay1; ty++) {
        for (let tx = ax0; tx <= ax1; tx++) {
          const t = this.tiles.get(l, tx, ty);
          if (!t) continue;
          t.seen = frame;
          gl.bindTexture(gl.TEXTURE_2D, t.tex);
          gl.uniform4f(this.uImage.uRect, tx * s, ty * s, s, s);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      }
    }
    gl.uniform4f(this.uImage.uUv, 0, 0, 1, 1);

    drawLive();
    return this.estimateInView(cam);
  }

  /**
   * Render the tiles of a level over the view that are missing or out of
   * date, nearest the middle first, inside a time budget. At least one per
   * call, so a tile slower than the budget still gets made.
   */
  private tileWork(
    level: number,
    range: (l: number) => [number, number, number, number],
    budgetMs: number,
    dpr: number,
  ): { missing: number; done: number; pending: boolean } {
    const [tx0, ty0, tx1, ty1] = range(level);
    const todo: [number, number, number][] = [];
    let missing = 0;
    const cx = (tx0 + tx1) / 2;
    const cy = (ty0 + ty1) / 2;
    const now = performance.now();
    let waiting = false;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = this.tiles.get(level, tx, ty);
        if (!t) missing++;
        // A tile drawn before its panels' detail was in is drawn again once
        // it has had time to arrive, a few times at most: detail arriving
        // does not mark tiles out of date by itself, since that made every
        // layer written a tile rendered, which fed itself for twenty seconds
        // on thirty thousand files.
        if (t?.lacking && t.retries < TILE_RETRIES) {
          waiting = true;
          if (!this.streaming() && now - t.renderedAt >= TILE_RETRY_MS) {
            t.retries++;
            t.dirty = true;
          }
        }
        if (!t || t.dirty) todo.push([tx, ty, (t ? 1e6 : 0) + Math.hypot(tx - cx, ty - cy)]);
      }
    }
    todo.sort((a, b) => a[2] - b[2]);
    const t0 = performance.now();
    let done = 0;
    for (const [tx, ty] of todo) {
      if (performance.now() - t0 > budgetMs && done > 0) break;
      const had = this.tiles.get(level, tx, ty);
      this.renderTile(level, tx, ty, dpr);
      if (!had) missing--;
      done++;
    }
    this.frameTiles += done;
    if (done > 0) this.frameTileMs += performance.now() - t0;
    return { missing, done, pending: done < todo.length || waiting };
  }

  /**
   * The tile level for a zoom: the one whose texels are nearest the screen's
   * pixels. To the nearest rather than down, which would never magnify a
   * tile but needs up to four times the tiles: tiles are what the view is
   * drawn from while it moves, soft by construction, since they are
   * resampled twice, and measured against the live frame the nearest level
   * came out 7.3 off and the level below 8.5, the extra minification adding
   * softness of its own. At rest the rest image is drawn instead.
   */
  private tileLevel(cam: Camera): number {
    return Math.round(Math.log2(1 / (cam.zoom * cam.dpr)));
  }

  /** Panels in view, estimated from the share of the layout it covers. */
  private estimateInView(cam: Camera): number {
    const [vx0, vy0, vx1, vy1] = cam.visibleRect(0);
    const [bx0, by0, bx1, by1] = this.layout.bounds;
    const ix = Math.max(0, Math.min(bx1, vx1) - Math.max(bx0, vx0));
    const iy = Math.max(0, Math.min(by1, vy1) - Math.max(by0, vy0));
    return Math.round(
      (this.layout.files.length * ix * iy) / Math.max(1, (bx1 - bx0) * (by1 - by0)),
    );
  }

  /** Detail held and allowed, in bytes, and how many panels hold it. */
  detailStats(): { bytes: number; budget: number; files: number } {
    return { bytes: this.detailBytes, budget: this.detailBudget(), files: this.detailed.size };
  }

  /** Give a file's detail layer back. */
  private dropDetail(f: SceneFile): void {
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
      this.evictQueue = [...this.detailed].filter((f) => f.drawnAt !== frame);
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
  private evictFrame = -1;
  /** Panels holding detail, most recently drawn first, so `pop` takes the
   *  one drawn longest ago. */
  private evictQueue: SceneFile[] = [];

  /**
   * Write the detail this frame asked for, largest panels first, inside the
   * time budget and the byte budget.
   */
  private stream(frame: number): void {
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

  private drawOverview(): void {
    const { gl } = this;
    let any = false;
    for (const b of this.overviewByChunk.values()) if (b.count > 0) any = true;
    if (!any) return;

    gl.useProgram(this.progOverview);
    gl.uniformMatrix3fv(this.uOverview.uView, false, this.view);
    gl.uniform1i(this.uOverview.uTex, 0);
    gl.uniform1f(this.uOverview.uSharp, this.sharpen ? 1 : 0);
    gl.uniform1f(this.uOverview.uLangTint, this.langTint);
    gl.uniform3fv(this.uOverview['uFamily[0]'], this.familyFlat);
    gl.activeTexture(gl.TEXTURE0);

    for (const [key, b] of this.overviewByChunk) {
      if (b.count === 0) continue;
      const [ci, chi] = key.split(':').map(Number);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textures.texture(ci, chi));
      gl.uniform1f(this.uOverview.uTexRows, this.textures.texRowsOf(ci));
      b.upload();
      quadAttrib(gl, this.progOverview, this.quad);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
      instanceAttribs(gl, this.progOverview, OVERVIEW_STRIDE, [
        ['aRect', 4, 0], ['aUv', 4, 4], ['aMeta', 3, 8],
      ]);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
    }
  }

  /** Reused by `visibleRuns`, which yields it rather than a fresh tuple: the
   *  consumers destructure it immediately and none of them keeps it. */
  private bandKeys = new Int32Array(0);
  private markKeys = new Int32Array(0);
  private runs: number[] = [];
  private cracks: number[] = [];
  private runTuple: [number, number, number, number] = [0, 0, 0, 0];

  /**
   * Which screen rows of which code columns of this file are on screen.
   *
   * Rows rather than source lines, because a wrapped line occupies several
   * rows and the passes lay out by row. `colX` is where the column's text
   * begins, past the line-number margin, so no pass can forget the margin.
   */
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

  /**
   * Source line, wrapped row within it, and world y for a screen row.
   *
   * Written into fields rather than returned as an object. This is called once
   * per visible row per drawing pass, so at the readable zoom it runs
   * thousands of times a frame, and an object per call is an object per row
   * per pass for the garbage collector to take back.
   */
  private riLine = 0;
  private riWrap = 0;
  private riY = 0;

  private rowInfo(f: SceneFile, row: number, column: number): void {
    const line = lineAtRow(f.rows, row);
    this.riLine = line;
    this.riWrap = row - f.rows[line];
    this.riY = this.rowY(f, row, column);
  }

  private rowY(f: SceneFile, row: number, column: number): number {
    return f.node.y + textOriginY + (row - column * f.node.geom.linesPerColumn) * metrics.lineHeight;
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
    // Hoisted out of the inner loop, which runs once per token on screen and
    // reached thirty thousand a frame: a property load on `this`, on the
    // transform and on the metrics module is not free at that rate, and
    // neither is reading `b.data` after every allocation. Measured: 1.40 ms a
    // frame down to 1.23 at the zoom where the bars are the picture.
    //
    // The span accessors stay as calls. Inlining their bit arithmetic here
    // measured another ten percent and puts the wire format's field layout in
    // two places, where a change to one is silent in the other. Ten percent of
    // one zoom level, on a renderer that only draws when something changed, is
    // not worth that.
    const cw = metrics.charWidth;
    const scale = this.tf.scale;
    const bx = this.tf.bx;
    const by = this.tf.by;
    const alpha = fade * this.tf.alpha;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      // Upper bound on the quads this run can produce: every span of every
      // line it touches, plus one per row for a span split across a wrap.
      // Spans do not overlap, so at most one can cross any one boundary.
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
        // The character range of the source line that lands on this row.
        const from = this.riWrap * cols;
        const to = from + cols;
        const s0 = d0.spanStart[line];
        const s1 = d0.spanStart[line + 1];
        for (let s = s0; s < s1; s++) {
          const p = d0.spans[s];
          const col = spanCol(p);
          const end = col + spanLen(p);
          // Clip the span to this row's slice rather than to the column: a
          // span that starts before the slice continues into it.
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


  private drawSpans(): void {
    if (this.spans.count === 0) return;
    const { gl } = this;
    gl.useProgram(this.progSpan);
    gl.uniformMatrix3fv(this.uSpan.uView, false, this.view);
    gl.uniform3fv(this.uSpan['uKind[0]'], this.spanFlat);
    this.spans.upload();
    quadAttrib(gl, this.progSpan, this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.spans.buf);
    instanceAttribs(gl, this.progSpan, SPAN_STRIDE, [['aRect', 4, 0], ['aKindFade', 2, 4]]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.spans.count);
  }

  /**
   * Line numbers down the left of each code column.
   *
   * Only once text is readable, and only where the column is wide enough that
   * the gutter is not eating the code: a number costs four to six characters
   * of a column that may only have thirty, so below a threshold the code is
   * worth more than knowing which line it is.
   *
   * Right-aligned in the gutter, in the faint ink, so they read as a margin
   * rather than as content. They sit in the column's own gutter space, which
   * is why they do not shift the text: the gutter exists between columns
   * anyway and the first column's is the panel padding.
   */
  private pushLineNumbers(
    f: SceneFile, fade: number, vx0: number, vy0: number, vx1: number, vy1: number,
  ): void {
    const g = f.node.geom;
    // The layout decides whether there is a margin at all; see numberColsFor.
    if (g.numberCols === 0) return;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      for (let row = firstRow; row <= lastRow; row++) {
        this.rowInfo(f, row, c);
        const line = this.riLine;
        const wrap = this.riWrap;
        const y = this.riY + this.lineLift();
        // Continuation rows carry no number: the number belongs to the source
        // line, and repeating it would claim there are more lines than there
        // are.
        if (wrap !== 0) continue;
        const label = String(line + 1);
        // Right-aligned against the text, inside the reserved margin.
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
    // Hoisted for the same reason as in `pushSpans`: this runs once per
    // character on screen, which is tens of thousands a frame at the readable
    // zoom, and everything constant across it is read once.
    const cw = metrics.charWidth;
    const scale = this.tf.scale;
    const bx = this.tf.bx;
    const by = this.tf.by;
    const em = (metrics.charWidth / this.atlas.advanceRatio) * scale;
    const alpha = fade * this.tf.alpha;
    // A glyph box is 1.4 em tall against a 14 unit line and is drawn downwards
    // from the row's top, so a descender reaches a little past the row. On the
    // last line of a panel that is past the panel's bottom edge, where the
    // frame and whatever is behind it cut it off.
    //
    // Lifted by exactly that overhang and no more. Centring the line the way
    // the header is centred moves it 2.3 units up in a 14 unit row, which
    // reads as the text sitting in the wrong place and measurably softens it:
    // glyph-check lost every character and text-check went from 24.6 to 42.7
    // percent half-tone.
    const lift = this.lineLift() * scale;

    for (const [c, colX, firstRow, lastRow] of this.visibleRuns(f, vx0, vy0, vx1, vy1)) {
      // One quad per character at most, over the rows this run covers.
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

        // Over the columns, with a cursor into the spans, rather than over the
        // spans.
        //
        // Iterating the spans drew only what they covered, and about a tenth
        // of the characters in real code are in no span: the coverage report
        // puts Rust at 88 percent and JSON at 74, and the rest simply went
        // missing. On screen that read as stray spaces inside words, and where
        // a word straddled the boundary, as neighbouring letters in two
        // slightly different greys, since one half took its span's colour and
        // the other fell through to nothing.
        //
        // Walking the columns draws every character exactly once, and the
        // first span that covers a column decides its colour; anything
        // uncovered is plain text, which is what it is. Measured over 300,427
        // spans of a real project, none of them overlap, so first-wins is a
        // rule for the arithmetic rather than a policy about precedence.
        let cursor = s0;
        for (let k = from; k < to; k++) {
          const idx = this.atlas.index(text.charCodeAt(k));
          if (idx < 0) continue;
          // Advance past spans that end before this column. They are sorted by
          // column, so this walks each span at most once per row.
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
    // While the camera is moving, one of the fixed levels: rasterising a new
    // atlas per zoom step would be a canvas of glyphs every frame. Once it
    // is still, the exact size, which is what makes the text sharp.
    if (this.cameraStill && this.exactGlyphAtlas && !this.inkExact) {
      this.atlas.stepExact(em * dpr);
      this.glyphsPending = true;
    }
    const exact = this.inkExact;
    const level = this.atlas.pick(em * dpr, exact);

    // The cell in device pixels, and the world-space em that stands for it:
    // a glyph asking for that em is drawn as the cell, texel on pixel, and one
    // asking for less, in a panel still animating in, is scaled down with it.
    //
    // For an exact atlas that em is the one every panel at rest asks for, not
    // the size the atlas was built at. The two differ by the rounding to a
    // whole pixel, and scaling by that difference is what made a third of all
    // zoom levels soft: an atlas built at 12 for an em of 11.63 came out 16
    // pixels tall from a cell of 17, so every row of every glyph was
    // resampled. Rounded, the glyph is up to half a pixel larger or smaller
    // than the em, which nobody can see; resampled, it is soft, which anybody
    // can. Measured over twenty zoom levels from 8 to 29 pixels per line, as
    // the share of edge pixels in mid-ramp, mean and worst:
    //
    //                                  dpr 1         dpr 2
    //   scaled by the rounding       16.6  30.7    12.4  15.6
    //   atlas at the fractional em   15.2  21.8    12.0  16.0
    //   rounded, drawn 1:1           13.9  17.3    11.8  13.6
    const scalePx = (pxPerLine / metrics.lineHeight) * dpr;
    const oneToOne = exact && GlyphAtlas.oneToOne(em * dpr);
    const emWorld = oneToOne
      ? metrics.charWidth / this.atlas.advanceRatio
      : level.size / Math.max(1e-6, scalePx);
    this.drawGlyphRun(level, this.kindFlat, emWorld, oneToOne, this.glyphs);
  }

  private drawGlyphRun(
    level: AtlasLevel,
    ink: Float32Array,
    emWorld: number,
    oneToOne: boolean,
    b: InstanceBuffer,
  ): void {
    const { gl } = this;
    gl.useProgram(this.progGlyph);
    this.pixelUniforms(this.uGlyph);
    gl.uniform3fv(this.uGlyph['uKind[0]'], ink);
    gl.uniform1i(this.uGlyph.uAtlas, 0);
    gl.uniform2f(this.uGlyph.uCell, level.cellW / level.texW, level.cellH / level.texH);
    gl.uniform2f(this.uGlyph.uBoxPx, level.cellW, level.cellH);
    gl.uniform1f(this.uGlyph.uEmWorld, emWorld);
    gl.uniform1f(this.uGlyph.uGridCols, GlyphAtlas.gridCols);
    gl.uniform1f(this.uGlyph.uGridRows, level.rows);
    // Only a glyph drawn 1:1 lands where a phase can be chosen for it; a
    // scaled one is resampled anyway and takes the first grid.
    gl.uniform1f(this.uGlyph.uPhases, oneToOne ? level.phases : 1);
    gl.uniform2f(this.uGlyph.uViewport, this.viewW, this.viewH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, level.tex);
    b.upload();
    quadAttrib(gl, this.progGlyph, this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
    instanceAttribs(gl, this.progGlyph, GLYPH_STRIDE, [
      ['aPosGlyph', 4, 0], ['aSizeFade', 2, 4],
    ]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
  }

  /**
   * The directory names and the breadcrumb, over whatever the frame drew.
   *
   * In screen space and on every frame, live or far: their size does not
   * follow the zoom, so baked into a tile or the rest image they would scale
   * with it. A few dozen plates and a few hundred glyphs, next to a frame of
   * thousands of panels.
   */
  private drawLabels(cam: Camera): void {
    const { gl } = this;
    const zoom = cam.zoom;
    const hw = cam.vw / 2;
    const hh = cam.vh / 2;
    const [vx0, vy0, vx1, vy1] = cam.visibleRect(0);
    const dirs = this.layout.dirs;
    const list = this.screenDirs;
    list.length = 0;
    for (const i of this.dirGrid.near(vx0, vy0, vx1, vy1, this.nearDirs)) {
      const d = dirs[i];
      if (d.w * zoom < MIN_LABELLED.w || d.h * zoom < MIN_LABELLED.h) continue;
      if (!this.shownDirs.has(d.path)) continue;
      const anim = this.dirAnims.get(d.path);
      const r = anim ? applyTo(transformFor(d, anim), d) : d;
      list.push({
        path: d.path, name: d.name, depth: d.depth,
        x: (r.x - cam.x) * zoom + hw, y: (r.y - cam.y) * zoom + hh,
        w: r.w * zoom, h: r.h * zoom,
      });
    }
    // Outer before inner, and among equals the larger first: that is the
    // order labels win collisions in.
    list.sort((a, b) => a.depth - b.depth || b.w * b.h - a.w * a.h);
    const p = placeLabels(list, {
      vw: cam.vw, vh: cam.vh, advance: this.atlas.advanceRatio,
      dpr: cam.dpr,
    });
    this.placement = p;

    this.labelRects.reset();
    for (const b of this.labelGlyphs.values()) b.reset();
    this.tf = IDENTITY;
    const dpr = cam.dpr;
    if (p.crumb) {
      const c = p.crumb;
      // A tab like the labels, in the frame colour of the trunk.
      this.pushRect(this.labelRects, c.plate.x, c.plate.y, c.plate.w, c.plate.h, this.pal.surface.borderStrong, 1, 0, 0);
      for (const sep of c.seps) this.pushLabelText(sep.text, sep.x, c.plate, c.size, dpr, LabelInk.Faint, 1);
      for (const k of c.crumbs) this.pushLabelText(k.text, k.box.x, c.plate, c.size, dpr, LabelInk.Text, 1);
    }
    for (const l of p.labels) {
      const i = this.dirIndex.get(l.path);
      if (i === undefined) continue;
      const { edge } = dirColours(this.pal, this.branch.get(dirs[i].path) ?? -1, dirs[i].depth);
      const alpha = l.alpha * (this.matched && !this.matchedDirs.has(l.path) ? SEARCH_DIM : 1);
      // The frame's own colour, so the tab and the frame are one shape.
      this.pushRect(this.labelRects, l.plate.x, l.plate.y, l.plate.w, l.plate.h, edge, alpha, 0, 0);
      this.pushLabelText(l.text, l.plate.x + PLATE_PAD * l.size, l.plate, l.size, dpr, LabelInk.Text, alpha);
    }

    const lc = this.labelCam;
    lc.vw = cam.vw;
    lc.vh = cam.vh;
    lc.dpr = dpr;
    lc.zoom = 1;
    lc.x = hw;
    lc.y = hh;
    this.setView(lc);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.viewW = gl.drawingBufferWidth;
    this.viewH = gl.drawingBufferHeight;
    gl.viewport(0, 0, this.viewW, this.viewH);
    this.drawRects(this.labelRects);
    this.writeLabelInk();
    for (const [size, b] of this.labelGlyphs) if (b.count > 0) this.drawLabelGlyphs(size, b, dpr);
  }

  /** A line of label text in a plate, centred on what is visible of it, cap
   *  height to descender, the way the panel headers are. */
  private pushLabelText(
    str: string, x: number, plate: { y: number; h: number }, size: number, dpr: number,
    ink: number, alpha: number,
  ): void {
    const px = size * dpr;
    const one = GlyphAtlas.oneToOne(px);
    const em = one ? GlyphAtlas.exactSize(px) / dpr : size;
    const baseline = one ? GlyphAtlas.baselineAt(GlyphAtlas.exactSize(px)) / dpr : size * BASELINE_RATIO;
    const cap = baseline - em * this.atlas.capRatio;
    const tail = baseline + em * this.atlas.descenderRatio;
    const top = plate.y + (plate.h - (tail - cap)) / 2 - cap;
    let b = this.labelGlyphs.get(size);
    if (!b) {
      b = new InstanceBuffer(this.gl, GLYPH_STRIDE, 512);
      this.labelGlyphs.set(size, b);
    }
    const advance = this.atlas.advanceRatio * size;
    for (let i = 0; i < str.length; i++) {
      const idx = this.atlas.index(str.charCodeAt(i));
      if (idx < 0) continue;
      const o = b.alloc();
      const d = b.data;
      d[o] = x + i * advance;
      d[o + 1] = top;
      d[o + 2] = idx;
      d[o + 3] = ink;
      d[o + 4] = size;
      d[o + 5] = alpha;
    }
  }

  /** One size of label text, from an atlas of its own drawn 1:1. */
  private drawLabelGlyphs(size: number, b: InstanceBuffer, dpr: number): void {
    const px = size * dpr;
    const level = this.atlas.label(px);
    const one = GlyphAtlas.oneToOne(px);
    this.drawGlyphRun(level, this.labelInk, one ? size : level.size / dpr, one, b);
  }

  /**
   * The label inks: text on a tab, and the same halfway into the tab for the
   * breadcrumb's separators.
   *
   * Whichever of the theme's ink and its ground stands further from the
   * frame colour in luminance. A frame's hue is rotated at the border's own
   * luminance, see `mixToward`, so one choice holds for every branch.
   */
  private writeLabelInk(): void {
    const s = this.pal.surface;
    const set = (slot: number, c: number) => {
      const [r, g, b] = rgb(c);
      this.labelInk[slot * 3] = r;
      this.labelInk[slot * 3 + 1] = g;
      this.labelInk[slot * 3 + 2] = b;
    };
    const lum = (c: number) => {
      const [r, g, b] = rgb(c);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const tab = lum(s.borderStrong);
    const text = Math.abs(lum(s.ink) - tab) >= Math.abs(lum(s.bg) - tab) ? s.ink : s.bg;
    set(LabelInk.Text, text);
    set(LabelInk.Faint, lerp(text, s.borderStrong, 0.45));
  }

  /** What a click at a screen position lands on: a directory's label or a
   *  crumb, as the directory's path. */
  labelAt(sx: number, sy: number): string | null {
    return labelAt(this.placement, sx, sy);
  }

  /**
   * Changed lines, as a band across the line plus a marker in the margin, and
   * removals as a crack between two lines.
   *
   * The band is what says *which* lines: a marker in the margin tells you a
   * line changed and a band tells you which of the lines in front of you it
   * was, without having to look away from the code to the edge of the panel.
   * It sits behind the text at low alpha so the code stays the readable thing.
   *
   * A removal is the one case a band gets wrong. There is no line left to
   * mark, so the mark goes on the line next to the gap, and banding that line
   * says it changed when it did not: it is the same line it always was, it
   * only moved. So a gap is drawn as a crack across the boundary the removed
   * lines used to occupy, which is where they were and is not a line.
   *
   * During a change the alpha is driven by the animation instead, and the rows
   * come from the diff rather than from git: see `pushChangeBands`.
   */
  private pushGutter(f: SceneFile, zoom: number, vy0: number, vy1: number, over: boolean): void {
    if (f.state === LineState.Unchanged) return;
    const w = Math.max(2, metrics.charWidth * 0.4);
    const [vx0, vx1] = [-Infinity, Infinity];
    const colW = columnWidth(f.node.geom);
    // The marks fade out with the panel's glow rather than standing forever:
    // a change is worth seeing for a while after the save and not beyond it.
    const fade = f.shownMark;
    if (fade <= 0.02) return;

    // A crack sits between two lines, so unlike a band it has no height of its
    // own to take from the layout. A fraction of the line height keeps it in
    // proportion when the text is large, and the floor in screen pixels keeps
    // it visible when the text is small, which is where the gutter marks come
    // up at all.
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
          // On the row that carries the edge in question: the first row of the
          // line for a gap above it, the last for a gap below it. A wrapped
          // line has several rows and the gap is at one boundary, not at each.
          const below = st === LineState.GapBelow;
          const rows = f.rows[this.riLine + 1] - f.rows[this.riLine];
          if (below ? this.riWrap === rows - 1 : this.riWrap === 0) {
            cracks.push(below ? this.riY + lh : this.riY, this.changeColour(st));
          }
        } else if (st !== LineState.Unchanged) {
          // The band covers every row a wrapped line occupies: the change is
          // the whole line, however many rows it takes to show it.
          band = this.changeColour(st);
          // One marker per source line, on its first row: a wrapped line is
          // one change, not three.
          if (this.riWrap === 0) mark = band;
        }
        bands[row - firstRow] = band;
        marks[row - firstRow] = mark;
      }
      const runs = rowRuns(bands, n, this.runs);
      for (let r = 0; r < runs.length; r += 3) {
        const from = firstRow + runs[r];
        this.pushBand(colX, this.rowY(f, from, c), colW, (runs[r + 1] - runs[r]) * lh, runs[r + 2], BAND_MIX * fade, over);
      }
      rowRuns(marks, n, runs);
      for (let r = 0; r < runs.length; r += 3) {
        const from = firstRow + runs[r];
        this.pushRun(this.fgRects, colX - w - 1, this.rowY(f, from, c), w, (runs[r + 1] - runs[r]) * lh, runs[r + 2], 0.85 * fade);
      }
      for (let k = 0; k < cracks.length; k += 2) {
        // Through the margin as well, so it reads as a cut across the column
        // rather than as an underline belonging to the code.
        this.pushRect(
          this.fgRects, colX - w - 1, cracks[k] - thick / 2, colW + w + 1, thick,
          cracks[k + 1], 0.9 * fade, 0, 0,
        );
      }
    }
  }

  private growKeys(n: number): void {
    if (this.bandKeys.length >= n) return;
    this.bandKeys = new Int32Array(n * 2);
    this.markKeys = new Int32Array(n * 2);
  }

  /**
   * The lines a content search found, as a band each.
   *
   * The same shape as a changed line's band, in the accent rather than a
   * change colour, because they are the same kind of statement about a line
   * and reading them as one vocabulary is the point. The line the camera is
   * on is drawn at full strength and the others at a third, so stepping
   * through hits inside one file is visible without leaving the panel.
   */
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
          const y = f.node.y + textOriginY + (row - c * g.linesPerColumn) * metrics.lineHeight;
          this.pushRect(this.bgRects, colX, y, colW, metrics.lineHeight, band, 1, 0, 0);
        }
      }
    }
  }

  /** The colour a line state is drawn in: green for what came, red for what
   *  went. A line that changed is both, one after the other, which is how
   *  `pushChangeBands` plays it, so it has no colour of its own. */
  private changeColour(st: number): number {
    if (st === LineState.Added || st === LineState.Modified) return this.pal.surface.added;
    return this.pal.surface.deleted;
  }

  /**
   * A run of rows of a change band, `mix` strong in `colour`.
   *
   * Behind the code where the code is drawn: a luminance step on the panel's
   * own ground, see `bandColour`, so the text on it keeps its contrast. Over
   * the overview texture where that is what is drawn, as the colour itself at
   * an alpha, because behind the texture it would show only between the
   * texels of ink, and at that zoom there is no text to keep legible.
   */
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
    const pixelRows = Math.max(1, h * this.tf.scale * Math.abs(this.pixels[1]));
    const layers = Math.max(1, rows / pixelRows);
    const t = this.tf.alpha;
    this.pushRect(b, x, y, w, h, fill, (1 - (1 - fillA * t) ** layers) / t, 0, 0);
  }

  /**
   * The bands of a change in progress, over the top of the persistent ones.
   *
   * Two phases, in order: the lines that are going away are shown in the
   * deleted colour and fade out, then the content is swapped and the lines
   * that arrived are shown in the added colour and fade down to their resting
   * alpha. Taking away before putting back is what makes it read as an edit
   * rather than as a flicker.
   *
   * The rows come from a diff of the two versions rather than from git,
   * because git answers a different question: it says how the file differs
   * from a baseline, which after a commit is nothing at all while the file on
   * screen has just been rewritten.
   */
  private pushChangeBands(f: SceneFile, vy0: number, vy1: number, over: boolean): void {
    const ch = f.change;
    if (!ch) return;
    const [vx0, vx1] = [-Infinity, Infinity];
    const colW = columnWidth(f.node.geom);

    // Not its turn yet.
    if (ch.t < 0) return;
    const removing = ch.phase === 'remove';
    const rows = removing ? ch.removedRows : ch.addedRows;
    if (rows.length === 0) return;
    const colour = removing ? this.pal.surface.deleted : this.pal.surface.added;
    const e = Math.min(1, ch.t / (removing ? timing.changeOut : timing.changeIn));
    // Out: full strength back to the panel. In: full strength down to the
    // standing band, so the line stays marked afterwards rather than going
    // blank the moment it arrives.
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
      const runs = rowRuns(keys, n, this.runs);
      for (let r = 0; r < runs.length; r += 3) {
        // Pushed after the standing bands, so a change overrides one.
        this.pushBand(colX, this.rowY(f, firstRow + runs[r], c), colW, (runs[r + 1] - runs[r]) * metrics.lineHeight, colour, mix, over);
      }
    }
  }

}

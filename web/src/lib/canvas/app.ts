// Lifecycle of the canvas: context, camera, scene, input, frame loop.
//
// Owns everything that is not Svelte. The chrome talks to it through a small
// surface (open a repo, switch theme, read stats) and never touches WebGL, and
// this file never touches the DOM outside its own canvas and label host.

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
  /** Fraction of the canvas covered by panels, from the layout pass. */
  fill: number;
  indexing: number;
  /** Active hand-over points, so the status bar can show what is in effect. */
  bands: string;
  /** True while at least one panel is still settling into place.
   *
   *  Reported because the checks screenshot as soon as the scan is done, and
   *  a frame caught mid-animation is a different picture. They wait on this.
   *  It is also the signal an adaptive frame rate would need: a settled canvas
   *  that nobody is panning has nothing to redraw. */
  settling: boolean;
  gapMs: number;
  uploads: number;
  uploadMs: number;
  advanceMs: number;
  pictureMs: number;
  scene: FrameStats | null;
}

/** What the chrome has to supply to open a repository. */
export interface RepoSource {
  entries: FileEntry[];
  projectFiles: readonly SizedFile[];
  /** Payload per path, in the wire format. */
  payload(path: string): ArrayBuffer | undefined;
  text: TextSource;
  /**
   * Search the text of every file, or absent when the source cannot.
   *
   * A capability of the source rather than a method here, because where the
   * text is decides where the search happens: a real folder is searched in
   * Rust, which has the bytes and reads 18 megabytes in 7 milliseconds, while
   * a fixture is searched in the browser, which already holds them.
   */
  find?: (query: string, capPerFile: number) => Promise<FileHits[]>;
  /**
   * Resolves when whatever the source loads in the background has arrived, or
   * absent when there is nothing to wait for.
   *
   * A fixture fetches its text after its structure, so the canvas is up and
   * drawing panels before there is a character to put in them. A check that
   * screenshots the moment the scan is done would be looking at the gap; it
   * awaits this through the debug handle, see scripts/browser.mjs.
   */
  ready?: () => Promise<void>;
  /**
   * Raw bytes of one file, for a picture the renderer is about to decode, or
   * absent when the source has no way to hand them over.
   *
   * Bytes rather than a decoded image: the resolution a picture is decoded at
   * follows the zoom, and only the renderer knows that. See
   * renderer/mediatex.ts.
   */
  imageBytes?: (path: string, level: number) => Promise<ArrayBuffer | null>;
}

/** How long following the layout's proportions takes, per relayout. */
const FOLLOW_FIT_S = 0.3;

/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 24;

/** A frame interval that counts as steady, and the longest the arrival of a
 *  new project is held for; see `CanvasApp.releaseAppear`. */
const APPEAR_STEADY_MS = 34;
const APPEAR_HOLD_MAX_MS = 2000;

/**
 * Hits reported per file, and the shortest query that searches text at all.
 *
 * The cap is per file rather than overall so one enormous file cannot crowd
 * out every other: what the canvas needs is where the hits are, and past a
 * few dozen in one file the panel is marked either way. The floor on the
 * query is there because two characters match half a repository, which is a
 * lot of reading for an answer nobody can use.
 */
const HITS_PER_FILE = 64;
const MIN_CONTENT_QUERY = 3;

/** Lines of context kept around a hit the camera flies to. */
const LINE_CONTEXT = 14;

type CameraKeep = Pick<Camera, 'x' | 'y' | 'zoom' | 'vw' | 'vh' | 'dpr'>;

export interface LaidOutTree {
  root: DirNode;
  hues: Map<string, number>;
}

export interface ContentResult {
  /** Files with at least one hit. */
  files: number;
  /** Hits reported, and hits there are, which differ once the cap bites. */
  shown: number;
  total: number;
  /** True when a newer query overtook this one, so the caller ignores it. */
  stale: boolean;
}

/** What a PNG export asks for. */
export interface ImageRequest {
  /**
   * Largest image wanted, in pixels. The one produced fits inside this box at
   * the aspect of what is being framed, so nothing is padded and nothing is
   * cut: a wide project comes out 3840 by 2021 rather than 3840 by 2160 with
   * a strip of background at the top and bottom.
   */
  width: number;
  height: number;
  /** What to frame: what is on screen, or the whole project. */
  region: 'view' | 'project';
}

/**
 * Largest edge an export will ask the GPU for.
 *
 * Both the driver's viewport limit and the browser's canvas limit sit above
 * this on every machine that can run the app at all, and a bound of our own
 * means a request that is too big comes back smaller rather than blank: a
 * canvas past its limit does not throw, it loses its context.
 */
const MAX_IMAGE_EDGE = 8192;

/** Times a video frame is drawn again waiting for what it shows; see
 *  `captureFrame`. */
const CAPTURE_TRIES = 60;

export class CanvasApp {
  readonly cam = new Camera();
  private gl: WebGL2RenderingContext;
  private scene: Scene | null = null;
  /** Held here rather than on the scene, which is replaced on every open. */
  private languageTint = false;
  private dirLabels = false;
  private layout: Layout | null = null;
  private layouts = new LayoutClient((id, p) => this.place(id, p));
  private placing: { id: number; done: () => void }[] = [];
  private freshScene = false;
  private pal: Palette;

  private pending: string[] = [];
  private decoded = new Map<string, FileData>();
  /** The bytes each of `decoded` was decoded from; see `open`. */
  private decodedFrom = new Map<string, ArrayBuffer>();
  /**
   * Layout node per path, built once per layout.
   *
   * The upload loop used to build this every frame, before looking at its
   * time budget. At a hundred thousand files building it took longer than
   * the budget, so the loop never got to upload anything: the project laid
   * out, and not one panel ever appeared.
   */
  private nodeByPath = new Map<string, FileNode>();
  private uploaded = 0;

  private raf = 0;
  /**
   * Set when the picture would come out different from the one on screen.
   *
   * The renderer draws on demand rather than every frame. A canvas nobody is
   * touching has nothing to redraw, and redrawing it anyway costs a
   * millisecond of CPU and a few thousand quads of GPU work sixty times a
   * second for the length of time the window is open, which is the whole day.
   *
   * Set explicitly by everything that changes the picture rather than inferred
   * from input: a flash fading, a texture arriving, a watcher batch and a theme
   * switch all change it without anyone touching the mouse, and a missed one
   * shows up as a frozen canvas.
   */
  private dirty = true;
  /**
   * Whether a frame is scheduled.
   *
   * The loop stops when there is nothing left to draw rather than running at
   * sixty frames a second deciding not to draw. That matters because this is
   * meant to sit in the background while something else works: a callback per
   * frame plus a composite of a canvas that has not changed measured 4.7
   * percent of a core with the window doing nothing at all.
   *
   * Everything that changes the picture calls `invalidate`, which starts it
   * again. A missed call shows up as a frozen canvas, which is why the input
   * paths and the idle behaviour are both checked in
   * scripts/idle-check.mjs.
   */
  private running = false;
  /** Frames drawn and frames skipped, so the saving can be measured. */
  drawn = 0;
  skipped = 0;
  /**
   * Camera as of the frame on screen.
   *
   * Compared against this rather than against the camera at the top of the
   * current frame: a drag moves the camera between frames, so by the time the
   * frame runs the change has already happened and comparing with the start of
   * it finds nothing. Panning drew no frames at all.
   */
  private shownAt = { x: 0, y: 0, zoom: 0 };
  private lastFrame = performance.now();
  private observer: ResizeObserver;
  private dragging = false;
  /** Set on pointerdown, cleared once the pointer has moved: a drag must not
   *  also count as a click on whatever was under the cursor. */
  private moved = false;
  private hovered: FileNode | null = null;
  /** Path under the pointer, header or body; see `onHover`. */
  private hoverPath: string | null = null;

  /** Called when a panel header is clicked. */
  onOpenFile: ((path: string) => void) | null = null;
  /** Called on right click, with the file under the pointer if there was one. */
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

  /** Called after each frame so the chrome can render the status bar. */
  onStats: ((s: CanvasStats) => void) | null = null;
  onLayout: ((tree: LaidOutTree) => void) | null = null;
  /** The file under the pointer, for the breadcrumb in the status bar. Null
   *  when the pointer is over background. */
  onHover: ((path: string | null) => void) | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    this.gl = createContext(canvas);
    this.pal = readPalette();
    const override = bandsFromQuery(location.search);
    if (override) setBands(override);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    // Starts the frame loop, through `invalidate`. Starting it here as well
    // ran two loops, each drawing every frame, until the first time the
    // canvas came to rest: every frame of opening a project was drawn twice.
    this.resize();
    this.attachInput();
    this.watchContext();

    // Handle for scripts/shot.mjs, which captures one screenshot per level of
    // detail and runs the frame benchmark. Keeping it on the shipping object
    // means the thing measured is the thing that ships.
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
      // The layout as a pure function, for measuring it without going through
      // a scene: scripts/stability-check.mjs asks it the same question twice
      // with one file changed.
      computeLayout,
      layoutStats,
      // Decoded payloads, which is where the per-line widths live. The layout
      // needs them and the entries do not carry them.
      decoded: () => this.decoded,
      // The level-of-detail weights and their hand-over points. Exposed so a
      // measurement can hold the zoom still and switch representation, which
      // is the only way to compare two of them: changing the zoom changes how
      // much of a panel fills the screen and moves the numbers on its own.
      lodWeights,
      setBands,
      lodBands,
      // The recency curves, so a check can read what the renderer draws from
      // rather than restating them.
      flashAt,
      markAt,
      // Whether the open source has finished loading, so a check can wait for
      // the text rather than race it.
      ready: () => this.lastSource?.ready?.() ?? Promise.resolve(),
    };
  }

  private resize(): void {
    // The canvas is the video's size until it is done.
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

  /** Replace the whole scene. The layout runs in a worker and the canvas
   *  keeps drawing the one before until it arrives; texture upload is spread
   *  across frames so opening a large repo does not lock the window. */
  open(source: RepoSource, keepView = false, filling = false): Promise<void> {
    this.invalidate();
    this.lastSource = source;
    this.freshScene ||= !keepView || this.scene === null;

    // Decode first: the layout needs each file's line widths to work out how
    // many screen rows it takes once its long lines wrap, and wrapping is what
    // decides a panel's height. What was decoded from the same bytes before
    // is kept: a folder filling in is laid out again as its files arrive,
    // and decoding all of them each time was most of what that cost.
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

    // The canvas takes the window's proportions, so fitting it leaves no
    // screen unused; see rootAspect. A relayout is cut the way the layout on
    // screen was, so what moves is what changed; see computeLayout.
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
    // Reusing the scene is the difference between a relayout being free and
    // costing what a first load costs; see Scene.relayout. Only possible when
    // the view is being kept, which is also the only time it matters.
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
      // Only the panels whose texture content actually changed come back, and
      // on the common edit that is none of them. A relayout while someone is
      // working must not move the view either, so the camera keeps its world
      // coordinates; issue #8 covers anchoring on a file.
      this.pending = this.scene.relayout(this.layout);
    } else {
      // Every panel settles in as it arrives, staggered outward from the
      // centre. That is the load animation.
      this.scene = new Scene(this.gl, this.layout, source.text, this.pal);
      this.scene.onChange = () => this.invalidate();
      this.scene.tintLanguages = this.languageTint;
      this.scene.labels = this.dirLabels;
      // Pictures, when the source can hand their bytes over. Held by the
      // scene because it knows what is on screen and at what size, and it
      // wakes the loop when one arrives: the loop parks when nothing moves.
      if (source.imageBytes) {
        this.scene.media = new MediaTextures(
          this.gl,
          source.imageBytes,
          () => this.invalidate(),
          undefined,
          // At rest a picture is resampled to its exact pixels on the GPU,
          // and a new texture fades in over the one it replaces.
          new Resampler(this.gl),
          timing.lodFade * 1000,
        );
      }
      // Pictures first, then the text files. A picture's panel costs nothing
      // to create, since there is no texture to write, and until it exists
      // the renderer cannot ask for its thumbnail: on a folder of 118
      // pictures that put every one of them behind four hundred milliseconds
      // of code textures. `pop` takes from the end, so the pictures go last
      // in the list.
      const files = this.layout.files;
      this.pending = [
        ...files.filter((f) => !f.media).map((f) => f.path),
        ...files.filter((f) => f.media).map((f) => f.path),
      ];
      // Straight to the whole project. It used to fly there from wherever the
      // camera was, which on the first open is zoom 1 over the middle: a
      // thirtyfold zoom through every level of detail, on top of the panels
      // arriving, and the arrival is the one thing that should be moving.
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

  /**
   * Apply a batch of new file contents, and say whether the geometry moved.
   *
   * Per file there are three cases, and telling them apart is this method's
   * whole job:
   *
   *   fits          rewrite one texture layer and play the change in place.
   *                 A fraction of a millisecond, every other panel untouched.
   *   outgrew it    the panel cannot hold the new content, so the treemap has
   *                 to divide the canvas again. The change is *deferred* and
   *                 replayed once the new geometry is in, so it still shows.
   *   new file      no panel yet; after the relayout it arrives marked as
   *                 added in full, and glowing.
   *
   * The middle case is why this exists. It used to be decided in the source,
   * which had no way to replay anything, so a relayout swallowed the signal
   * whole: measured on a real project, inserting eight lines into a 2263 line
   * file, and even an edit that added four characters to one wrapped line,
   * both went through the relayout path and showed nothing at all. Which is
   * the opposite of the point: the changes that restructure a project are the
   * ones worth seeing.
   *
   * `relayout` is a callback because only the source can produce the new file
   * index. It is called at most once per batch, however many files moved.
   */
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
    // All of them after the relayout, which is where they will be seen and
    // what the wave is timed from. The scene kept the version on screen
    // through it, so the diffs these produce are the ones an in-place update
    // would have made.
    const delays = this.waveDelays([...inPlace, ...deferred].map(([p]) => p).concat(created));
    for (const [path, data] of [...inPlace, ...deferred]) this.touch(path, data, warm, delays.get(path) ?? 0);
    if (warm) this.scene?.changes.markCreated(created, delays);
    this.invalidate();
    return true;
  }

  /**
   * Re-lay out the current source without moving the view.
   *
   * Used when a watched file no longer fits its panel, or when a file
   * appeared or disappeared: the geometry has to be recomputed, but the
   * recency glow and the camera should survive it.
   */
  relayout(source?: RepoSource): Promise<void> {
    const use = source ?? this.lastSource;
    return use ? this.open(use, true) : Promise.resolve();
  }

  /**
   * Whether the picture is still changing on its own.
   *
   * Live rather than read off the last frame's stats, because the moment that
   * matters is right after `open`, when no frame has run yet and the stats
   * still describe the previous scene. Three sources: panels still arriving,
   * panels still settling into place, and the camera still flying.
   *
   * This is also the signal an adaptive frame rate needs: a settled canvas
   * that nobody is touching has nothing to redraw.
   */
  settling(): boolean {
    return (
      this.pending.length > 0
      || this.layouts.busy
      || (this.scene?.animating ?? false)
      || (this.scene?.changes.changing ?? false)
      // A picture still fading in: an export or a check reading pixels now
      // would catch it half there.
      || (this.scene?.media?.fading() ?? false)
      // Overviews still being rasterised.
      || (this.scene?.residency.rasterBusy() ?? false)
      || this.cam.flying
    );
  }

  /** Files that differ from the baseline, as the scene has them. */
  changedCount(): number {
    return this.scene?.changes.changedCount() ?? 0;
  }

  /** Files inside their change window: flashing, or still marked. Counted
   *  apart from the marked ones because a file can be inside the window with
   *  nothing marked, which is what a deletion at the end of a file leaves. */
  recentCount(): number {
    return this.scene?.changes.recentCount() ?? 0;
  }

  /**
   * Whether a file still fits the panel it has, so the caller can update in
   * place instead of relaying out the whole project.
   */
  fitsInPlace(path: string, data: FileData): boolean {
    return this.scene?.fits(path, data) ?? false;
  }

  /** Fit the whole project. Animated unless asked otherwise. */
  /** Last opened source, so a measurement script can re-lay it out. */
  lastSource: RepoSource | null = null;

  fit(seconds = 0.45): void {
    if (!this.layout) return;
    this.invalidate();
    if (seconds <= 0) this.cam.fit(...this.layout.bounds);
    else this.cam.flyToRect(...this.layout.bounds, seconds);
  }

  /** Fit one file, at a zoom where its text is readable if it will fit. */
  /**
   * Filter by a typed query: matches stay lit, everything else dims.
   *
   * Returns the matches, best first, so the chrome can say how many there are
   * and the camera can be sent to one. The scene is told about the set rather
   * than the query, because matching is a question about paths and belongs in
   * a pure function with tests, not in the renderer.
   */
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

  /**
   * Ask the source to search the text of every file.
   *
   * Separate from `search` and asynchronous because it is a different kind of
   * question: a path match is arithmetic on a list the frontend already has,
   * while a content hit means reading the repository. Measured in Rust on a
   * real project, 18.6 MB over 1062 files, that read and scan is 7 to 8
   * milliseconds, so it runs per keystroke behind a short debounce rather
   * than on a button.
   *
   * The stale-result guard matters more than it looks: a slow query typed one
   * character further arrives after the fast one, and without the check the
   * canvas would end up lit for a query nobody is looking at.
   */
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
    // In the order the panels are laid out in, so stepping through hits walks
    // the project rather than jumping by whatever order the backend produced.
    const order = new Map(this.layout?.files.map((f, i) => [f.path, i]) ?? []);
    files.sort((a, b) => (order.get(a.path) ?? 1e9) - (order.get(b.path) ?? 1e9));
    this.hitFiles = files;
    this.applyLit();
    const { shown, total } = countHits(files);
    return { files: files.length, shown, total, stale: false };
  }

  /** Hits of the current query, flattened in the order they are stepped. */
  get hits(): { path: string; line: number; col: number }[] {
    const out: { path: string; line: number; col: number }[] = [];
    for (const f of this.hitFiles) {
      for (let k = 0; k < f.at.length; k += 2) {
        out.push({ path: f.path, line: f.at[k], col: f.at[k + 1] });
      }
    }
    return out;
  }

  /**
   * Everything the current query found, in the order Enter walks it: the files
   * whose names match, then the lines whose text matches.
   *
   * Names first because a name is the stronger claim. Typing "scene" in a
   * project with a scene.ts means that file, and flying to the sixth mention
   * of the word in a comment somewhere else is not the answer, however
   * correct it is. The text hits are right behind it, so the same keystroke
   * keeps going.
   */
  get steps(): { path: string; line: number | null }[] {
    const out: { path: string; line: number | null }[] = [];
    for (const m of this.matches) out.push({ path: m.path, line: null });
    for (const h of this.hits) out.push({ path: h.path, line: h.line });
    return out;
  }

  /**
   * Fly to the nth thing the query found, wrapping around.
   *
   * Wrapping rather than stopping at the end, because with a common word there
   * are hundreds of hits and stepping through them in a loop is how you read
   * them.
   */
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

  /**
   * Put one line of one file in the middle of the window, at a zoom where it
   * can be read.
   *
   * Flying to the panel and leaving the reader to find the line is what this
   * did first, and in a file of two thousand lines that is not an answer. The
   * zoom is the one where glyphs are fully up, so what arrives is text.
   */
  focusLine(path: string, line: number): void {
    const rect = this.scene?.lineRect(path, line);
    if (!rect) {
      this.focusFile(path);
      return;
    }
    const [x, y, w] = rect;
    // A window of lines around it, so the hit has context rather than filling
    // the screen on its own.
    const half = metrics.lineHeight * LINE_CONTEXT;
    this.invalidate();
    this.cam.flyToRect(x, y - half, x + w, y + metrics.lineHeight + half, 0.5);
  }

  /** Matches of the current query, best first. */
  private matches: Ranked[] = [];
  /** Files with content hits, in layout order. */
  private hitFiles: FileHits[] = [];
  /** The hit the camera was last sent to. */
  private current: { path: string; line: number } | null = null;
  /** Guards against a slow query landing after a newer one. */
  private findToken = 0;

  /** Hand the scene what is lit: path matches, files with hits, and where the
   *  camera is. */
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
    // A little margin so the panel does not touch the window edge.
    const pad = metrics.lineHeight * 2;
    this.cam.flyToRect(
      node.x - pad, node.y - pad, node.x + node.w + pad, node.y + node.h + pad, seconds,
    );
  }

  /** Fly to a directory, the whole of it in view. */
  focusDir(path: string, seconds = 0.5): void {
    const d = this.layout?.dirs.find((x) => x.path === path);
    if (!d) return;
    this.invalidate();
    this.cam.flyToRect(d.x, d.y, d.x + d.w, d.y + d.h, seconds);
  }

  /** The panel under a screen position, header or body. */
  fileAt(sx: number, sy: number): FileNode | null {
    if (!this.layout) return null;
    const [wx, wy] = this.cam.screenToWorld(sx, sy);
    for (const f of this.layout.files) {
      if (wx >= f.x && wx <= f.x + f.w && wy >= f.y && wy <= f.y + f.h) return f;
    }
    return null;
  }

  /**
   * Survive a lost WebGL context.
   *
   * A driver can take the context away at any time: a GPU reset, a laptop
   * switching cards, a Windows TDR under a large window. Everything on the
   * GPU is gone with it, which on a canvas that draws a whole repository from
   * textures means panels that are simply empty, with nothing saying why. The
   * browser only attempts to restore a context if the loss event is cancelled,
   * which is what the first listener is for; the second rebuilds the scene
   * from the source it was opened from, since every texture, buffer and
   * program has to be made again.
   */
  private watchContext(): void {
    this.canvas.addEventListener('webglcontextlost', (e) => {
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
      // `resize` starts the loop again; see the constructor.
      this.resize();
      if (this.lastSource) this.open(this.lastSource, true);
    });
  }

  /** True while the GPU has taken the context away. */
  contextLost = false;
  /** Told when that changes, so the status bar can say so rather than leaving
   *  an empty canvas to be read as a bug in the layout. */
  onContext: ((lost: boolean) => void) | null = null;

  /**
   * What this machine is drawing with, for a report from a screen I do not
   * have. Everything here has been the cause of a rendering difference at
   * some point: the ANGLE backend, the device pixel ratio, the size of the
   * drawing buffer, and the limits a layered texture has to fit inside.
   *
   * Reached from the console as `__sanity.app.diagnostics()`. It had a button
   * in the View menu for a while, which is one more thing in a menu than a
   * once-in-a-while question is worth.
   */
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

  /**
   * Put files that have arrived on the canvas, into the places the layout
   * kept for them: the second stage of opening a folder, where the layout
   * was made from estimates. Each panel settles in once its contents are
   * written, not before; written the way a relayout writes them, not the way
   * a save does, so they do not flash.
   */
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

  /** Whether the view was moved by hand since the project was opened: a
   *  folder filling in keeps the whole of it fitted until it was. */
  private handled = false;

  /** Fit the whole project again, unless the view has been moved by hand
   *  since it opened: while a folder fills in, the layout's proportions
   *  follow the files as they are read. */
  followFit(): void {
    if (!this.handled) this.fit(FOLLOW_FIT_S);
  }

  /** Redraw, starting the loop again if it had stopped. */
  invalidate(): void {
    this.dirty = true;
    // A video draws its own frames, at the times they stand for. The loop
    // would draw between them on the wall clock, which moves everything on
    // by however long the frame before took to make.
    if (this.capturing) return;
    if (!this.running) {
      this.running = true;
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  /**
   * Colour the outermost zoom by language family, or stop doing that.
   *
   * A method rather than a public field on the scene: the scene is rebuilt
   * whenever a project opens, so the switch has to be held here and applied
   * to whatever scene is current.
   */
  setLanguageTint(on: boolean): void {
    this.languageTint = on;
    if (this.scene) this.scene.tintLanguages = on;
    this.invalidate();
  }

  /** Name the directories in screen space, or in their frames; see
   *  `Scene.labels`. Held here for the same reason as the tint. */
  setDirLabels(on: boolean): void {
    this.dirLabels = on;
    if (this.scene) this.scene.labels = on;
    this.invalidate();
  }

  /** Re-read the palette from CSS and push it into the scene. */
  refreshTheme(): void {
    this.invalidate();
    this.pal = readPalette();
    this.scene?.setPalette(this.pal);
  }

  /** The same, and draw it now rather than on the next frame: for a theme
   *  change the browser is about to take a picture of; see `ui.setTheme`. */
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

  /**
   * Mark a file as changed on disk; drives the recency glow.
   *
   * `warm` is false when only the change state moved, not the file: see
   * Scene.touch.
   */
  touch(path: string, data?: FileData, warm = true, delay = 0): void {
    this.invalidate();
    this.scene?.changes.touch(path, data, warm, delay);
  }

  /**
   * When each file of a batch starts its change, in seconds from now: a
   * sweep from the top left of the canvas to the bottom right over
   * `timing.batchWave`, by where each file's panel is. A single file starts
   * at once.
   */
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

  /**
   * The panel whose header is under a screen position, if any.
   *
   * Linear over the visible files. At the zoom where a header can be hit it is
   * at least a few pixels tall, so only a handful of panels qualify, and a
   * spatial index would be machinery for a case that cannot get hot.
   */
  private headerAt(sx: number, sy: number): FileNode | null {
    if (!this.layout) return null;
    // A header shorter than this cannot be aimed at, so treat it as absent
    // rather than letting a stray click open a file.
    if (metrics.titleHeight * this.cam.zoom < 6) return null;
    const [wx, wy] = this.cam.screenToWorld(sx, sy);
    for (const f of this.layout.files) {
      if (f.stub) continue;
      if (wx < f.x || wx > f.x + f.w) continue;
      if (wy < f.y || wy > f.y + metrics.titleHeight) continue;
      return f;
    }
    return null;
  }

  /** What a double click or a double tap does at a point: fits the panel
   *  under it, or the whole project over the background. */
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

    // Every pointer that is down, where it was last: one pans, two pinch.
    // Positions rather than `movementX`, which touch does not reliably
    // report, and which a pinch needs anyway, since it is about where the
    // fingers are relative to each other.
    const down = new Map<number, [number, number]>();
    /** Where the last tap was and when, for a double tap. A touch screen
     *  sends no dblclick worth relying on. */
    let lastTap = { t: 0, x: 0, y: 0 };

    c.addEventListener('pointerdown', (e) => {
      down.set(e.pointerId, local(e));
      c.setPointerCapture(e.pointerId);
      if (down.size === 1) {
        this.dragging = true;
        this.moved = false;
      } else {
        // A second finger makes it a pinch, which is never a click.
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
          // The middle of the two fingers and how far apart they are, before
          // this finger moved and after: the view scales about the middle by
          // the change in distance, and moves with the middle.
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
          // A pointer that barely twitches is still a click, not a drag.
          if (Math.abs(dx) + Math.abs(dy) > 2) this.moved = true;
          this.cam.panBy(dx, dy);
        }
        down.set(e.pointerId, now);
        this.invalidate();
        return;
      }
      // A directory's label lies over the panels under it and takes the
      // click, so it takes the pointer too.
      const onLabel = (this.scene?.dirLabels.labelAt(...local(e)) ?? null) !== null;
      const hit = onLabel ? null : this.headerAt(...local(e));
      if (hit !== this.hovered) {
        this.invalidate();
        this.hovered = hit;
        if (this.scene) this.scene.hoveredPath = hit?.path ?? null;
      }
      c.style.cursor = hit || onLabel ? 'pointer' : '';
      // The panel body, not just its header: the status bar answers "what
      // am I looking at", and at the outer zoom levels the header is a
      // hairline while the panel is the size of a stamp. The directory labels
      // name the regions out there, and this names the file.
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

    // Double click fits: on a panel, that panel; on the background, the whole
    // project. The single-click handler already returns early on a drag, and a
    // double click also fires two pointerups, so a header double click opens
    // the file and then fits it, which is the useful reading of both.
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

  /** When the arrival was held, and how many frames in a row since came at
   *  their normal rate; see `releaseAppear`. */
  private appearHeldAt = 0;
  private appearQuiet = 0;

  /**
   * Let a new project's panels arrive, once the frames are steady.
   *
   * Every texture has to be written first, and then three frames in a row
   * have to come within `APPEAR_STEADY_MS` of each other: the expensive
   * frames are the ones right after the writes, see `Scene.holdAppear`, and
   * one fast frame between two slow ones is not steady. In WebKit that is
   * the three frames after the last write, about fifty milliseconds. Never
   * longer than `APPEAR_HOLD_MAX_MS`, so a machine that is slow throughout
   * still gets its project.
   */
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
      // The workers rasterising the overviews are busy: the rest waits for a
      // later frame rather than queueing copies of its token arrays.
      && !this.scene.residency.rasterSaturated()
    ) {
      const path = this.pending.pop()!;
      const node = this.nodeByPath.get(path);
      const data = this.decoded.get(path);
      // `ensure` rather than `addFile`: after a relayout the path may already
      // be in the scene and only need its texture written again.
      if (node && data) this.scene.ensure(node, data);
      this.uploaded++;
    }
    this.scene.residency.spendWrites(performance.now() - t0);
  }

  private frame = (now: number): void => {
    // On the canvas's clock rather than the frame's timestamp, which is the
    // wall's: a flight started during a video was timed on the video's.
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

    // Advance first, draw second, and only draw if that changed the picture.
    // A fading glow ticks for ninety seconds and is worth drawing thirty
    // times; the difference used to be 5400 frames.
    const state = this.scene?.advance(dt) ?? { redraw: false, ticking: false };
    const advanceMs = performance.now() - ta;

    // Everything that can change the picture without anyone asking.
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
        // Still in flight, so keep asking. A decay measured in wall-clock time
        // needs a clock, and stopping here froze a ninety second fade at
        // whatever it had reached: the loop parked, no frames, no dt.
        this.raf = requestAnimationFrame(this.frame);
        return;
      }
      // Nothing to draw and nothing that will change on its own, so the loop
      // stops here. `invalidate` starts it again.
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

  /**
   * Render one frame at an arbitrary size and hand back a PNG.
   *
   * A screenshot of the window is capped at the window: a thousand panels in
   * 1440 pixels means a file is a line and a line is less than a pixel. This
   * renders the same scene into a bigger frame instead, which is not an
   * upscale of that picture but a different one, because every level of detail
   * here follows from pixels per line. At 3840 across, a panel that was eight
   * pixels wide on screen is twenty and has its tokens in it.
   *
   * Done by lending the camera a viewport rather than by rendering to a
   * texture: the whole pipeline already takes its size from the camera and
   * the drawing buffer, so there is nothing to special-case. The loop is
   * stopped for the duration, since it would otherwise draw the window with
   * the export's camera, and the state is put back in `finally` whatever
   * happens, because leaving the camera on a 4K viewport would leave the
   * window showing a corner of itself.
   */
  async renderToBlob(req: ImageRequest): Promise<Blob> {
    if (!this.scene || !this.layout) throw new Error('nothing to render');
    const [maxW, maxH] = this.gl.getParameter(this.gl.MAX_VIEWPORT_DIMS) as Int32Array;
    const boxW = Math.max(64, Math.min(req.width, maxW, MAX_IMAGE_EDGE));
    const boxH = Math.max(64, Math.min(req.height, maxH, MAX_IMAGE_EDGE));

    // What to frame, exactly: the project's own bounds or what the window
    // shows. No margin either way, and the image takes the rect's aspect
    // instead of the rect being widened to the image's, since a fixed 16:9
    // frame around a project that is not 16:9 is a border on two sides of it.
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

      // Panels arriving, panels settling and text being fetched all need
      // frames, so this draws until the picture is done rather than once.
      // Two settled frames rather than one: at this size files that were bars
      // on screen are readable, and their text is requested *by* the frame
      // that needs it, so the first pass is what asks for it and the second
      // is the one that has it.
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
        // And for the pictures this frame asked for at this size: an export
        // that wrote the placeholders would be the one picture of the project
        // that is wrong.
        await this.scene.media?.settled();
        if (done()) {
          stable++;
          continue;
        }
        stable = 0;
        await new Promise((r) => requestAnimationFrame(r));
      }

      // preserveDrawingBuffer is on, see renderer/gl.ts, so the frame just
      // drawn is still there to be read.
      const blob = await new Promise<Blob | null>((resolve) => {
        this.canvas.toBlob((b) => resolve(b), 'image/png');
      });
      if (blob && blob.size > 0) return blob;
      // Some webviews hand back null for a canvas this size. A data URL is the
      // same encoder by a slower road, and slower is better than an export
      // that fails on one platform and works on the other.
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

  /** Rendering a video; see `beginCapture`. */
  private capturing = false;
  private captureKeep: CameraKeep = { x: 0, y: 0, zoom: 1, vw: 1, vh: 1, dpr: 1 };

  /**
   * Take the canvas over for a video.
   *
   * The same as an image export in how it sizes the frame, and different in
   * time: the loop stops and the clock is held, so a frame is drawn when
   * `captureFrame` asks for one and shows the moment it says, however long it
   * took to make. Until `endCapture`, which puts everything back.
   */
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
    // The loop that would let a held arrival go is about to stop, and the
    // export waits for the panels to settle.
    scene.holdAppear = false;
    cancelAnimationFrame(this.raf);
    this.running = false;
    this.canvas.width = width;
    this.canvas.height = height;
    this.cam.vw = width;
    this.cam.vh = height;
    // One world unit per image pixel at zoom 1, so the atlas is asked for
    // the level this size of text actually needs.
    this.cam.dpr = 1;
    this.cam.stop();
    return keep;
  }

  private giveBack(keep: CameraKeep): void {
    this.cam.stop();
    Object.assign(this.cam, keep);
    this.resize();
  }

  /**
   * Draw the frame `dt` seconds after the last one.
   *
   * Drawn again at the same moment until what it shows has arrived: the
   * panels a step laid out, their text, their overview detail at this size,
   * their pictures. So a frame in a video is never one with a placeholder in
   * it that the next frame fills, which would flicker at 60 frames a second.
   * Bounded, so a picture that never decodes costs a moment, not the video.
   */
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
      // Workers answer in their own tasks.
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  /** Fit the whole project into the frame above the bottom `inset` pixels,
   *  where the commit line is, flying there over `seconds` of the video's
   *  time, or at once. */
  captureFit(seconds: number, inset = 0): void {
    if (!this.layout) return;
    const vh = this.cam.vh;
    this.cam.vh = vh - inset;
    const f = this.cam.fitFor(...this.layout.bounds);
    this.cam.vh = vh;
    // Centred in what is left: half the inset further down in the world.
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

  /** Play out what is moving, off the record: frames drawn at the video's
   *  pace until nothing is, ten seconds of it at most. */
  async captureSettle(): Promise<void> {
    await this.captureFrame(0);
    for (let i = 0; i < 600 && this.settling(); i++) await this.captureFrame(1 / 60);
  }

  /** Show what the canvas holds as at rest, nothing marked as changed; see
   *  `Scene.forgetChanges`. */
  forgetChanges(): void {
    this.scene?.changes.forgetChanges();
    this.invalidate();
  }

  /** Show `image` along the bottom of the frame, or nothing. */
  setCaption(image: HTMLCanvasElement | OffscreenCanvas | null): void {
    this.scene?.setCaption(image);
  }

  /** Give the canvas back to the window. */
  endCapture(): void {
    if (!this.capturing) return;
    this.capturing = false;
    this.scene?.setCaption(null);
    releaseClock();
    this.giveBack(this.captureKeep);
  }

  /** World-space line height, for anything outside that needs the scale. */
  get lineHeight(): number {
    return metrics.lineHeight;
  }

  /** Sweep from fully zoomed out to readable text and back, reporting the
   *  frame time distribution. Measured rather than eyeballed. */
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
        // The loop draws on demand and parks when the picture holds still, and
        // whether it sees this camera move depends on which callback the
        // browser runs first. Without asking for the frame the benchmark
        // measured the last frame before it started, over and over: 480 frames
        // of identical numbers.
        this.invalidate();
        // Only frames that were actually drawn: a skipped frame keeps the
        // previous timings, and counting those turns any pause into a run of
        // whatever came before it.
        if (this.drawn !== seen) {
          seen = this.drawn;
          cpu.push(this.stats.cpuMs);
          onFrame?.(this.stats);
          // The gap since the frame before, raw. `stats.frameMs` is smoothed
          // over the last frames, so one long pause before the sweep starts
          // decays through thirty of its samples and shows up as a p99 that
          // never happened.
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

// The canvas at the far zoom, cached as tiles.
//
// Far out, a project of thirty thousand files is thirty thousand panels a few
// pixels across, and drawing each of them every frame cost 16 milliseconds
// for a picture that changes only when a file does. So at that zoom the
// canvas is rendered once into square tiles, the way a map viewer does it,
// and a frame draws a few dozen textured quads instead. A tile is drawn again
// only when something inside it changed.
//
// Tiles come in levels: at level L a texel is 2^L world units, and the level
// used is the one whose texels are closest to the screen's pixels. A tile is
// rendered by the scene's own drawing pass with a camera of its own, so it is
// the same picture the live view would have drawn, not an approximation of it.

import { Camera } from '$lib/canvas/camera';
import { rgb } from '$lib/canvas/colour';
import type { Layout } from '$lib/canvas/layout/tree';
import { textureBytes, type GL } from './gl';
import type { Passes } from './passes';
import type { SceneFile } from './scene';

/** Texels along a tile's side, gutter excluded. */
export const TILE_TEXELS = 512;

/**
 * Texels of overlap rendered around each tile and not drawn.
 *
 * A tile's mip chain is built from its own texels only, so without an
 * overlap every level of it clamps at the edge and neighbouring tiles meet
 * at a seam that shows once the tiles are drawn smaller than they are.
 */
export const TILE_GUTTER = 8;

/** Most tiles held at once. A screen needs about fifty at the level in use,
 *  and the rest is the levels either side of it, which zooming falls back
 *  to while its own are being made. */
const MAX_TILES = 160;

export interface Tile {
  level: number;
  tx: number;
  ty: number;
  tex: WebGLTexture;
  /** Something inside it changed since it was rendered. Still drawn, since a
   *  tile a moment out of date is closer to right than nothing. */
  dirty: boolean;
  /** Frame it was last drawn in, for eviction. */
  seen: number;
  /** Rendered while some of its panels were still waiting for their
   *  overview detail, so it is worth rendering again once that is in. */
  lacking: boolean;
  /** When it was last rendered, and how many times it has been rendered
   *  again for missing detail; see `lacking`. */
  renderedAt: number;
  retries: number;
}

/** World units a tile covers at a level. */
export const tileWorld = (level: number): number => TILE_TEXELS * 2 ** level;

const key = (level: number, tx: number, ty: number) => `${level}:${tx}:${ty}`;

export class TileCache {
  private gl: WebGL2RenderingContext;
  private tiles = new Map<string, Tile>();
  readonly fbo: WebGLFramebuffer;
  /** Side of a tile's texture, gutter included. */
  readonly side = TILE_TEXELS + 2 * TILE_GUTTER;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.fbo = gl.createFramebuffer()!;
  }

  get(level: number, tx: number, ty: number): Tile | undefined {
    return this.tiles.get(key(level, tx, ty));
  }

  /** A tile to render into, reusing its texture when it already exists. */
  take(level: number, tx: number, ty: number, frame: number): Tile {
    const k = key(level, tx, ty);
    let t = this.tiles.get(k);
    if (!t) {
      this.trim(frame);
      const { gl } = this;
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const levels = 1 + Math.floor(Math.log2(this.side));
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, this.side, this.side);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      t = { level, tx, ty, tex, dirty: true, seen: frame, lacking: false, renderedAt: 0, retries: 0 };
      this.tiles.set(k, t);
    }
    return t;
  }

  /** Mark every tile over a world rectangle as out of date. */
  invalidate(x: number, y: number, w: number, h: number): void {
    for (const t of this.tiles.values()) {
      const s = tileWorld(t.level);
      const x0 = t.tx * s;
      const y0 = t.ty * s;
      if (x0 > x + w || y0 > y + h || x0 + s < x || y0 + s < y) continue;
      t.dirty = true;
    }
  }

  invalidateAll(): void {
    for (const t of this.tiles.values()) t.dirty = true;
  }

  /** Throw every tile away: the layout moved, so none of them is even close. */
  clear(): void {
    for (const t of this.tiles.values()) this.gl.deleteTexture(t.tex);
    this.tiles.clear();
  }

  /** Make room for one more, from the tiles drawn longest ago. */
  private trim(frame: number): void {
    if (this.tiles.size < MAX_TILES) return;
    const old = [...this.tiles.entries()]
      .filter(([, t]) => t.seen !== frame)
      .sort((a, b) => a[1].seen - b[1].seen);
    for (const [k, t] of old) {
      if (this.tiles.size < MAX_TILES) break;
      this.gl.deleteTexture(t.tex);
      this.tiles.delete(k);
    }
  }

  get size(): number {
    return this.tiles.size;
  }

  bytes(): number {
    return this.tiles.size * textureBytes(this.side, this.side);
  }

  dispose(): void {
    this.clear();
    this.gl.deleteFramebuffer(this.fbo);
  }
}

/**
 * Panels in view past which the canvas is drawn from tiles.
 *
 * Measured with the whole project in view: a frame of 1300 panels costs 0.9
 * milliseconds, 10,000 cost 5.3 and 30,000 cost 16. Below a few thousand the
 * live view is cheap and exactly current, and above it the tiles pay. Two
 * numbers, so hovering around one of them does not switch every frame.
 */
export const FAR_ENTER = 4000;
const FAR_LEAVE = 3000;

/** Time a frame may spend rendering tiles. */
const TILE_BUDGET_MS = 6;

/** How long a tile rendered without all its detail waits before it is
 *  rendered again, and how many times it is. */
const TILE_RETRY_MS = 400;
const TILE_RETRIES = 3;

/** Shortest time between two renders of the rest image for changes inside
 *  it, as opposed to the view moving; see `FarView.render`. */
const REST_MIN_MS = 250;

/** Time a frame at rest may spend making the tiles for its view. */
const REST_TILE_BUDGET_MS = 4;

/** How a view is drawn; see `drawView`. */
export interface ViewOpts {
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

export const LIVE: ViewOpts = {
  target: null, only: null, skip: null, dirs: true, clear: true, live: true, bake: false,
};

export type WorldBox = readonly [number, number, number, number];
export const EVERYWHERE: WorldBox = [-Infinity, -Infinity, Infinity, Infinity];

export interface FarHost {
  draw(cam: Camera, dt: number, opts: ViewOpts): number;
  lacking(): boolean;
  streaming(): boolean;
  changing(f: SceneFile): boolean;
  layout(): Layout;
  background(): number;
}

export class FarView {
  private gl: GL;
  private passes: Passes;
  private host: FarHost;
  private frame = 0;

  /** The far zoom, cached; see `TileCache`. */
  private tiles: TileCache;

  /** Whether the last frame was drawn from tiles, for the hysteresis. */
  far = false;

  /** Tiles in view still missing or out of date, so the loop keeps going. */
  tilesPending = false;

  /** Draw the far zoom from tiles. Off only for the measurement that
   *  compares the two: far-check draws the same view both ways. */
  tiled = true;
  frameTiles = 0;
  frameTileMs = 0;
  frameRestMs = 0;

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

  /** Camera for rendering one tile, gutter included. */
  private tileCam = new Camera();

  constructor(gl: GL, passes: Passes, host: FarHost) {
    this.gl = gl;
    this.passes = passes;
    this.host = host;
    this.tiles = new TileCache(gl);
  }

  /** Mark the tiles under a file as out of date. */
  invalidateTiles(f: SceneFile): void {
    const n = f.node;
    this.tiles.invalidate(n.x, n.y, n.w, n.h);
    this.damageRest([n.x, n.y, n.x + n.w, n.y + n.h]);
  }

  damageRest(box: WorldBox = EVERYWHERE): void {
    const r = this.rest;
    if (!r) return;
    const d = r.dirty;
    r.dirty = d === null ? box : [
      Math.min(d[0], box[0]), Math.min(d[1], box[1]), Math.max(d[2], box[2]), Math.max(d[3], box[3]),
    ];
  }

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
    this.host.draw(cam, 0, {
      target: { fbo: r.fbo, w, h }, only: null, skip, dirs: true, clear: true,
      live: false, bake: false, damage,
    });
    r.x = cam.x;
    r.y = cam.y;
    r.zoom = cam.zoom;
    r.dpr = cam.dpr;
    r.dirty = null;
    r.lacking = this.host.lacking() || (damage !== EVERYWHERE && r.lacking);
    r.renderedAt = performance.now();
  }

  /**
   * Whether this frame is drawn from tiles.
   *
   * By how many panels are in view, estimated from the area of the layout
   * the view covers rather than counted, since counting a hundred thousand
   * panels is the cost this exists to avoid. Never while anything is
   * sliding: a relayout moves panels between tiles every frame.
   */
  use(cam: Camera, sliding: boolean): boolean {
    const inView = this.estimateInView(cam);
    this.far = this.tiled && !sliding && inView > (this.far ? FAR_LEAVE : FAR_ENTER);
    return this.far;
  }

  private renderTile(level: number, tx: number, ty: number, dpr: number): void {
    const t = this.tiles.take(level, tx, ty, this.frame);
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
    this.host.draw(cam, 0, {
      target: { fbo: this.tiles.fbo, w: this.tiles.side, h: this.tiles.side },
      only: null,
      skip: (f) => Boolean(f.node.media) || this.host.changing(f),
      dirs: true,
      clear: true,
      live: false,
      bake: true,
    });
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    t.dirty = false;
    t.lacking = this.host.lacking();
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
  render(cam: Camera, dt: number, live: Set<SceneFile>, still: boolean, frame: number): number {
    const { gl } = this;
    this.frame = frame;
    const [lx0, ly0, lx1, ly1] = cam.visibleRect(0);
    // Tile indices covering the view at a level.
    const range = (l: number): [number, number, number, number] => {
      const s = tileWorld(l);
      return [Math.floor(lx0 / s), Math.floor(ly0 / s), Math.floor(lx1 / s), Math.floor(ly1 / s)];
    };
    const drawLive = () => {
      if (live.size === 0) return;
      this.host.draw(cam, dt, {
        target: null, only: live, skip: null, dirs: false, clear: false, live: false, bake: false,
      });
    };

    // At rest in the sense `render` sets: a single frame without movement in
    // the middle of a pan drew the rest image, a full live frame, 65
    // milliseconds at a hundred thousand files.
    if (still) {
      const r = this.rest;
      // Drawn again once the detail it lacked has had time to arrive, as the
      // tiles are; see TILE_RETRY_MS.
      const now = performance.now();
      if (r && r.lacking && r.retries < TILE_RETRIES && !this.host.streaming()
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
      this.passes.bindScreenTexture(cam, rr.tex, rr.w, rr.h, [0, 1, 1, 0], [lx0, ly0, lx1 - lx0, ly1 - ly0]);
      gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
      gl.uniform4f(this.passes.uImage.uUv, 0, 0, 1, 1);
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
      return this.host.draw(cam, dt, LIVE);
    }

    // Tiles, coarse to fine, so a finer one covers what a coarser one only
    // stood in for.
    this.passes.toScreen(cam);
    this.passes.useImage(0);
    const [br, bg, bb] = rgb(this.host.background());
    gl.clearColor(br, bg, bb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Rendered with y up, so drawn with v flipped; and only the inside of
    // the gutter.
    const g = TILE_GUTTER / this.tiles.side;
    gl.uniform4f(this.passes.uImage.uUv, g, 1 - g, 1 - g, g);
    // The view as it was at rest, under everything, so a pan starting from
    // rest has no holes while the tiles for it are still being made.
    const rest = this.rest;
    if (missing > 0 && rest && rest.dirty === null) {
      const ww = rest.w / (rest.zoom * rest.dpr);
      const wh = rest.h / (rest.zoom * rest.dpr);
      gl.uniform4f(this.passes.uImage.uUv, 0, 1, 1, 0);
      gl.bindTexture(gl.TEXTURE_2D, rest.tex);
      gl.uniform4f(this.passes.uImage.uRect, rest.x - ww / 2, rest.y - wh / 2, ww, wh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.uniform4f(this.passes.uImage.uUv, g, 1 - g, 1 - g, g);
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
          gl.uniform4f(this.passes.uImage.uRect, tx * s, ty * s, s, s);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      }
    }
    gl.uniform4f(this.passes.uImage.uUv, 0, 0, 1, 1);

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
          if (!this.host.streaming() && now - t.renderedAt >= TILE_RETRY_MS) {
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
  tileLevel(cam: Camera): number {
    return Math.round(Math.log2(1 / (cam.zoom * cam.dpr)));
  }

  /** Panels in view, estimated from the share of the layout it covers. */
  private estimateInView(cam: Camera): number {
    const [vx0, vy0, vx1, vy1] = cam.visibleRect(0);
    const layout = this.host.layout();
    const [bx0, by0, bx1, by1] = layout.bounds;
    const ix = Math.max(0, Math.min(bx1, vx1) - Math.max(bx0, vx0));
    const iy = Math.max(0, Math.min(by1, vy1) - Math.max(by0, vy0));
    return Math.round(
      (layout.files.length * ix * iy) / Math.max(1, (bx1 - bx0) * (by1 - by0)),
    );
  }

  invalidateAll(): void {
    this.tiles.invalidateAll();
    this.damageRest();
  }

  clear(): void {
    this.tiles.clear();
    this.damageRest();
  }

  bytes(): number {
    const r = this.rest;
    return this.tiles.bytes() + (r ? textureBytes(r.w, r.h, false) : 0);
  }

  dispose(): void {
    const { gl } = this;
    this.tiles.dispose();
    if (this.rest) {
      gl.deleteTexture(this.rest.tex);
      gl.deleteFramebuffer(this.rest.fbo);
      this.rest = null;
    }
  }
}

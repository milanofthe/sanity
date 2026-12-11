import { FAR_ENTER, FAR_LEAVE, REST_MIN_MS } from '../../metrics.ts';
import { Camera } from '../camera.ts';
import { rgb } from '../colour.ts';
import type { Layout } from '../layout/tree.ts';
import { textureBytes, type GL } from './gl.ts';
import type { Passes } from './passes.ts';
import type { SceneFile } from './scene.ts';

export const TILE_TEXELS = 512;

// Why a gutter: https://github.com/milanofthe/sanity/issues/85
export const TILE_GUTTER = 8;

const MAX_TILES = 160;

export interface Tile {
  level: number;
  tx: number;
  ty: number;
  tex: WebGLTexture;
  dirty: boolean;
  seen: number;
  lacking: boolean;
  renderedAt: number;
  retries: number;
}

export const tileWorld = (level: number): number => TILE_TEXELS * 2 ** level;

const key = (level: number, tx: number, ty: number) => `${level}:${tx}:${ty}`;

const FLIPPED_V = [0, 1, 1, 0] as const;

export class TileCache {
  private gl: WebGL2RenderingContext;
  private tiles = new Map<string, Tile>();
  readonly fbo: WebGLFramebuffer;
  readonly side = TILE_TEXELS + 2 * TILE_GUTTER;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.fbo = gl.createFramebuffer()!;
  }

  get(level: number, tx: number, ty: number): Tile | undefined {
    return this.tiles.get(key(level, tx, ty));
  }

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

  clear(): void {
    for (const t of this.tiles.values()) this.gl.deleteTexture(t.tex);
    this.tiles.clear();
  }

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

const TILE_BUDGET_MS = 6;

const TILE_RETRY_MS = 400;
const TILE_RETRIES = 3;

const REST_TILE_BUDGET_MS = 4;

export interface ViewOpts {
  target: { fbo: WebGLFramebuffer; w: number; h: number } | null;
  only: Iterable<SceneFile> | null;
  skip: ((f: SceneFile) => boolean) | null;
  dirs: boolean;
  clear: boolean;
  live: boolean;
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

// Why the far zoom is drawn from tiles and a rest image: https://github.com/milanofthe/sanity/issues/85
export class FarView {
  private gl: GL;
  private passes: Passes;
  private host: FarHost;
  private frame = 0;

  private tiles: TileCache;

  far = false;

  tilesPending = false;

  tiled = true;
  frameTiles = 0;
  frameTileMs = 0;
  frameRestMs = 0;

  private rest: {
    tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number;
    x: number; y: number; zoom: number; dpr: number; dirty: WorldBox | null;
    lacking: boolean; renderedAt: number; retries: number;
  } | null = null;

  private tileCam = new Camera();

  constructor(gl: GL, passes: Passes, host: FarHost) {
    this.gl = gl;
    this.passes = passes;
    this.host = host;
    this.tiles = new TileCache(gl);
  }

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

  render(cam: Camera, dt: number, live: Set<SceneFile>, still: boolean, frame: number): number {
    const { gl } = this;
    this.frame = frame;
    const [lx0, ly0, lx1, ly1] = cam.visibleRect(0);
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

    if (still) {
      const r = this.rest;
      const now = performance.now();
      if (r && r.lacking && r.retries < TILE_RETRIES && !this.host.streaming()
        && now - r.renderedAt >= TILE_RETRY_MS) {
        r.retries++;
        this.damageRest();
      }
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
      this.passes.bindScreenTexture(cam, rr.tex, rr.w, rr.h, FLIPPED_V, [lx0, ly0, lx1 - lx0, ly1 - ly0]);
      gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
      gl.uniform4f(this.passes.uImage.uUv, 0, 0, 1, 1);
      drawLive();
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

    if (missing > 0 && !this.rest && this.tiles.size <= work.done) {
      this.tilesPending = true;
      return this.host.draw(cam, dt, LIVE);
    }

    this.passes.toScreen(cam);
    this.passes.useImage(0);
    const [br, bg, bb] = rgb(this.host.background());
    gl.clearColor(br, bg, bb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const g = TILE_GUTTER / this.tiles.side;
    gl.uniform4f(this.passes.uImage.uUv, g, 1 - g, 1 - g, g);
    const rest = this.rest;
    if (missing > 0 && rest && rest.dirty === null) {
      const ww = rest.w / (rest.zoom * rest.dpr);
      const wh = rest.h / (rest.zoom * rest.dpr);
      gl.uniform4f(this.passes.uImage.uUv, ...FLIPPED_V);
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
        // Why lacking tiles are retried on a timer: https://github.com/milanofthe/sanity/issues/85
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

  // Why the nearest level: https://github.com/milanofthe/sanity/issues/85
  tileLevel(cam: Camera): number {
    return Math.round(Math.log2(1 / (cam.zoom * cam.dpr)));
  }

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

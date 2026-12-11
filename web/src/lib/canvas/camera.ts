import { clock } from './clock.ts';

interface Flight {
  x0: number;
  y0: number;
  z0: number;
  lz0: number;
  x1: number;
  y1: number;
  lz1: number;
  fixedX: number | null;
  fixedY: number;
  start: number;
  duration: number;
}

const PAN_ONLY = 1e-3;

const FITTED_ZOOM_RATIO = 1e-3;
const FITTED_OFFSET_PX = 1;

type Rect = [number, number, number, number];

const easeInOutCubic = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class Camera {
  x = 0;
  y = 0;
  zoom = 1;

  private flight: Flight | null = null;

  vw = 1;
  vh = 1;
  dpr = 1;

  minZoom = 0.0002;
  maxZoom = 4;

  screenToWorld(sx: number, sy: number): [number, number] {
    return [this.x + (sx - this.vw / 2) / this.zoom, this.y + (sy - this.vh / 2) / this.zoom];
  }

  worldToScreen(wx: number, wy: number): [number, number] {
    return [(wx - this.x) * this.zoom + this.vw / 2, (wy - this.y) * this.zoom + this.vh / 2];
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    this.flight = null;
    const [wx, wy] = this.screenToWorld(sx, sy);
    const next = Math.min(this.maxZoom, Math.max(this.minZoom, this.zoom * factor));
    if (next === this.zoom) return;
    this.zoom = next;
    const [nx, ny] = this.screenToWorld(sx, sy);
    this.x += wx - nx;
    this.y += wy - ny;
  }

  panBy(dxScreen: number, dyScreen: number): void {
    this.flight = null;
    this.x -= dxScreen / this.zoom;
    this.y -= dyScreen / this.zoom;
  }

  visibleRect(marginPx = 0): [number, number, number, number] {
    const hw = (this.vw / 2 + marginPx) / this.zoom;
    const hh = (this.vh / 2 + marginPx) / this.zoom;
    return [this.x - hw, this.y - hh, this.x + hw, this.y + hh];
  }

  writeMatrix(out: Float32Array): void {
    const sx = (2 * this.zoom) / this.vw;
    const sy = (-2 * this.zoom) / this.vh;
    out[0] = sx;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
    out[4] = sy;
    out[5] = 0;
    out[6] = -this.x * sx;
    out[7] = -this.y * sy;
    out[8] = 1;
  }

  // Why the whole pixels are kept apart: https://github.com/milanofthe/sanity/issues/95
  writePixels(out: Float32Array): void {
    const s = this.zoom * this.dpr;
    const ox = Math.round((this.vw / 2 - this.x * this.zoom) * this.dpr * 1024) / 1024;
    const oy = Math.round((this.vh / 2 + this.y * this.zoom) * this.dpr * 1024) / 1024;
    out[0] = s;
    out[1] = -s;
    out[2] = Math.floor(ox);
    out[3] = Math.floor(oy);
    out[4] = ox - Math.floor(ox);
    out[5] = oy - Math.floor(oy);
  }

  fitFor(
    x0: number, y0: number, x1: number, y1: number, padFrac = 0.04,
  ): { x: number; y: number; zoom: number } {
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    const z = Math.min(this.vw / w, this.vh / h) * (1 - padFrac);
    return {
      x: (x0 + x1) / 2,
      y: (y0 + y1) / 2,
      zoom: Math.min(this.maxZoom, Math.max(this.minZoom, z)),
    };
  }

  shows(whole: Rect): boolean {
    const t = this.fitFor(...whole);
    return Math.abs(this.zoom / t.zoom - 1) < FITTED_ZOOM_RATIO
      && Math.abs(this.x - t.x) * this.zoom < FITTED_OFFSET_PX
      && Math.abs(this.y - t.y) * this.zoom < FITTED_OFFSET_PX;
  }

  resize(vw: number, vh: number, whole: Rect | null): void {
    if (vw === this.vw && vh === this.vh) return;
    const fitted = whole !== null && !this.flying && this.shows(whole);
    const widthRatio = vw / this.vw;
    this.vw = vw;
    this.vh = vh;
    if (whole === null || this.flying) return;
    if (fitted) this.fit(...whole);
    else this.zoom = Math.min(this.maxZoom, Math.max(this.minZoom, this.zoom * widthRatio));
  }

  fit(x0: number, y0: number, x1: number, y1: number, padFrac = 0.04): void {
    const t = this.fitFor(x0, y0, x1, y1, padFrac);
    this.flight = null;
    this.x = t.x;
    this.y = t.y;
    this.zoom = t.zoom;
  }

  // Why a flight scales about a fixed point in log zoom: https://github.com/milanofthe/sanity/issues/95
  flyTo(x: number, y: number, zoom: number, seconds = 0.45): void {
    const target = Math.min(this.maxZoom, Math.max(this.minZoom, zoom));
    if (seconds <= 0) {
      this.flight = null;
      this.x = x;
      this.y = y;
      this.zoom = target;
      return;
    }
    const z0 = this.zoom;
    const dz = target - z0;
    const pan = Math.abs(dz) < PAN_ONLY * Math.max(z0, target);
    this.flight = {
      x0: this.x,
      y0: this.y,
      z0,
      lz0: Math.log(z0),
      x1: x,
      y1: y,
      lz1: Math.log(target),
      fixedX: pan ? null : (x * target - this.x * z0) / dz,
      fixedY: pan ? 0 : (y * target - this.y * z0) / dz,
      start: clock.now(),
      duration: seconds * 1000,
    };
  }

  flyToRect(x0: number, y0: number, x1: number, y1: number, seconds = 0.45, padFrac = 0.04): void {
    const t = this.fitFor(x0, y0, x1, y1, padFrac);
    this.flyTo(t.x, t.y, t.zoom, seconds);
  }

  get flying(): boolean {
    return this.flight !== null;
  }

  stop(): void {
    this.flight = null;
  }

  update(now: number): void {
    const f = this.flight;
    if (!f) return;
    const raw = Math.min(1, (now - f.start) / f.duration);
    const t = easeInOutCubic(raw);
    this.zoom = Math.exp(f.lz0 + (f.lz1 - f.lz0) * t);
    if (f.fixedX === null) {
      this.x = f.x0 + (f.x1 - f.x0) * t;
      this.y = f.y0 + (f.y1 - f.y0) * t;
    } else {
      const k = f.z0 / this.zoom;
      this.x = f.fixedX + (f.x0 - f.fixedX) * k;
      this.y = f.fixedY + (f.y0 - f.fixedY) * k;
    }
    if (raw >= 1) {
      this.x = f.x1;
      this.y = f.y1;
      this.zoom = Math.exp(f.lz1);
      this.flight = null;
    }
  }
}

export function strayFromLine(path: readonly (readonly [number, number])[]): number {
  const [a, b] = [path[0], path[path.length - 1]];
  let worst = 0;
  for (const p of path) {
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    worst = Math.max(worst, Math.abs(cross) / Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  return worst;
}

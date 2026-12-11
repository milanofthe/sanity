import { HEIGHT_CLASSES, overview } from '../../metrics.ts';
import { spanCol, spanKind, spanLen } from '../data/wire.ts';

// Why a quarter: https://github.com/milanofthe/sanity/issues/85
const SAT_FLOOR = 0.25;

const MAX_ROWS = HEIGHT_CLASSES[HEIGHT_CLASSES.length - 1];

export interface RasterInput {
  lineCount: number;
  spans: Uint32Array;
  spanStart: Uint32Array;
  rows: Uint32Array;
  panelCols: number;
  texelRows: number;
  classRows: number;
  level: number;
  kindRgb: Float32Array;
}

export type EmitLevel = (level: number, w: number, h: number, scratch: Uint8Array) => void;

export class OverviewRaster {
  private acc: Float32Array;
  private cov: Float32Array;
  private full: Uint8Array;
  private mipA: Uint8Array;
  private mipB: Uint8Array;

  constructor() {
    const maxTexels = overview.texCols * MAX_ROWS;
    this.acc = new Float32Array(maxTexels * 3);
    this.cov = new Float32Array(maxTexels);
    this.full = new Uint8Array(maxTexels * 4);
    const firstMipBytes = (maxTexels / 4) * 4;
    this.mipA = new Uint8Array(firstMipBytes);
    this.mipB = new Uint8Array(firstMipBytes);
  }

  run(input: RasterInput, emit: EmitLevel): void {
    const f = input;
    const { rows, panelCols, texelRows, kindRgb } = input;
    const tw = overview.texCols;
    const th = input.classRows;
    const texels = tw * texelRows;

    const acc = this.acc;
    const cov = this.cov;
    acc.fill(0, 0, texels * 3);
    cov.fill(0, 0, texels);

    const scaleX = tw / Math.max(1, panelCols);
    const screenRows = Math.max(1, rows[f.lineCount]);
    const texelsPerRow = texelRows / screenRows;
    const rowsPerTexel = Math.max(1, screenRows / texelRows);

    for (let i = 0; i < f.lineCount; i++) {
      const lineRow = rows[i];
      const s0 = f.spanStart[i];
      const s1 = f.spanStart[i + 1];
      for (let s = s0; s < s1; s++) {
        const packed = f.spans[s];
        const kind = spanKind(packed);
        const ci = kind * 3;
        const cr = kindRgb[ci];
        const cg = kindRgb[ci + 1];
        const cb = kindRgb[ci + 2];
        const col = spanCol(packed);
        const wrapRow = panelCols > 0 ? (col / panelCols) | 0 : 0;
        const ty = Math.min(texelRows - 1, ((lineRow + wrapRow) * texelsPerRow) | 0);
        const rowBase = ty * tw;
        const x0 = (panelCols > 0 ? col - wrapRow * panelCols : col) * scaleX;
        const x1 = Math.min(tw, x0 + spanLen(packed) * scaleX);
        if (x1 <= x0) continue;
        const tx0 = x0 | 0;
        const tx1 = Math.min(tw - 1, Math.ceil(x1) - 1);
        for (let tx = tx0; tx <= tx1; tx++) {
          const k = Math.min(x1, tx + 1) - Math.max(x0, tx);
          if (k <= 0) continue;
          const t = rowBase + tx;
          cov[t] += k;
          const a = t * 3;
          acc[a] += cr * k;
          acc[a + 1] += cg * k;
          acc[a + 2] += cb * k;
        }
      }
    }

    const full = this.full;
    const invPerTexel = 255 / rowsPerTexel;
    for (let t = 0; t < texels; t++) {
      const k = cov[t];
      const o = t * 4;
      if (k <= 0) {
        full[o] = 0;
        full[o + 1] = 0;
        full[o + 2] = 0;
        full[o + 3] = 0;
        continue;
      }
      const a = t * 3;
      const inv = 255 / k;
      const r = acc[a] * inv;
      const g = acc[a + 1] * inv;
      const b = acc[a + 2] * inv;
      const al = k * invPerTexel;
      full[o] = r > 255 ? 255 : r;
      full[o + 1] = g > 255 ? 255 : g;
      full[o + 2] = b > 255 ? 255 : b;
      full[o + 3] = al > 255 ? 255 : al;
    }

    full.fill(0, tw * texelRows * 4, tw * th * 4);
    if (input.level === 0) emit(0, tw, th, full.subarray(0, tw * th * 4));

    let src = full;
    let sw: number = tw;
    let sh = th;
    let used = texelRows;
    let level = 1;
    let toB = true;
    while (sw > 1 || sh > 1) {
      const next = this.reduce(src, sw, sh, toB ? this.mipB : this.mipA, used);
      toB = !toB;
      used = next.used;
      if (level >= input.level) emit(level, next.w, next.h, next.data.subarray(0, next.w * next.h * 4));
      src = next.data;
      sw = next.w;
      sh = next.h;
      level++;
    }
  }

  private reduce(
    src: Uint8Array, sw: number, sh: number, dst: Uint8Array, usedRows: number,
  ): { data: Uint8Array; w: number; h: number; used: number } {
    const dw = Math.max(1, sw >> 1);
    const dh = Math.max(1, sh >> 1);
    dst.fill(0, 0, dw * dh * 4);

    const dUsed = Math.max(1, Math.min(dh, (usedRows + 1) >> 1));

    for (let y = 0; y < dUsed; y++) {
      const y0 = Math.min(sh - 1, y * 2);
      const y1 = Math.min(sh - 1, y * 2 + 1);
      const row0 = y0 * sw;
      const row1 = y1 * sw;
      const dRow = y * dw;
      for (let x = 0; x < dw; x++) {
        const x0 = Math.min(sw - 1, x * 2);
        const x1 = Math.min(sw - 1, x * 2 + 1);
        let wr = 0;
        let wg = 0;
        let wb = 0;
        let weight = 0;
        let alpha = 0;

        for (let i = 0; i < 4; i++) {
          const o = ((i < 2 ? row0 : row1) + (i & 1 ? x1 : x0)) * 4;
          const a = src[o + 3];
          alpha += a;
          if (a === 0) continue;
          const r = src[o];
          const g = src[o + 1];
          const b = src[o + 2];
          const max = r > g ? (r > b ? r : b) : g > b ? g : b;
          const min = r < g ? (r < b ? r : b) : g < b ? g : b;
          const sat = max === 0 ? 0 : (max - min) / max;
          const w = (a / 255) * (SAT_FLOOR + (1 - SAT_FLOOR) * sat);
          wr += r * w;
          wg += g * w;
          wb += b * w;
          weight += w;
        }

        const o = (dRow + x) * 4;
        if (weight > 0) {
          const inv = 1 / weight;
          const cr = wr * inv;
          const cg = wg * inv;
          const cb = wb * inv;
          dst[o] = cr > 255 ? 255 : cr + 0.5;
          dst[o + 1] = cg > 255 ? 255 : cg + 0.5;
          dst[o + 2] = cb > 255 ? 255 : cb + 0.5;
        }
        dst[o + 3] = alpha * 0.25 + 0.5;
      }
    }
    return { data: dst, w: dw, h: dh, used: dUsed };
  }
}

// Why a uniform grid: https://github.com/milanofthe/sanity/issues/95

import type { Rect } from './layout/treemap.ts';

const LAST_QUERY = 0xffffffff;

export class SpatialGrid {
  private x0: number;
  private y0: number;
  private cell: number;
  private cols: number;
  private rows: number;
  private cellStart: Uint32Array;
  private items: Uint32Array;
  private reportedBy: Uint32Array;
  private query = 0;

  constructor(boxes: readonly Rect[], perCell = 4) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const b of boxes) {
      if (b.x < x0) x0 = b.x;
      if (b.y < y0) y0 = b.y;
      if (b.x + b.w > x1) x1 = b.x + b.w;
      if (b.y + b.h > y1) y1 = b.y + b.h;
    }
    if (boxes.length === 0) {
      x0 = y0 = 0;
      x1 = y1 = 1;
    }
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    this.cell = Math.max(1, Math.sqrt((w * h * perCell) / Math.max(1, boxes.length)));
    this.x0 = x0;
    this.y0 = y0;
    this.cols = Math.max(1, Math.ceil(w / this.cell));
    this.rows = Math.max(1, Math.ceil(h / this.cell));

    const n = this.cols * this.rows;
    const count = new Uint32Array(n + 1);
    this.each(boxes, (c) => { count[c + 1]++; });
    for (let c = 0; c < n; c++) count[c + 1] += count[c];
    this.cellStart = count;
    this.items = new Uint32Array(count[n]);
    const fill = count.slice(0, n);
    this.each(boxes, (c, i) => { this.items[fill[c]++] = i; });
    this.reportedBy = new Uint32Array(boxes.length);
  }

  private each(boxes: readonly Rect[], visit: (cell: number, index: number) => void): void {
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      const [c0, r0, c1, r1] = this.span(b.x, b.y, b.x + b.w, b.y + b.h);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) visit(r * this.cols + c, i);
      }
    }
  }

  private span(x0: number, y0: number, x1: number, y1: number): [number, number, number, number] {
    const clampC = (v: number) => Math.min(this.cols - 1, Math.max(0, v));
    const clampR = (v: number) => Math.min(this.rows - 1, Math.max(0, v));
    return [
      clampC(Math.floor((x0 - this.x0) / this.cell)),
      clampR(Math.floor((y0 - this.y0) / this.cell)),
      clampC(Math.floor((x1 - this.x0) / this.cell)),
      clampR(Math.floor((y1 - this.y0) / this.cell)),
    ];
  }

  near(x0: number, y0: number, x1: number, y1: number, out: number[]): number[] {
    out.length = 0;
    if (x1 < this.x0 || y1 < this.y0) return out;
    if (x0 > this.x0 + this.cols * this.cell || y0 > this.y0 + this.rows * this.cell) return out;
    if (++this.query === LAST_QUERY) {
      this.reportedBy.fill(0);
      this.query = 1;
    }
    const q = this.query;
    const [c0, r0, c1, r1] = this.span(x0, y0, x1, y1);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * this.cols + c;
        for (let k = this.cellStart[cell]; k < this.cellStart[cell + 1]; k++) {
          const i = this.items[k];
          if (this.reportedBy[i] === q) continue;
          this.reportedBy[i] = q;
          out.push(i);
        }
      }
    }
    return out;
  }
}

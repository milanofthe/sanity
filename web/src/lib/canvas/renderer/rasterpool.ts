import { RASTER_JOBS_PER_WORKER } from '../../metrics.ts';
import type { RasterInput } from './raster.ts';

export interface RasterLevel {
  level: number;
  w: number;
  h: number;
  data: Uint8Array;
}

// Why overviews are rasterised on workers: https://github.com/milanofthe/sanity/issues/85
export class RasterPool {
  private workers: Worker[] = [];
  private next = 0;
  private nextId = 1;
  private waiting = new Map<number, (levels: RasterLevel[]) => void>();

  constructor() {
    const besidesMainThread = (navigator.hardwareConcurrency || 4) - 1;
    const n = Math.max(1, Math.min(6, besidesMainThread));
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('./raster.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<{ id: number; levels: RasterLevel[] }>) => {
        const done = this.waiting.get(e.data.id);
        this.waiting.delete(e.data.id);
        done?.(e.data.levels);
      };
      this.workers.push(w);
    }
  }

  static available(): boolean {
    return typeof Worker === 'function';
  }

  submit(input: RasterInput, done: (levels: RasterLevel[]) => void): void {
    const id = this.nextId++;
    this.waiting.set(id, done);
    const w = this.workers[this.next];
    this.next = (this.next + 1) % this.workers.length;
    w.postMessage({ id, input });
  }

  get saturated(): boolean {
    return this.waiting.size >= this.workers.length * RASTER_JOBS_PER_WORKER;
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.waiting.clear();
  }
}

let shared: RasterPool | null = null;

export function sharedPool(): RasterPool | null {
  if (!RasterPool.available()) return null;
  shared ??= new RasterPool();
  return shared;
}

import { mediaPath } from '../mediakey.ts';
import { drawPremultiplied } from './premultiply.ts';

export interface Pixels {
  w: number;
  h: number;
  data: Uint8Array;
  transparentShare: number;
}

export function isVector(path: string): boolean {
  return mediaPath(path).toLowerCase().endsWith('.svg');
}

const DECODE_WORKERS = 2;

// Why raw pixels rather than an ImageBitmap: https://github.com/milanofthe/sanity/issues/85
export class ImageDecoder {
  private workers: Worker[] = [];
  private next = 0;
  private nextId = 1;
  private waiting = new Map<number, (r: Pixels | 'failed' | 'unsupported') => void>();
  unsupported = false;

  constructor() {
    if (typeof Worker !== 'function') {
      this.unsupported = true;
      return;
    }
    for (let i = 0; i < DECODE_WORKERS; i++) {
      const w = new Worker(new URL('./imagedecode.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<{
        id: number; w?: number; h?: number; data?: Uint8Array; transparentShare?: number;
        failed?: boolean; unsupported?: boolean;
      }>) => {
        const m = e.data;
        const done = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (!done) return;
        if (m.unsupported) {
          this.unsupported = true;
          done('unsupported');
        } else if (m.failed || !m.data) {
          done('failed');
        } else {
          done({ w: m.w!, h: m.h!, data: m.data, transparentShare: m.transparentShare ?? 0 });
        }
      };
      this.workers.push(w);
    }
  }

  decode(bytes: ArrayBuffer, maxSide: number): Promise<Pixels | 'failed' | 'unsupported'> {
    if (this.unsupported) return Promise.resolve('unsupported');
    if (this.workers.length === 0) return Promise.resolve('failed');
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.waiting.set(id, resolve);
      const w = this.workers[this.next];
      this.next = (this.next + 1) % this.workers.length;
      w.postMessage({ id, bytes, maxSide });
    });
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    for (const done of this.waiting.values()) done('failed');
    this.waiting.clear();
  }
}

export async function rasteriseSvg(bytes: ArrayBuffer, w: number, h: number): Promise<Pixels | null> {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (h <= 0) {
      const nw = img.naturalWidth || 1;
      const nh = img.naturalHeight || nw;
      h = Math.max(1, Math.round((w * nh) / nw));
    }
    return drawn(img, w, h);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function decodeHere(bytes: ArrayBuffer, maxSide: number): Promise<Pixels | null> {
  try {
    const bmp = await createImageBitmap(new Blob([bytes]));
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const px = drawn(bmp, Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
    bmp.close();
    return px;
  } catch {
    return null;
  }
}

function drawn(img: CanvasImageSource, w: number, h: number): Pixels | null {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  return drawPremultiplied(ctx, img, w, h);
}

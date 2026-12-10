// Pictures decoded to raw premultiplied pixels off the main thread; see
// imagedecode.ts.

import { drawPremultiplied } from './premultiply.ts';

interface Request {
  id: number;
  bytes: ArrayBuffer;
  /** Largest side to keep; a larger picture is drawn down to it. */
  maxSide: number;
}

self.onmessage = async (e: MessageEvent<Request>) => {
  const { id, bytes, maxSide } = e.data;
  const post = (msg: object, transfer: Transferable[] = []) =>
    (self as unknown as Worker).postMessage({ id, ...msg }, transfer);
  if (typeof OffscreenCanvas !== 'function') {
    post({ unsupported: true });
    return;
  }
  try {
    const bmp = await createImageBitmap(new Blob([bytes]));
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k));
    const h = Math.max(1, Math.round(bmp.height * k));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      bmp.close();
      post({ unsupported: true });
      return;
    }
    const pixels = drawPremultiplied(ctx, bmp, w, h);
    bmp.close();
    post(pixels, [pixels.data.buffer]);
  } catch {
    post({ failed: true });
  }
};

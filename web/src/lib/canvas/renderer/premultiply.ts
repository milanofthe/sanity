import type { Pixels } from './imagedecode.ts';

export function drawPremultiplied(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  img: CanvasImageSource,
  w: number,
  h: number,
): Pixels {
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  // Premultiplied, which is how every picture texture is held, and counted
  // on the way: a picture mostly transparent needs a sheet under it.
  let clear = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 128) clear++;
    if (a === 255) continue;
    const f = a / 255;
    data[i] = data[i] * f + 0.5;
    data[i + 1] = data[i + 1] * f + 0.5;
    data[i + 2] = data[i + 2] * f + 0.5;
  }
  return { w, h, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), clear: clear / (w * h) };
}

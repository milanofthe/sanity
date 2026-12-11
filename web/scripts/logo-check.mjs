import { readFileSync } from 'node:fs';
import { launch } from './browser.mjs';
import { ORIGINAL_STROKE, wordmark, wordmarkBody } from './logo.mjs';

const MIN_OVERLAP = 0.93;

const png = readFileSync(new URL('../../assets/sanity-logo.png', import.meta.url)).toString('base64');
const w = wordmark(ORIGINAL_STROKE);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w.width}" height="${w.height}" viewBox="0 0 ${w.width} ${w.height}">${wordmarkBody(w, '#000')}</svg>`;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 520 } });
const result = await page.evaluate(async ({ png, svg }) => {
  const load = async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    return img;
  };
  const original = await load(`data:image/png;base64,${png}`);
  const drawn = await load(`data:image/svg+xml;base64,${btoa(svg)}`);
  const W = Math.max(original.naturalWidth, drawn.naturalWidth);
  const H = Math.max(original.naturalHeight, drawn.naturalHeight);
  const mask = (img) => {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, W, H).data;
    const out = new Uint8Array(W * H);
    for (let i = 0; i < out.length; i++) out[i] = d[i * 4 + 3] > 127 ? 1 : 0;
    return out;
  };
  const a = mask(original);
  const b = mask(drawn);
  let both = 0;
  let either = 0;
  const BOTH = [120, 120, 120];
  const ORIGINAL_ONLY = [255, 40, 40];
  const DRAWING_ONLY = [40, 140, 255];
  const NEITHER = [22, 24, 26];
  const over = new ImageData(W, H);
  for (let i = 0; i < a.length; i++) {
    if (a[i] && b[i]) both++;
    if (a[i] || b[i]) either++;
    const colour = a[i] && b[i] ? BOTH : a[i] ? ORIGINAL_ONLY : b[i] ? DRAWING_ONLY : NEITHER;
    over.data.set([...colour, 255], i * 4);
  }
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  c.getContext('2d').putImageData(over, 0, 0);
  return { overlap: both / either, preview: c.toDataURL('image/png').split(',')[1] };
}, { png, svg });
await browser.close();

if (process.env.LOGO_PREVIEW) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.LOGO_PREVIEW, Buffer.from(result.preview, 'base64'));
}
const ok = result.overlap >= MIN_OVERLAP;
console.log(`${ok ? 'ok  ' : 'FAIL'}  the drawing covers ${(result.overlap * 100).toFixed(1)} percent of the ink it shares with the original, at least ${MIN_OVERLAP * 100}`);
process.exit(ok ? 0 : 1);

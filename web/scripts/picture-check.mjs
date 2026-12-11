import { readFileSync } from 'node:fs';
import { decodePng } from './png.mjs';
import { base, canvasBox, frameOnScreen, launch, openDemo, settled } from './browser.mjs';

const NAMES = [
  'linear_feedback_blockdiagram_g.png',
  'algebraicloop_blockdiagram_g.png',
  'stick_slip_blockdiagram_g.png',
];

const ROUNDING_TO_8_BITS = 0.5;
const DPR_WHERE_CSS_CLIP_IS_DEVICE_CLIP = 1;
const SHOWN_AT_SHARE_OF_VIEW = [0.5, 0.25];
const SVG_SHOWN_AT_SHARE_OF_VIEW = [0.05, 0.3];
const MAX_FRAMES_UNTIL_EXACT = 100;

function areaAverageOverPaper(src, dw, dh, paper) {
  const sx = src.width / dw;
  const sy = src.height / dh;
  const out = new Float64Array(dw * dh * 3);
  for (let j = 0; j < dh; j++) {
    const y0 = j * sy;
    const y1 = y0 + sy;
    for (let i = 0; i < dw; i++) {
      const x0 = i * sx;
      const x1 = x0 + sx;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let area = 0;
      for (let y = Math.floor(y0); y < Math.min(src.height, Math.ceil(y1)); y++) {
        const wy = Math.min(y1, y + 1) - Math.max(y0, y);
        for (let x = Math.floor(x0); x < Math.min(src.width, Math.ceil(x1)); x++) {
          const w = wy * (Math.min(x1, x + 1) - Math.max(x0, x));
          const o = (y * src.width + x) * 4;
          const al = src.data[o + 3] / 255;
          r += src.data[o] * al * w;
          g += src.data[o + 1] * al * w;
          b += src.data[o + 2] * al * w;
          a += al * w;
          area += w;
        }
      }
      const k = (j * dw + i) * 3;
      const cover = a / area;
      out[k] = r / area + paper[0] * (1 - cover);
      out[k + 1] = g / area + paper[1] * (1 - cover);
      out[k + 2] = b / area + paper[2] * (1 - cover);
    }
  }
  return out;
}

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: DPR_WHERE_CSS_CLIP_IS_DEVICE_CLIP });
await page.addInitScript((maxFrames) => {
  window.__showPicture = async (f, frac) => {
    const app = window.__sanity.app;
    app.cam.zoom = (app.cam.vw * frac) / f.w;
    app.cam.x = f.x + f.w / 2;
    app.cam.y = f.y + f.h / 2;
    app.invalidate();
    const mine = () => app.scene.imageDraws.find(
      (d) => d.x >= f.x - 1 && d.x < f.x + f.w && d.y >= f.y - 1 && d.y < f.y + f.h,
    );
    for (let t = 0; t < maxFrames; t++) {
      app.invalidate();
      await new Promise((q) => requestAnimationFrame(() => requestAnimationFrame(q)));
      const d = mine();
      const exactAndFadedIn = d && (d.exact ?? true) && (d.mix ?? 1) >= 1 && !app.scene.media.fading?.();
      if (exactAndFadedIn) break;
      await new Promise((q) => setTimeout(q, 50));
    }
    return mine();
  };
}, MAX_FRAMES_UNTIL_EXACT);
await openDemo(page, 'pathsim');
await settled(page);

let failures = 0;
for (const frac of SHOWN_AT_SHARE_OF_VIEW) {
  for (const name of NAMES) {
    const r = await page.evaluate(async ([name, frac]) => {
      const app = window.__sanity.app;
      const f = app.layout.files.find((x) => x.path.endsWith(`/${name}`));
      if (!f) return null;
      const d = await window.__showPicture(f, frac);
      if (!d) return null;
      const cam = app.cam;
      const s = cam.zoom * cam.dpr;
      const left = Math.round((cam.vw / 2 - cam.x * cam.zoom) * cam.dpr + d.x * s);
      const top = Math.round((cam.vh / 2 - cam.y * cam.zoom) * cam.dpr + d.y * s);
      const hex = app.scene.pal.surface.paper;
      const w = d.tw ?? Math.round((d.x + d.w) * s) - Math.round(d.x * s);
      const h = d.th ?? Math.round((d.y + d.h) * s) - Math.round(d.y * s);
      return {
        path: f.path, left, top, w, h, exact: d.exact ?? false,
        paper: [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255],
      };
    }, [name, frac]);
    if (!r) {
      console.log(`FAIL  ${name}: not on screen`);
      failures++;
      continue;
    }
    await frameOnScreen(page);
    const box = await canvasBox(page);
    const raw = await page.screenshot({
      clip: { x: box.x + r.left, y: box.y + r.top, width: r.w, height: r.h },
    });
    const shot = decodePng(raw);
    const src = decodePng(readFileSync(`web/public/demo/pathsim/media/${r.path}`));
    const ref = areaAverageOverPaper(src, r.w, r.h, r.paper);
    const panelEdgePx = 1;
    let sum = 0;
    let n = 0;
    for (let y = panelEdgePx; y < r.h - panelEdgePx; y++) {
      for (let x = panelEdgePx; x < r.w - panelEdgePx; x++) {
        const o = (y * shot.width + x) * 4;
        const k = (y * r.w + x) * 3;
        sum += Math.abs(shot.data[o] - ref[k]) + Math.abs(shot.data[o + 1] - ref[k + 1])
          + Math.abs(shot.data[o + 2] - ref[k + 2]);
        n += 3;
      }
    }
    const err = sum / n;
    const bad = !r.exact || err > ROUNDING_TO_8_BITS;
    console.log(
      `${bad ? 'FAIL' : 'ok  '}  ${String(frac).padEnd(4)} ${name.padEnd(40)} ${r.w}x${r.h}` +
        ` ${r.exact ? 'drawn 1:1' : 'SCALED'}, ${err.toFixed(2)} off the area average over the paper, at most ${ROUNDING_TO_8_BITS}, the rounding to 8 bits`,
    );
    if (bad) failures++;
  }
}

const DEMO_WITH_AN_SVG = 'rapidfem';
await page.goto(`${base}/?demo=${DEMO_WITH_AN_SVG}`, { waitUntil: 'load' });
await page.waitForFunction(() => (document.querySelector('footer')?.textContent ?? '').includes('files'), null, { timeout: 60000 });
await settled(page);
for (const frac of SVG_SHOWN_AT_SHARE_OF_VIEW) {
  const v = await page.evaluate(async (frac) => {
    const app = window.__sanity.app;
    const m = app.scene.media;
    const f = app.layout.files.find((x) => x.path.endsWith('.svg'));
    if (!f) return null;
    const d = await window.__showPicture(f, frac);
    return {
      path: f.path, held: d ? `${d.tw}x${d.th}` : null, exact: d?.exact ?? false,
      failed: m.failed.has(f.path),
    };
  }, frac);
  const ok = v !== null && v.held !== null && v.exact && !v.failed;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${String(frac).padEnd(4)} ${v?.path ?? 'no svg'} drawn at ${v?.held ?? 'nothing'}${v?.exact ? ', exactly its size on screen' : ''}`);
  if (!ok) failures++;
}

await browser.close();
console.log(failures === 0
  ? '\npictures at rest are their source averaged onto the pixels they cover, drawings drawn at them'
  : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

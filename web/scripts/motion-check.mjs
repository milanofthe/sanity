import { launch, openDemo, settled, streamFrames, withPageHelpers } from './browser.mjs';

const SLOW_FRAME_MS = 25;
const SLOW_FRAMES = 10;
const FRAMES = 240;
const FRAMES_BETWEEN_PAUSES = 10;
const PAUSE_FOR_LOADING_MS = 180;
const WORST_UPLOAD_MS = 12;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await withPageHelpers(page);
await streamFrames(page);
await openDemo(page, 'pathsim');
await settled(page);

if (process.env.SANITY_ENGINE !== 'webkit') console.log('the desktop app draws with WebKit, so SANITY_ENGINE=webkit measures its numbers');

const r = await page.evaluate(async ([frames, between, pause, slowMs]) => {
  const app = window.__sanity.app;
  const media = app.scene.media;
  const d = window.__check.pictureDir();
  const z0 = Math.min(app.cam.vw / d.w, app.cam.vh / d.h);
  const before = { ...media.stats() };
  media.worstUpload = 0;
  const gaps = [];
  let drawn = app.drawn;
  let last = performance.now();
  for (let i = 0; i < frames; i++) {
    const t = i / frames;
    app.cam.zoom = z0 * (1.2 + 3.8 * Math.sin(t * Math.PI));
    app.cam.x = d.x + d.w * (0.2 + 0.6 * t);
    app.cam.y = d.y + d.h * (0.3 + 0.4 * Math.sin(t * 5) ** 2);
    app.invalidate();
    await new Promise((q) => requestAnimationFrame(q));
    const now = performance.now();
    gaps.push(now - last);
    last = now;
    if (app.drawn !== drawn) {
      drawn = app.drawn;
      window.__frame(app.stats);
    }
    if (i % between === between - 1) {
      await new Promise((q) => setTimeout(q, pause));
      last = performance.now();
    }
  }
  const after = media.stats();
  gaps.sort((a, b) => a - b);
  return {
    slow: gaps.filter((g) => g > slowMs).length,
    worst: gaps[gaps.length - 1],
    p95: gaps[Math.floor(gaps.length * 0.95)],
    decodes: after.decodes - before.decodes,
    uploadMs: after.uploadMs - before.uploadMs,
    worstUpload: after.worstUpload,
  };
}, [FRAMES, FRAMES_BETWEEN_PAUSES, PAUSE_FOR_LOADING_MS, SLOW_FRAME_MS]);

let failures = 0;
const report = (ok, text) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  if (!ok) failures++;
};
console.log(
  `stop and go over the directory with the most pictures, a pause of ${PAUSE_FOR_LOADING_MS} ms`
    + ` after every ${FRAMES_BETWEEN_PAUSES} frames so the next movement lands on uploads: p95 ${r.p95.toFixed(1)} ms, worst ${r.worst.toFixed(0)} ms,` +
    ` ${r.decodes} decodes, ${r.uploadMs.toFixed(0)} ms uploading`,
);
report(r.slow <= SLOW_FRAMES, `${r.slow} frames of ${FRAMES} over ${SLOW_FRAME_MS} ms, at most ${SLOW_FRAMES}`);
report(r.worstUpload <= WORST_UPLOAD_MS, `worst upload ${r.worstUpload.toFixed(0)} ms, at most ${WORST_UPLOAD_MS}`);

await browser.close();
console.log(failures === 0 ? '\nmoving over pictures is smooth' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

import { launch, openDemo, settled } from './browser.mjs';

const repo = process.env.SANITY_DEMO ?? 'pathsim';
const OPENING_WINDOW_MS = 10000;
console.log('numbers to compare a change against, not a pass or fail');
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

// A long task holds the main thread past 50 ms: https://w3c.github.io/longtasks/
await page.addInitScript(() => {
  window.__long = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.__long.push(Math.round(e.duration));
  }).observe({ entryTypes: ['longtask'] });
});

const t0 = Date.now();
await openDemo(page, repo);
const ready = Date.now() - t0;
await settled(page);
await page.waitForTimeout(OPENING_WINDOW_MS - Math.min(OPENING_WINDOW_MS - 1000, Date.now() - t0));

const opening = await page.evaluate(() => ({
  long: window.__long.slice(),
  media: window.__sanity.app.scene.media?.stats() ?? null,
  pictures: [...window.__sanity.app.scene.files.values()].filter((f) => f.node.media).length,
}));
if (!opening.media || opening.pictures === 0) {
  console.log(`${repo} has no pictures in it, nothing to measure`);
  await browser.close();
  process.exit(0);
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
console.log(
  `${repo}: ${opening.pictures} pictures, canvas up after ${ready} ms\n` +
    `opening   first ${OPENING_WINDOW_MS / 1000} s, ${opening.long.length} long tasks, ${sum(opening.long)} ms held in total, ` +
    `worst ${Math.max(0, ...opening.long)} ms`,
);
const cost = (m) =>
  `${m.decodes} decodes, ${(m.fetched / 1048576).toFixed(1)} MB read, ` +
  `${Math.round(m.decodeMs)} ms decoding (worst ${m.worstDecode.toFixed(0)}), ` +
  `${Math.round(m.uploadMs)} ms uploading (worst ${m.worstUpload.toFixed(0)}), ` +
  `${(m.bytes / 1048576).toFixed(1)} MB held`;
console.log(`opened    ${cost(opening.media)}`);

const sweep = async () => {
  const line = await page.evaluate(() => window.__sanity.bench(8));
  const after = await page.evaluate(() => window.__sanity.app.scene.media?.stats() ?? null);
  return { line, after };
};

const withPictures = await sweep();
console.log(`pictures  ${withPictures.line.replace('bench over ', '')}`);
const swept = withPictures.after;
console.log(`swept     ${cost(swept)} (running totals)`);

const sharpen = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const f = [...app.scene.files.values()]
    .filter((x) => x.node.media && x.node.media.w > 800)
    .sort((a, b) => b.node.media.w * b.node.media.h - a.node.media.w * a.node.media.h)[0];
  if (!f) return null;
  const before = app.scene.media.stats().decodes;
  const t0 = performance.now();
  app.cam.fit(f.node.x, f.node.y, f.node.x + f.node.w, f.node.y + f.node.h, 0.02);
  app.invalidate();
  const wanted = (f.node.w - 16) * app.cam.zoom;
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const held = app.scene.media.have(f.node.path);
    if (held && held.w >= wanted * 0.6) {
      return {
        path: f.node.path.split('/').pop(),
        ms: Math.round(performance.now() - t0),
        level: held.w,
        panel: Math.round(wanted),
        decodes: app.scene.media.stats().decodes - before,
      };
    }
  }
  return { path: f.node.path, ms: -1, level: 0, panel: Math.round(wanted), decodes: 0 };
});
if (sharpen) {
  console.log(
    `zoom in   ${sharpen.path} drawn at its panel's resolution after ${sharpen.ms} ms ` +
      `(${sharpen.level} for a ${sharpen.panel} pixel panel, ${sharpen.decodes} decode(s))`,
  );
}

await page.evaluate(() => {
  const scene = window.__sanity.app.scene;
  scene.media.dispose();
  scene.media = null;
  window.__sanity.app.invalidate();
});
const without = await page.evaluate(() => window.__sanity.bench(8));
console.log(`without   ${without.replace('bench over ', '')} (the same sweep with the picture cache detached)`);

await browser.close();

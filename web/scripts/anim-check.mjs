import { decodePng } from './png.mjs';
import { frameOnScreen, launch, loadApp, pixelDiff, settled } from './browser.mjs';

const VIEW = { width: 900, height: 600 };
const LOAD_FRAMES = 30;
const NOISE_FLOOR_SHARE_OF_FRAME = 0.0025;
const SHARE_OF_FILES_KEPT = 0.7;

const browser = await launch();
const page = await browser.newPage({ viewport: VIEW, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

await loadApp(page);

const moving = await page.evaluate(async (frames) => {
  const app = window.__sanity.app;
  const seen = [];
  for (let i = 0; i < frames; i++) {
    await new Promise((r) => requestAnimationFrame(r));
    seen.push(app.stats.settling);
  }
  return seen;
}, LOAD_FRAMES);
if (!moving.some((s) => s === true)) {
  fail(`nothing was settling in the first ${LOAD_FRAMES} frames after a load, so the load is a cut`);
} else {
  console.log(`ok    the load animation runs (${moving.filter(Boolean).length}/${LOAD_FRAMES} frames)`);
}

await settled(page);
const rest = await page.evaluate(() => window.__sanity.app.stats.settling);
if (rest !== false) fail('the animation never finished, which holds the frame rate at full tilt and hangs every check waiting on settling');
else console.log('ok    it finishes');

await frameOnScreen(page);
const still1 = await page.screenshot({ type: 'png' });
await page.waitForTimeout(300);
await frameOnScreen(page);
const still2 = await page.screenshot({ type: 'png' });
await page.waitForTimeout(300);
await frameOnScreen(page);
const still3 = await page.screenshot({ type: 'png' });
const noise = Math.max(
  pixelDiff(decodePng(still1), decodePng(still2)),
  pixelDiff(decodePng(still2), decodePng(still3)),
  pixelDiff(decodePng(still1), decodePng(still3)),
);
const noiseLimit = Math.max(noise * 2, NOISE_FLOOR_SHARE_OF_FRAME * VIEW.width * VIEW.height);
console.log(`sampling noise between two renders of the same scene: ${noise} pixels, slack ${noiseLimit}`);

const relaid = await page.evaluate(async (share) => {
  const app = window.__sanity.app;
  const source = app.lastSource;
  const kept = source.entries.slice(0, Math.floor(source.entries.length * share));
  await app.open({ ...source, entries: kept }, true);
  return { files: kept.length, settling: app.settling() };
}, SHARE_OF_FILES_KEPT);
console.log(`relaid out to ${relaid.files} files, settling ${relaid.settling}`);
if (!relaid.settling) fail('a relayout that moves every panel did not start an animation');

const during = [];
for (let i = 0; i < 4; i++) {
  await frameOnScreen(page);
  during.push(await page.screenshot({ type: 'png' }));
  await page.waitForTimeout(70);
}
await settled(page);
await frameOnScreen(page);
const done = await page.screenshot({ type: 'png' });

const toEnd = during.map((f) => pixelDiff(decodePng(f), decodePng(done)));
console.log(`distance to the settled picture: ${toEnd.join(' -> ')}`);

let converging = true;
for (let i = 1; i < toEnd.length; i++) {
  if (toEnd[i] > toEnd[i - 1] + noiseLimit) converging = false;
}
if (!converging) fail(`the relayout did not converge: ${toEnd.join(' -> ')}`);
else console.log('ok    every frame of a relayout is closer to the end than the last, up to the sampling noise');

if (toEnd[0] <= noiseLimit) {
  fail(`the first frame after a relayout was already the settled picture (${toEnd[0]} pixels)`);
} else {
  console.log(`ok    it moves on the way (${toEnd[0]} pixels to go at the start)`);
}

await browser.close();
console.log(failures === 0 ? '\npanels animate and come to rest' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

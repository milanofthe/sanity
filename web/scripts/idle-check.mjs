import { decodePng } from './png.mjs';
import { frameOnScreen, launch, loadApp, pixelDiff, settled } from './browser.mjs';

const IDLE_FRAMES = 120;
const MAX_FRAMES_SCHEDULED_WHILE_PARKING = 4;
const MAX_PIXELS_LOST_WHILE_SKIPPING = 540;
const DRAG_MOVES = 30;
const MIN_FRAMES_DRAWN_IN_DRAG = 20;
const FLASH_WINDOW_MS = 1500;
const REST_OF_MARK_WINDOW_MS = 4000;
const AFTER_WINDOW_MS = 1200;
const MIN_FLASH_FRAMES = 10;
const MAX_FLASH_FRAMES = 70;
const MIN_TICKS_KEEPING_TIME = 30;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const count = async (body) =>
  page.evaluate(async (src) => {
    const app = window.__sanity.app;
    app.drawn = 0;
    app.skipped = 0;
    // eslint-disable-next-line no-new-func
    await new Function('app', `return (async () => { ${src} })()`)(app);
    return { drawn: app.drawn, skipped: app.skipped };
  }, body);

const idle = await count(`
  for (let i = 0; i < ${IDLE_FRAMES}; i++) await new Promise((r) => requestAnimationFrame(r));
`);
console.log(`idle:    ${idle.drawn} drawn, ${idle.skipped} considered and skipped`);
if (idle.drawn > 0) fail(`${idle.drawn} frames drawn at an idle canvas`);
else console.log('ok    an idle canvas draws nothing');
if (idle.skipped > MAX_FRAMES_SCHEDULED_WHILE_PARKING) {
  fail(`${idle.skipped} frames were still scheduled at an idle canvas, a callback and a composite each`);
} else {
  console.log('ok    the loop parks instead of running to decide not to draw');
}

await frameOnScreen(page);
const a = await page.screenshot({ type: 'png' });
await page.waitForTimeout(700);
const b = await page.screenshot({ type: 'png' });
const drift = pixelDiff(decodePng(a), decodePng(b));
if (drift > MAX_PIXELS_LOST_WHILE_SKIPPING) fail(`a skipped canvas lost its picture (${drift} pixels), so the drawing buffer is not preserved`);
else console.log(`ok    it keeps its picture while skipping (${drift} pixels differ)`);

console.log('a real drag through the pointer handlers the app ships, which are what restart a parked loop');
await page.evaluate(() => {
  window.__sanity.app.drawn = 0;
  window.__sanity.app.skipped = 0;
});
const box = await page.locator('canvas').boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.down();
for (let i = 0; i < DRAG_MOVES; i++) {
  await page.mouse.move(box.x + box.width / 2 + i * 3, box.y + box.height / 2 + i);
  await page.waitForTimeout(16);
}
await page.mouse.up();
const panning = await page.evaluate(() => ({
  drawn: window.__sanity.app.drawn,
  skipped: window.__sanity.app.skipped,
}));
console.log(`drag:    ${panning.drawn} drawn over ${DRAG_MOVES} pointer moves`);
if (panning.drawn < MIN_FRAMES_DRAWN_IN_DRAG) fail(`a drag drew only ${panning.drawn} frames`);
else console.log('ok    a drag draws');

const warm = await page.evaluate(async ([flashMs, restMs, afterMs]) => {
  const app = window.__sanity.app;
  const f = app.scene.files.get([...app.scene.files.keys()][0]);
  const writeAsTheWatcherReportsIt = (path) => app.scene.changes.touch(path);
  writeAsTheWatcherReportsIt(f.node.path);
  app.invalidate();
  app.drawn = 0;
  app.skipped = 0;
  const t0 = performance.now();
  await new Promise((r) => setTimeout(r, flashMs));
  const flash = { drawn: app.drawn, ticked: app.skipped };
  await new Promise((r) => setTimeout(r, restMs));
  const done = { drawn: app.drawn, ticked: app.skipped, since: f.since };
  await new Promise((r) => setTimeout(r, afterMs));
  return {
    flash,
    done,
    after: { drawn: app.drawn - done.drawn, ticked: app.skipped - done.ticked },
    seconds: (performance.now() - t0) / 1000,
  };
}, [FLASH_WINDOW_MS, REST_OF_MARK_WINDOW_MS, AFTER_WINDOW_MS]);
console.log(
  `a change: ${warm.flash.drawn} frames drawn in the first ${FLASH_WINDOW_MS / 1000} s, ` +
    `${warm.done.drawn} by the end of the window, ` +
    `${warm.after.drawn} drawn and ${warm.after.ticked} ticked after it`,
);

if (warm.flash.drawn < MIN_FLASH_FRAMES) {
  fail(`the flash drew ${warm.flash.drawn} frames, which is not an animation`);
} else if (warm.flash.drawn > MAX_FLASH_FRAMES) {
  fail(`the flash drew ${warm.flash.drawn} frames in ${FLASH_WINDOW_MS / 1000} s, which is a glow drawn every frame rather than in steps`);
} else {
  console.log(`ok    the flash is animated, ${warm.flash.drawn} frames for it`);
}
if (warm.flash.ticked + warm.flash.drawn < MIN_TICKS_KEEPING_TIME) {
  fail('the loop is not keeping time, so a fade measured in seconds would freeze');
} else {
  console.log('ok    and the loop keeps time while the marks are held');
}
if (warm.after.drawn !== 0 || warm.after.ticked !== 0) {
  fail(
    `after the window the loop still ran: ${warm.after.drawn} drawn, ` +
      `${warm.after.ticked} ticked`,
  );
} else {
  console.log('ok    and stops completely once the change is over, so a background window costs nothing');
}

await browser.close();
console.log(failures === 0 ? '\nthe renderer draws on demand' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

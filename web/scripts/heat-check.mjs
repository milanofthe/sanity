import { decodePng } from './png.mjs';
import { openApp, pixelDiff, zoomForPanels } from './browser.mjs';

const { browser, page } = await openApp();
const visible = await zoomForPanels(page, 20, [6, 4.5, 3, 2, 1.4, 1]);
await page.waitForTimeout(700);
console.log(`${visible} panels in view`);

const before = await page.screenshot({ type: 'png' });
const touched = await page.evaluate(() => {
  const app = window.__sanity.app;
  const [vx0, vy0, vx1, vy1] = app.cam.visibleRect(0);
  const onScreen = [];
  for (const f of app.scene.files.values()) {
    const n = f.node;
    if (n.x > vx1 || n.y > vy1 || n.x + n.w < vx0 || n.y + n.h < vy0) continue;
    onScreen.push(n.path);
  }
  for (const path of onScreen) app.touch(path);
  let flashAtTouch = 0;
  for (const p of onScreen) flashAtTouch = Math.max(flashAtTouch, window.__sanity.flashAt(app.scene.files.get(p).since));
  return { paths: onScreen, count: onScreen.length, flash: flashAtTouch };
});
const afterWithinFlash = await page.screenshot({ type: 'png' });

const changed = pixelDiff(decodePng(before), decodePng(afterWithinFlash));
console.log(
  `touched ${touched.count} files at flash ${touched.flash.toFixed(2)}, ` +
    `${changed} pixels changed`,
);

let failures = 0;
if (!(touched.flash > 0.9)) {
  console.log(`FAIL  the flash reads ${touched.flash.toFixed(2)} at the moment of the change`);
  failures++;
} else if (changed < touched.count * 4) {
  console.log('FAIL  marking files as changed produced no visible difference');
  failures++;
} else {
  console.log(`ok    a change flashes its panel, ${Math.round(changed / touched.count)} pixels each`);
}

const clocks = await page.evaluate((paths) => {
  const app = window.__sanity.app;
  let fresh = 0;
  let youngest = Infinity;
  for (const p of paths) {
    const f = app.scene.files.get(p);
    if (window.__sanity.markAt(f.since) > 0) fresh++;
    youngest = Math.min(youngest, f.since);
  }
  return { fresh, youngest, recent: app.recentCount() };
}, touched.paths);
if (clocks.fresh === 0) {
  console.log('FAIL  touch started no change clock on any visible panel');
  failures++;
} else {
  console.log(
    `ok    ${clocks.fresh} visible panels just changed, youngest ${clocks.youngest.toFixed(2)} s`,
  );
}

const shape = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const read = () => {
    let flash = 0;
    let mark = 0;
    for (const f of app.scene.files.values()) {
      flash = Math.max(flash, window.__sanity.flashAt(f.since));
      mark = Math.max(mark, window.__sanity.markAt(f.since));
    }
    return { flash, mark };
  };
  const now = read();
  await new Promise((r) => setTimeout(r, 600));
  const soon = read();
  await new Promise((r) => setTimeout(r, 2400));
  const later = read();
  return { now, soon, later };
});
console.log(
  `by now flash ${shape.now.flash.toFixed(2)}, after 0.6 s ${shape.soon.flash.toFixed(2)}; ` +
    `marks ${shape.now.mark.toFixed(2)} -> ${shape.soon.mark.toFixed(2)} -> ${shape.later.mark.toFixed(2)}`,
);
if (shape.soon.flash !== 0) {
  console.log(`FAIL  the flash is still ${shape.soon.flash.toFixed(2)} after 0.6 s, which is a glow`);
  failures++;
} else if (!(shape.soon.mark > 0.5)) {
  console.log('FAIL  the line marks went with the flash, so nothing says which lines changed');
  failures++;
} else if (shape.later.mark !== 0) {
  console.log(`FAIL  the marks are still ${shape.later.mark.toFixed(2)} after 3 s, which is a glow`);
  failures++;
} else {
  console.log('ok    the flash is brief, the marks outlast it, and both end');
}

await browser.close();
console.log(failures === 0 ? '\nchange visualisation works' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

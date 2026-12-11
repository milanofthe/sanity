import { canvasBox, frameOnScreen, ink, launch, openDemo, settled } from './browser.mjs';

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await openDemo(page, 'pathsim');
await settled(page);
await frameOnScreen(page);

let failures = 0;
const fail = (m) => {
  console.log(`FAIL  ${m}`);
  failures++;
};

const drawn = async () => {
  const box = await canvasBox(page);
  return (await ink(page, { x: box.x, y: box.y + 40, width: box.w, height: box.h - 60 })).ink;
};

const before = await drawn();
console.log(`before: ${(before * 100).toFixed(1)}% of the canvas drawn`);
if (before < 0.1) fail('nothing on the canvas to begin with');

const lost = await page.evaluate(() => {
  const gl = document.querySelector('canvas').getContext('webgl2');
  const ext = gl.getExtension('WEBGL_lose_context');
  if (!ext) return null;
  window.__restoreHandleTakenBeforeLoss = ext;
  ext.loseContext();
  return new Promise((r) => setTimeout(() => r(window.__sanity.app.contextLost), 300));
});
if (lost === null) {
  console.log('WEBGL_lose_context is not available here, nothing to check');
  await browser.close();
  process.exit(0);
}
if (!lost) fail('the app did not notice the context going away');
const said = await page.evaluate(() => document.querySelector('footer')?.textContent ?? '');
if (!said.includes('context lost')) fail('the status bar says nothing about the lost context');
else console.log('ok    the status bar says the context is gone');

// Only a cancelled loss is restored: https://registry.khronos.org/webgl/specs/latest/1.0/#5.15.2
await page.evaluate(() => window.__restoreHandleTakenBeforeLoss.restoreContext());
await page.waitForTimeout(2500);
await settled(page);
await frameOnScreen(page);
const after = await drawn();
const back = await page.evaluate(() => ({
  lost: window.__sanity.app.contextLost,
  files: window.__sanity.app.stats.files,
  quads: window.__sanity.app.stats.quads,
}));
console.log(
  `after:  ${(after * 100).toFixed(1)}% drawn, ${back.files} files, ${back.quads} quads`,
);
if (back.lost) fail('the app still thinks the context is gone');
if (after < before * 0.6) {
  fail(`the canvas did not come back: ${(before * 100).toFixed(1)}% before, ${(after * 100).toFixed(1)}% after`);
} else {
  console.log('ok    the scene is rebuilt after the context comes back');
}

await browser.close();
console.log(failures === 0 ? '\nthe canvas comes back after WEBGL_lose_context takes the context away, as after a GPU reset' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

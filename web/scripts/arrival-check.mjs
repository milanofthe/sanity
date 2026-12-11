import { base, launch, settled } from './browser.mjs';

const LACKING_SHARE = 0.05;

let failures = 0;
const report = (ok, text) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  if (!ok) failures++;
};

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await page.goto(`${base}/?demo=pathsim`, { waitUntil: 'commit' });
await page.waitForFunction(() => window.__sanity?.app?.scene, null, { timeout: 60000 });

const frames = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const out = [];
  const t0 = performance.now();
  while (performance.now() - t0 < 6000) {
    await new Promise((r) => requestAnimationFrame(r));
    const a = app.scene?.arrival;
    if (a) out.push({ ...a });
    if (out.length > 30 && !app.settling()) break;
  }
  return out;
});
await settled(page);
await browser.close();

const shown = frames.reduce((s, f) => s + f.shown, 0);
const lacking = frames.reduce((s, f) => s + f.lacking, 0);
const share = shown ? lacking / shown : 0;
report(
  shown > 0 && share <= LACKING_SHARE,
  `${shown} panels arrived, ${lacking} of them without the detail of this zoom or their picture `
    + `(${(share * 100).toFixed(1)}%, at most ${LACKING_SHARE * 100}% may come in after ARRIVAL_WAIT_S in scene.ts)`,
);
const first = frames.findIndex((f) => f.shown > 0);
const boxes = frames.slice(0, first < 0 ? frames.length : first).filter((f) => f.dirs > 0);
report(boxes.length === 0, `${boxes.length} frames drew directories as empty boxes before any panel in them`);

console.log(failures === 0
  ? '\npanels arrive with what they show, directories with their panels'
  : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

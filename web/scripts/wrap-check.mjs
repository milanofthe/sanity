import { launch, loadApp, settled } from './browser.mjs';

const browser = await launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);
await page.waitForTimeout(1200);

const stats = await page.evaluate(() => {
  const scene = window.__sanity.app.scene;
  let panels = 0;
  let lines = 0;
  let wrapped = 0;
  let chars = 0;
  let lost = 0;
  let overflowing = 0;

  for (const f of scene.files.values()) {
    if (f.node.stub) continue;
    panels++;
    const g = f.node.geom;
    const capacity = g.columns * g.linesPerColumn;
    if (f.rows[f.data.lineCount] > capacity) overflowing++;
    for (let i = 0; i < f.data.lineCount; i++) {
      const width = f.data.lineCols[i];
      lines++;
      chars += width;
      if (Math.ceil(width / g.cols) > 1) wrapped++;
      const firstRowPastCapacityIsNotDrawn = f.rows[i] >= capacity;
      if (firstRowPastCapacityIsNotDrawn) lost += width;
    }
  }
  return { panels, lines, wrapped, chars, lost, overflowing };
});

const wrappedPct = ((stats.wrapped / stats.lines) * 100).toFixed(2);
const lostPct = ((stats.lost / stats.chars) * 100).toFixed(4);
console.log(
  `${stats.panels} panels, ${stats.lines.toLocaleString('en-US')} lines, ` +
  `${wrappedPct}% wrapped`,
);
console.log(`characters with nowhere to go: ${lostPct}% (${stats.lost})`);

let failures = 0;
if (stats.overflowing !== 0) {
  console.log(`FAIL  ${stats.overflowing} panels are too short for their wrapped rows`);
  failures++;
} else {
  console.log('ok    every panel holds all of its rows');
}
if (stats.lost !== 0) {
  console.log(`FAIL  ${lostPct}% of characters are not drawn anywhere, because their line starts past its panel's rows`);
  failures++;
} else {
  console.log('ok    no text is lost');
}
if (stats.wrapped === 0) {
  console.log('FAIL  nothing wrapped, so this run tested nothing');
  failures++;
}

await browser.close();
console.log(failures === 0 ? '\nall source text has a row' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

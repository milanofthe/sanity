import { launch, loadApp, settled, zoomForPanels } from './browser.mjs';
import { decodePng } from './png.mjs';

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);
await page.waitForTimeout(600);

const visible = await zoomForPanels(page, 20);
await page.evaluate(() => {
  const c = window.__sanity.app.cam;
  c.x = Math.round(c.x);
  c.y = Math.round(c.y);
});
await page.waitForTimeout(400);
console.log(`${visible} panels in view`);

let failures = 0;

const between = (a, b, c) => (a < b && b < c) || (c < b && b < a);

async function edgeStats() {
  const png = decodePng(await page.screenshot({ type: 'png' }));
  const { width, height, data } = png;
  let edges = 0;
  let blended = 0;

  for (const frac of [0.25, 0.4, 0.55, 0.7, 0.85]) {
    const y = Math.floor(height * frac);
    for (let x = 1; x < width - 1; x++) {
      const o = (y * width + x) * 4;
      const p = o - 4;
      const n = o + 4;
      const step =
        Math.abs(data[o] - data[p]) +
        Math.abs(data[o + 1] - data[p + 1]) +
        Math.abs(data[o + 2] - data[p + 2]);
      if (step > 24) edges++;
      const strictlyBetweenNeighboursInEveryChannel =
        between(data[p], data[o], data[n]) &&
        between(data[p + 1], data[o + 1], data[n + 1]) &&
        between(data[p + 2], data[o + 2], data[n + 2]);
      const spread =
        Math.abs(data[p] - data[n]) +
        Math.abs(data[p + 1] - data[n + 1]) +
        Math.abs(data[p + 2] - data[n + 2]);
      if (strictlyBetweenNeighboursInEveryChannel && spread > 40) blended++;
    }
  }
  return { edges, blended };
}

const samples = [];
for (const dx of [0, 0.25, 0.5, 0.75]) {
  await page.evaluate((d) => {
    const c = window.__sanity.app.cam;
    c.x = Math.round(c.x) + d / c.zoom;
  }, dx);
  await page.waitForTimeout(250);
  samples.push(await edgeStats());
}

const edges = samples.map((s) => s.edges);
const blended = samples.map((s) => s.blended);
console.log(`edges sampled:       ${edges.join(' / ')}`);
console.log(`blended edge pixels: ${blended.join(' / ')}`);

if (Math.min(...edges) < 20) {
  console.log('FAIL  too few edges sampled for the result to mean anything, so a run with nothing to look at would pass');
  failures++;
}
const spread = Math.max(...blended) - Math.min(...blended);
const varyLimit = Math.max(8, 0.15 * Math.max(...blended));
if (spread > varyLimit) {
  console.log(
    `FAIL  blending changes by ${spread} across subpixel pans, over the ` +
      `${varyLimit.toFixed(0)} allowed: an edge is moving with the camera`,
  );
  failures++;
} else {
  console.log(`ok    blending is constant under subpixel panning (spread ${spread})`);
}

const limit = Number(process.env.SANITY_BLEND_LIMIT ?? 400);
if (Math.max(...blended) > limit) {
  console.log(`FAIL  ${Math.max(...blended)} blended edge pixels, over the ${limit} allowed, so rectangle edges are blended rather than snapped`);
  failures++;
} else {
  console.log('ok    no rectangle edge is being blended');
}

await browser.close();
console.log(failures === 0 ? '\nborders snap to the pixel grid and do not shimmer under subpixel panning' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

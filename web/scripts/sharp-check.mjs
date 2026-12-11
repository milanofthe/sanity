import { decodePng } from './png.mjs';
import { frameOnScreen, launch, loadApp, settled } from './browser.mjs';

function rmsVerticalStep({ width, height, data }, top = 0, bottom = height) {
  let sum = 0;
  let n = 0;
  for (let y = top; y < bottom - 1; y++) {
    for (let x = 0; x < width; x++) {
      const a = (y * width + x) * 4;
      const b = ((y + 1) * width + x) * 4;
      const dr = data[a] - data[b];
      const dg = data[a + 1] - data[b + 1];
      const db = data[a + 2] - data[b + 2];
      sum += dr * dr + dg * dg + db * db;
      n++;
    }
  }
  return Math.sqrt(sum / Math.max(1, n));
}

const column = (values) => ({
  width: 1,
  height: values.length,
  data: Uint8Array.from(values.flatMap((v) => [v, v, v, 255])),
});
if (!(rmsVerticalStep(column([0, 0, 90, 90])) > rmsVerticalStep(column([0, 30, 60, 90])))) {
  throw new Error('the measure has to tell one step from the same step spread over three pixels by bilinear filtering');
}

const verticalContrast = (png) => {
  const image = decodePng(png);
  return rmsVerticalStep(image, Math.round(image.height * 0.1), Math.round(image.height * 0.9));
};

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);

let failures = 0;
const results = [];
for (const ppl of [0.9, 1.2, 1.5, 1.8, 3.2]) {
  await page.evaluate((p) => window.__sanity.zoomTo(p / 14), ppl);
  await settled(page);

  await page.evaluate(() => (window.__sanity.app.scene.sharpen = false));
  await frameOnScreen(page);
  const soft = verticalContrast(await page.screenshot({ type: 'png' }));

  await page.evaluate(() => (window.__sanity.app.scene.sharpen = true));
  await frameOnScreen(page);
  const sharp = verticalContrast(await page.screenshot({ type: 'png' }));

  const gain = sharp / Math.max(1e-6, soft);
  results.push({ ppl, soft, sharp, gain });
  console.log(
    `${String(ppl).padStart(4)} px/line  vertical contrast ${soft.toFixed(2)} bilinear, ` +
      `${sharp.toFixed(2)} sharpened, ${gain.toFixed(2)}x`,
  );
}

const inUse = results.filter((r) => r.ppl <= 1.8);
let growing = true;
for (let i = 1; i < inUse.length; i++) {
  if (inUse[i].gain < inUse[i - 1].gain - 0.03) growing = false;
}
if (!growing) {
  console.log(`FAIL  the gain does not track the magnification: ${inUse.map((r) => r.gain.toFixed(2)).join(' -> ')}`);
  failures++;
} else {
  console.log(`ok    the gain grows with the magnification of the overview texture through the hand-over band (${inUse.map((r) => r.gain.toFixed(2)).join(' -> ')})`);
}

const top = inUse[inUse.length - 1];
if (top.gain < 1.25) {
  console.log(`FAIL  only ${top.gain.toFixed(2)}x at ${top.ppl} px/line, where the texture is most stretched`);
  failures++;
} else {
  console.log(`ok    ${top.gain.toFixed(2)}x at ${top.ppl} px/line, the worst the texture is stretched in use`);
}

const gone = results.find((r) => r.ppl === 3.2);
if (gone && Math.abs(gone.gain - 1) > 0.05) {
  console.log(
    `FAIL  ${gone.gain.toFixed(2)}x at 3.2 px/line, where the texture is not drawn at all: ` +
      `the measurement is not measuring the texture`,
  );
  failures++;
} else if (gone) {
  console.log('ok    no effect where the texture has handed over, so it is the texture being measured');
}

await browser.close();
console.log(failures === 0 ? '\nthe overview texture is sharpened, not smeared vertically' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

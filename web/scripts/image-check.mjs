import { readFileSync, rmSync } from 'node:fs';
import { decodePng } from './png.mjs';
import { launch, loadApp, settled } from './browser.mjs';

const BOX_W = 3840;
const BOX_H = 2160;
const MIN_COLOURS_OF_A_RENDER = 40;
const MIN_SHARE_NOT_BACKGROUND = 0.2;
const MIN_DETAIL_GAIN_OVER_SCREEN = 1.5;
const EXPORT_TIMEOUT_MS = 180000;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const view = () =>
  page.evaluate(() => ({
    cam: { x: window.__sanity.app.cam.x, y: window.__sanity.app.cam.y, zoom: window.__sanity.app.cam.zoom },
    canvas: [document.querySelector('canvas').width, document.querySelector('canvas').height],
    vw: window.__sanity.app.cam.vw,
    dpr: window.__sanity.app.cam.dpr,
    pxPerLine: window.__sanity.app.stats.pxPerLine,
  }));

const before = await view();

const render = (region, width, height) =>
  page.evaluate(
    async ([region, width, height]) => {
      const app = window.__sanity.app;
      let pxPerLineOfTheExportBeforeGiveBack = null;
      const giveBack = app.giveBack;
      app.giveBack = function (keep) {
        pxPerLineOfTheExportBeforeGiveBack = app.scene.stats.pxPerLine;
        return giveBack.call(this, keep);
      };
      const t0 = performance.now();
      const blob = await app.renderToBlob({ width, height, region }).finally(() => {
        app.giveBack = giveBack;
      });
      const ms = Math.round(performance.now() - t0);
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const { data } = g.getImageData(0, 0, bmp.width, bmp.height);
      const PRIME_SAMPLE_STRIDE = 97;
      const seen = new Map();
      let n = 0;
      for (let i = 0; i < data.length; i += 4 * PRIME_SAMPLE_STRIDE) {
        const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        seen.set(key, (seen.get(key) ?? 0) + 1);
        n++;
      }
      let top = 0;
      let commonestColourAsBackground = 0;
      for (const [key, c] of seen) {
        if (c > top) {
          top = c;
          commonestColourAsBackground = key;
        }
      }

      const backgroundBandsAtEdge = (px, py, dx, dy, steps) => {
        let bands = 0;
        for (let b = 0; b < steps; b++) {
          let flat = true;
          for (let i = 0; i < (dx === 0 ? bmp.width : bmp.height) && flat; i += 3) {
            const x = dx === 0 ? i : px + dx * b;
            const y = dx === 0 ? py + dy * b : i;
            const o = (y * bmp.width + x) * 4;
            const key = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
            if (key !== commonestColourAsBackground) flat = false;
          }
          if (!flat) break;
          bands++;
        }
        return bands;
      };
      const PAD_BANDS_SCANNED = 64;
      const pad = {
        left: backgroundBandsAtEdge(0, 0, 1, 0, PAD_BANDS_SCANNED),
        right: backgroundBandsAtEdge(bmp.width - 1, 0, -1, 0, PAD_BANDS_SCANNED),
        top: backgroundBandsAtEdge(0, 0, 0, 1, PAD_BANDS_SCANNED),
        bottom: backgroundBandsAtEdge(0, bmp.height - 1, 0, -1, PAD_BANDS_SCANNED),
      };
      return {
        bytes: blob.size,
        width: bmp.width,
        height: bmp.height,
        colours: seen.size,
        drawnFrac: 1 - top / n,
        pad,
        ms,
        pxPerLine: pxPerLineOfTheExportBeforeGiveBack,
      };
    },
    [region, width, height],
  );

const bounds = await page.evaluate(() => {
  const [x0, y0, x1, y1] = window.__sanity.app.layout.bounds;
  return { w: x1 - x0, h: y1 - y0 };
});

const whole = await render('project', BOX_W, BOX_H);
console.log(
  `project  ${whole.width}x${whole.height} · ${(whole.bytes / 1048576).toFixed(1)} MB · ` +
    `${whole.colours} colours · ${(whole.drawnFrac * 100).toFixed(0)}% not background · ` +
    `padding ${whole.pad.left}/${whole.pad.right}/${whole.pad.top}/${whole.pad.bottom} px · ${whole.ms} ms`,
);
if (whole.width > BOX_W || whole.height > BOX_H) {
  fail(`the image is ${whole.width}x${whole.height}, which is outside the ${BOX_W}x${BOX_H} box`);
}
if (whole.width !== BOX_W && whole.height !== BOX_H) {
  fail(`the image is ${whole.width}x${whole.height}, so it fills neither side of the box`);
}
const want = bounds.w / bounds.h;
const got = whole.width / whole.height;
const aspectErrorOfWholePixels = 1 / Math.min(whole.width, whole.height);
if (Math.abs(want - got) / want > aspectErrorOfWholePixels) {
  fail(`the image is ${got.toFixed(3)} wide for one high where the project is ${want.toFixed(3)}`);
}
const padded = Object.entries(whole.pad).filter(([, v]) => v > 0);
if (padded.length > 0) {
  fail(`the image has background padding: ${padded.map(([k, v]) => `${v} px ${k}`).join(', ')}`);
}
if (whole.colours < MIN_COLOURS_OF_A_RENDER) fail(`only ${whole.colours} colours in the image, so it is not a render`);
if (whole.drawnFrac < MIN_SHARE_NOT_BACKGROUND) {
  fail(`${((1 - whole.drawnFrac) * 100).toFixed(0)}% of the image is one flat colour, so nothing was drawn`);
}

await settled(page);
const after = await view();
const same = (a, b) => Math.abs(a - b) < 1e-6;
if (!same(before.cam.zoom, after.cam.zoom) || !same(before.cam.x, after.cam.x)) {
  fail(`the camera moved: ${JSON.stringify(before.cam)} became ${JSON.stringify(after.cam)}`);
}
if (String(before.canvas) !== String(after.canvas) || before.dpr !== after.dpr) {
  fail(`the canvas came back as ${after.canvas} at dpr ${after.dpr}, was ${before.canvas} at ${before.dpr}`);
}
if (!same(before.pxPerLine, after.pxPerLine)) {
  fail(`the window is drawing at ${after.pxPerLine} px/line, was ${before.pxPerLine}`);
}
const draws = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const n = app.drawn;
  app.cam.zoom *= 1.05;
  app.invalidate();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return app.drawn - n;
});
if (draws === 0) fail('the render loop did not come back after the export');
if (whole.pxPerLine <= after.pxPerLine * MIN_DETAIL_GAIN_OVER_SCREEN) {
  fail(
    `the image draws at ${whole.pxPerLine.toFixed(2)} px/line against ` +
      `${after.pxPerLine.toFixed(2)} on screen, so it is a screenshot, not a render`,
  );
}
console.log(
  `window   ${after.canvas.join('x')} at dpr ${after.dpr} · ` +
    `${after.pxPerLine.toFixed(2)} px/line on screen against ` +
    `${whole.pxPerLine.toFixed(2)} in the image · ${draws} frame(s) after`,
);

await settled(page);
await page.locator('canvas').click({ button: 'right', position: { x: 600, y: 400 } });
await page.waitForTimeout(250);
const [download] = await Promise.all([
  page.waitForEvent('download', { timeout: EXPORT_TIMEOUT_MS }),
  page.locator('.item:has-text("Save whole project")').click(),
]);
const to = '/tmp/sanity-image-check.png';
await download.saveAs(to);
const bytes = readFileSync(to);
const png = decodePng(bytes);
console.log(
  `download ${download.suggestedFilename()} · ${png.width}x${png.height} · ` +
    `${(bytes.length / 1048576).toFixed(1)} MB`,
);
if (!/\.png$/.test(download.suggestedFilename())) {
  fail(`the download is called ${download.suggestedFilename()}`);
}
if (png.width !== whole.width || png.height !== whole.height) {
  fail(
    `the downloaded file is ${png.width}x${png.height} where the render was ` +
      `${whole.width}x${whole.height}`,
  );
}
rmSync(to, { force: true });

await browser.close();
console.log(failures === 0 ? '\nthe export is a 4K picture of the project' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

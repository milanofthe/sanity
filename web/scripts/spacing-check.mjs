import { decodePng } from './png.mjs';
import { canvasBox, frameOnScreen, launch, openDemo, settled } from './browser.mjs';

const ZOOMS = [9.1, 11.7, 13.3, 15.5, 18.2, 21.9];
const RUN_LENGTH = 40;
const exactAtlasPhases = (page) => page.evaluate(() => [...window.__sanity.app.scene.atlas.exact.values()].at(-1).phases);

const browser = await launch();
let failures = 0;

for (const dpr of [1, 2]) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 700 }, deviceScaleFactor: dpr });
  await openDemo(page, 'pathsim');
  await settled(page);

  const sds = [];
  for (const ppl of ZOOMS) {
    const info = await page.evaluate(async ([v, run]) => {
      const app = window.__sanity.app;
      window.__sanity.zoomTo(v / 14);
      const runOfHashes = new RegExp(`^#{${run},}`);
      for (const f of app.scene.files.values()) {
        if (f.node.stub || f.node.media || f.node.geom.cols < run + 4) continue;
        for (let line = 0; line < Math.min(f.data.lineCount, run); line++) {
          const t = app.scene.text.lineText(f.node.path, line);
          if (!t || !runOfHashes.test(t)) continue;
          const r = app.scene.lineRect(f.node.path, line);
          app.cam.x = r[0] + 150;
          app.cam.y = r[1] + 7;
          const framesUntilExactAtlasDrawn = 4;
          for (let i = 0; i < framesUntilExactAtlasDrawn; i++) {
            app.invalidate();
            await new Promise((q) => requestAnimationFrame(() => requestAnimationFrame(q)));
          }
          const [sx, sy] = app.cam.worldToScreen(r[0], r[1]);
          return { sx, sy, adv: 7 * app.cam.zoom, lh: 14 * app.cam.zoom, skip: f.node.geom.numberCols };
        }
      }
      return null;
    }, [ppl, RUN_LENGTH]);
    if (!info) {
      console.log(`FAIL  dpr ${dpr}: no line of ${RUN_LENGTH} '#' to measure on`);
      failures++;
      break;
    }
    await frameOnScreen(page);
    const box = await canvasBox(page);
    const png = decodePng(await page.screenshot({
      clip: { x: box.x + info.sx, y: box.y + info.sy, width: info.adv * (info.skip + RUN_LENGTH), height: info.lh },
    }));

    const inkPerColumn = new Float64Array(png.width);
    let bg = 255;
    for (let x = 0; x < png.width; x++) {
      for (let y = 0; y < png.height; y++) {
        const i = (y * png.width + x) * 4;
        const l = 0.2126 * png.data[i] + 0.7152 * png.data[i + 1] + 0.0722 * png.data[i + 2];
        bg = Math.min(bg, l);
        inkPerColumn[x] += l;
      }
    }
    for (let x = 0; x < png.width; x++) inkPerColumn[x] = Math.max(0, inkPerColumn[x] - bg * png.height);

    const advPx = info.adv * dpr;
    let cs = 0;
    let sn = 0;
    for (let x = 0; x < png.width; x++) {
      const a = 2 * Math.PI * (x / advPx);
      cs += inkPerColumn[x] * Math.cos(a);
      sn += inkPerColumn[x] * Math.sin(a);
    }
    const inkCentreInCellAsCircularMean = ((Math.atan2(sn, cs) / (2 * Math.PI)) * advPx + advPx) % advPx;
    const cents = [];
    const pastLineNumbers = info.skip + 1;
    for (let k = pastLineNumbers; k < info.skip + RUN_LENGTH - 2; k++) {
      const c = k * advPx + inkCentreInCellAsCircularMean;
      let s = 0;
      let sx = 0;
      for (let x = Math.ceil(c - advPx / 2); x < c + advPx / 2; x++) {
        s += inkPerColumn[x];
        sx += inkPerColumn[x] * x;
      }
      if (s > 0) cents.push(sx / s);
    }
    const gaps = cents.slice(1).map((c, i) => c - cents[i]);
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    sds.push(Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length));
  }
  if (sds.length === 0) {
    await page.close();
    continue;
  }
  const phases = await exactAtlasPhases(page);
  await page.close();
  const onePhaseStep = 1 / phases;

  const mean = sds.reduce((a, b) => a + b, 0) / sds.length;
  console.log(
    `dpr ${dpr}  gaps deviate by ${sds.map((v) => v.toFixed(2)).join(', ')} px` +
      ` at ${ZOOMS.join(', ')} px/line, mean ${mean.toFixed(2)}`,
  );
  if (mean > onePhaseStep) {
    console.log(
      `FAIL  dpr ${dpr}: mean ${mean.toFixed(2)} px, over ${onePhaseStep} px, the step of the ${phases} subpixel phases ` +
        'within which each glyph is placed, so glyphs are snapped to whole pixels one by one',
    );
    failures++;
  }
}

await browser.close();
console.log(failures === 0 ? '\nletters are evenly spaced' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

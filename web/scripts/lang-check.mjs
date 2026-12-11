import { decodePng } from './png.mjs';
import { canvasBox, frameOnScreen, launch, loadApp, settled } from './browser.mjs';

const PANEL_BORDER_INSET_PX = 2;
const MIN_SAMPLED_PANEL_PX = 14;
const BACKGROUND_LUMINANCE_STEPS = 64;
const INK_FROM_BACKGROUND = 0.04;
const MIN_FAMILY_RATIO = 4;
const MIN_GAIN_OVER_HIGHLIGHTING = 2.5;
const MIN_STRUCTURE_KEPT = 0.8;
const MAX_EXPOSURE_STEP = 0.03;
const SAME_REGION_CHROMA = 0.05;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);

const box = await canvasBox(page);
const rects = await page.evaluate(
  ([bx, by, inset, minPx]) => {
    const app = window.__sanity.app;
    app.fit(0);
    app.invalidate();
    const out = [];
    const dpr = app.cam.dpr;
    for (const f of app.scene.files.values()) {
      if (f.node.stub) continue;
      const [sx, sy] = app.cam.worldToScreen(f.node.x, f.node.y);
      const w = f.node.w * app.cam.zoom;
      const h = f.node.h * app.cam.zoom;
      if (w < minPx || h < minPx) continue;
      if (sx < 0 || sy < 0 || sx + w > app.cam.vw || sy + h > app.cam.vh) continue;
      out.push({
        family: f.family,
        x: Math.round((bx + sx) * dpr) + inset,
        y: Math.round((by + sy) * dpr) + inset,
        w: Math.round(w * dpr) - 2 * inset,
        h: Math.round(h * dpr) - 2 * inset,
      });
    }
    return out;
  },
  [box.x, box.y, PANEL_BORDER_INSET_PX, MIN_SAMPLED_PANEL_PX],
);
await settled(page);

function inkChromaPerPanel(png) {
  const { width, data } = decodePng(png);
  const panels = [];
  const lumAt = (o) => 0.2126 * data[o] / 255 + 0.7152 * data[o + 1] / 255 + 0.0722 * data[o + 2] / 255;
  for (const r of rects) {
    const steps = BACKGROUND_LUMINANCE_STEPS;
    const hist = new Uint32Array(steps);
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) hist[Math.min(steps - 1, (lumAt((y * width + x) * 4) * steps) | 0)]++;
    }
    let mode = 0;
    for (let i = 1; i < steps; i++) if (hist[i] > hist[mode]) mode = i;
    const background = (mode + 0.5) / steps;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let si = 0;
    let ni = 0;
    let sl = 0;
    let sll = 0;
    let n = 0;
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) {
        const o = (y * width + x) * 4;
        const l = lumAt(o);
        sl += l;
        sll += l * l;
        n++;
        if (Math.abs(l - background) < INK_FROM_BACKGROUND) continue;
        sr += data[o] / 255;
        sg += data[o + 1] / 255;
        sb += data[o + 2] / 255;
        si += l;
        ni++;
      }
    }
    if (n < 40 || ni < 20) continue;
    const mean = sl / n;
    const perUnitLuminance = 1 / Math.max(1e-4, si / ni);
    panels.push({
      family: r.family,
      chroma: [(sr / ni) * perUnitLuminance, (sg / ni) * perUnitLuminance, (sb / ni) * perUnitLuminance],
      lum: mean,
      sd: Math.sqrt(Math.max(0, sll / n - mean * mean)),
    });
  }
  return panels;
}

function separation(panels) {
  let between = 0;
  let nb = 0;
  let within = 0;
  let nw = 0;
  for (let i = 0; i < panels.length; i++) {
    for (let j = i + 1; j < panels.length; j++) {
      const a = panels[i].chroma;
      const b = panels[j].chroma;
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (panels[i].family === panels[j].family) {
        within += d;
        nw++;
      } else {
        between += d;
        nb++;
      }
    }
  }
  return {
    between: between / Math.max(1, nb),
    within: within / Math.max(1, nw),
    pairs: nb,
    samePairs: nw,
  };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

const runs = {};
for (const on of [false, true]) {
  await page.evaluate((v) => (window.__sanity.app.scene.tintLanguages = v), on);
  await frameOnScreen(page);
  const panels = inkChromaPerPanel(await page.screenshot({ type: 'png' }));
  const sep = separation(panels);
  runs[on ? 'tinted' : 'plain'] = {
    panels: panels.length,
    families: new Set(panels.map((p) => p.family)).size,
    ...sep,
    ratio: sep.between / Math.max(1e-6, sep.within),
    structure: mean(panels.map((p) => p.sd)),
    lum: mean(panels.map((p) => p.lum)),
  };
}

for (const [name, r] of Object.entries(runs)) {
  console.log(
    `${name.padEnd(6)}  ${r.panels} panels in ${r.families} families  chroma: ` +
      `${r.between.toFixed(4)} between families, ${r.within.toFixed(4)} within one, ` +
      `ratio ${r.ratio.toFixed(2)}  within-panel structure ${r.structure.toFixed(4)}  ` +
      `mean luminance ${r.lum.toFixed(4)}`,
  );
}

let failures = 0;
const { plain, tinted } = runs;

if (plain.families < 3 || plain.pairs < 20 || plain.samePairs < 20) {
  console.log(
    `FAIL  only ${plain.families} families over ${plain.pairs} pairs on screen: ` +
      'there is nothing here to tell apart',
  );
  failures++;
} else {
  console.log(`ok    ${plain.pairs} cross-family pairs from ${plain.families} families to compare`);
}

if (tinted.ratio < MIN_FAMILY_RATIO) {
  console.log(
    `FAIL  tinted ratio is only ${tinted.ratio.toFixed(2)}: the families do not separate`,
  );
  failures++;
} else if (tinted.ratio < MIN_GAIN_OVER_HIGHLIGHTING * plain.ratio) {
  console.log(
    `FAIL  tinted ratio ${tinted.ratio.toFixed(2)} is less than ${MIN_GAIN_OVER_HIGHLIGHTING} times the ` +
      `untinted ${plain.ratio.toFixed(2)}: the tint adds little to what highlighting leaks`,
  );
  failures++;
} else {
  console.log(
    `ok    tinted ratio ${tinted.ratio.toFixed(2)}, up from ${plain.ratio.toFixed(2)}: ` +
      'a panel\'s colour says which family it is',
  );
}

const kept = tinted.structure / Math.max(1e-6, plain.structure);
if (kept < MIN_STRUCTURE_KEPT) {
  console.log(
    `FAIL  within-panel structure fell to ${(kept * 100).toFixed(0)} percent ` +
      `(${plain.structure.toFixed(4)} to ${tinted.structure.toFixed(4)}): the tint is flattening the texture`,
  );
  failures++;
} else {
  console.log(`ok    ${(kept * 100).toFixed(0)} percent of the within-panel structure survives the tint, so it is not a flat quad per file`);
}

const step = Math.abs(tinted.lum - plain.lum);
if (step > MAX_EXPOSURE_STEP) {
  console.log(
    `FAIL  mean luminance moves by ${step.toFixed(4)} ` +
      `(${plain.lum.toFixed(4)} to ${tinted.lum.toFixed(4)}): the tint changes the exposure`,
  );
  failures++;
} else {
  console.log(`ok    mean luminance moves by ${step.toFixed(4)}, so the canvas keeps its exposure and does not flash at the hand-over`);
}

console.log('\nseparation per theme, whose data hues decide it');
for (const theme of ['sanity', 'mariana', 'monokai', 'breakers']) {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
    window.__sanity.app.refreshTheme();
  }, theme);
  await settled(page);
  await frameOnScreen(page);
  const panels = inkChromaPerPanel(await page.screenshot({ type: 'png' }));
  const sep = separation(panels);
  const ratio = sep.between / Math.max(1e-6, sep.within);

  const byFamily = new Map();
  for (const p of panels) {
    if (!byFamily.has(p.family)) byFamily.set(p.family, []);
    byFamily.get(p.family).push(p.chroma);
  }
  const means = [...byFamily.entries()].map(([f, cs]) => [
    f,
    [0, 1, 2].map((i) => cs.reduce((a, c) => a + c[i], 0) / cs.length),
  ]);
  let close = 0;
  let pairs = 0;
  for (let i = 0; i < means.length; i++) {
    for (let j = i + 1; j < means.length; j++) {
      const [a, b] = [means[i][1], means[j][1]];
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < SAME_REGION_CHROMA) close++;
      pairs++;
    }
  }
  const verdict = ratio >= MIN_FAMILY_RATIO ? 'ok  ' : 'FAIL';
  if (ratio < MIN_FAMILY_RATIO) failures++;
  console.log(
    `${verdict}  ${theme.padEnd(8)} ratio ${ratio.toFixed(2)}, ` +
      `${close} of ${pairs} family pairs closer than ${SAME_REGION_CHROMA} in chroma`,
  );
}

await browser.close();
console.log(failures === 0 ? '\nthe overview says what language it is' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

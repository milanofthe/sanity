import { decodePng } from './png.mjs';
import { canvasBox, frameOnScreen, launch, meanDifference, openDemo, settled } from './browser.mjs';
import { metrics } from '../src/lib/metrics.ts';

const ZOOMS = Array.from({ length: 12 }, (_, i) => 8 + i * 1.9);
const SMALL_ZOOMS = [4, 5, 6, 7];

const EDGE_CONTRAST = 40;
const EDGE_REACH = 2;
const RAMP_LOW = 0.25;
const RAMP_HIGH = 0.75;

const ROUNDINGS_TO_8_BITS = { atlasBlend: 1, referenceTintDrawAndComposite: 3 };
const ROUNDING_LEVELS = 0.5 * (ROUNDINGS_TO_8_BITS.atlasBlend + ROUNDINGS_TO_8_BITS.referenceTintDrawAndComposite);

function eachEdgeWindow(png, visit) {
  const lum = new Float64Array(png.width * png.height);
  for (let i = 0, p = 0; i < png.data.length; i += 4, p++) {
    lum[p] = 0.2126 * png.data[i] + 0.7152 * png.data[i + 1] + 0.0722 * png.data[i + 2];
  }
  for (let row = 0; row < png.height; row++) {
    const o = row * png.width;
    for (let x = EDGE_REACH; x < png.width - EDGE_REACH; x++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = -EDGE_REACH; k <= EDGE_REACH; k++) {
        const v = lum[o + x + k];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      visit(lum[o + x], lo, hi);
    }
  }
}

function midRampShare(png) {
  let onEdge = 0;
  let inRamp = 0;
  eachEdgeWindow(png, (v, lo, hi) => {
    if (hi - lo < EDGE_CONTRAST) return;
    onEdge++;
    const t = (v - lo) / (hi - lo);
    if (t > RAMP_LOW && t < RAMP_HIGH) inRamp++;
  });
  return onEdge > 0 ? inRamp / onEdge : 0;
}

function midRampShareWithin(png, levels) {
  const slack = 2 * levels;
  let canBeInRamp = 0;
  let staysOutOfRamp = 0;
  eachEdgeWindow(png, (v, lo, hi) => {
    const span = hi - lo;
    if (span + slack < EDGE_CONTRAST) return;
    const tMin = Math.max(0, (v - lo - slack) / (span + slack));
    const tMax = span > slack ? Math.min(1, (v - lo + slack) / (span - slack)) : 1;
    if (tMax > RAMP_LOW && tMin < RAMP_HIGH) canBeInRamp++;
    else if (span - slack >= EDGE_CONTRAST) staysOutOfRamp++;
  });
  return canBeInRamp > 0 ? canBeInRamp / (canBeInRamp + staysOutOfRamp) : 0;
}

function channelsOver(a, b, levels) {
  let worst = 0;
  let over = 0;
  for (let i = 0; i < a.data.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs(a.data[i] - b.data[i]);
    worst = Math.max(worst, d);
    if (d > levels) over++;
  }
  return { worst, over };
}

function glyphRunAsFillText() {
  const scene = window.__sanity.app.scene;
  const passes = scene.passes;
  const drawGlyphRun = passes.drawGlyphRun;
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return {
    async capture() {
      let run = null;
      passes.drawGlyphRun = function (level, ink, emWorld, oneToOne, b) {
        if (b === scene.glyphs) run = { level, ink: Float32Array.from(ink), emWorld, oneToOne };
        return drawGlyphRun.call(this, level, ink, emWorld, oneToOne, b);
      };
      window.__sanity.app.invalidate();
      await nextFrame();
      passes.drawGlyphRun = drawGlyphRun;
      const b = scene.glyphs;
      return {
        run,
        glyphs: b.data.slice(0, b.count * b.stride),
        stride: b.stride,
        pixels: Float32Array.from(passes.pixels),
        viewH: passes.viewH,
        codes: scene.atlas.codes,
      };
    },
    async drawInstead({ run, glyphs, stride, pixels, viewH, codes }) {
      const { font } = await import('/src/lib/metrics.ts');
      const { baselineAt } = await import('/src/lib/canvas/renderer/glyphsize.ts');
      const { CELL_PAD } = await import('/src/lib/canvas/renderer/glyphatlas.ts');
      passes.drawGlyphRun = function (level, ink, emWorld, oneToOne, b) {
        if (b !== scene.glyphs) drawGlyphRun.call(this, level, ink, emWorld, oneToOne, b);
      };
      const gl = document.querySelector('canvas');
      const box = gl.getBoundingClientRect();
      const overlay = document.createElement('canvas');
      overlay.id = 'text-reference';
      Object.assign(overlay.style, {
        position: 'fixed', left: `${box.x}px`, top: `${box.y}px`,
        width: `${box.width}px`, height: `${box.height}px`, pointerEvents: 'none',
      });
      overlay.width = gl.width;
      overlay.height = gl.height;
      document.body.append(overlay);
      const out = overlay.getContext('2d');
      const whiteMask = new OffscreenCanvas(overlay.width, overlay.height).getContext('2d');

      const { level, ink, emWorld, oneToOne } = run;
      const phases = oneToOne ? level.phases : 1;
      const [scaleX, scaleY, wholeX, wholeY, restX, restY] = pixels;
      const f32 = Math.fround;
      const byInk = new Map();
      for (let o = 0; o < glyphs.length; o += stride) {
        const [, , , kind, , alpha] = glyphs.subarray(o, o + stride);
        const key = `${kind} ${alpha}`;
        if (!byInk.has(key)) byInk.set(key, { kind, alpha, at: [] });
        byInk.get(key).at.push(o);
      }
      for (const { kind, alpha, at } of byInk.values()) {
        whiteMask.globalCompositeOperation = 'source-over';
        whiteMask.clearRect(0, 0, overlay.width, overlay.height);
        whiteMask.fillStyle = '#fff';
        for (const o of at) {
          const [x, y, idx, , em] = glyphs.subarray(o, o + stride);
          const toBoxX = Math.max(1, Math.round(level.cellW * (em / emWorld))) / level.cellW;
          const toBoxY = Math.max(1, Math.round(level.cellH * (em / emWorld))) / level.cellH;
          const exactX = f32(f32(x * scaleX) + restX);
          let cellX = Math.floor(exactX);
          let phase = Math.floor((exactX - cellX) * phases + 0.5);
          if (phase >= phases) {
            cellX += 1;
            phase = 0;
          }
          const cellTop = viewH - (Math.floor(f32(f32(f32(y * scaleY) + restY) + 0.5)) + wholeY);
          whiteMask.font = `${level.size * toBoxY}px ${font.mono}`;
          whiteMask.fillText(
            String.fromCharCode(codes[idx]),
            cellX + wholeX + (CELL_PAD + phase / phases) * toBoxX,
            cellTop + baselineAt(level.size) * toBoxY,
          );
        }
        whiteMask.globalCompositeOperation = 'source-in';
        const channel = (k) => Math.round(ink[kind * 3 + k] * 255);
        whiteMask.fillStyle = `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
        whiteMask.fillRect(0, 0, overlay.width, overlay.height);
        out.globalAlpha = alpha;
        out.drawImage(whiteMask.canvas, 0, 0);
      }
      window.__sanity.app.invalidate();
      await nextFrame();
      return { size: level.size, oneToOne };
    },
    restore() {
      passes.drawGlyphRun = drawGlyphRun;
      document.getElementById('text-reference')?.remove();
      window.__sanity.app.invalidate();
    },
  };
}

console.log(
  'reference: the glyph run drawn by the engine\'s own fillText at the size and quarter-pixel position of each atlas cell, '
    + 'white and then inked as the atlas cells are, straight onto the pixel grid',
);
console.log(
  `margin: ${ROUNDING_LEVELS} levels per channel, half a level for each rounding to 8 bits, `
    + `${ROUNDINGS_TO_8_BITS.atlasBlend} on the atlas's path and ${ROUNDINGS_TO_8_BITS.referenceTintDrawAndComposite} on the reference's`,
);

const browser = await launch();
let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};
const pct = (v) => `${(v * 100).toFixed(1)}%`;

for (const dpr of [1, 2]) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: dpr });
  await openDemo(page, 'pathsim');
  await settled(page);
  await page.evaluate(`window.__textReference = (${glyphRunAsFillText})()`);

  const view = async (ppl, exact) => {
    await page.evaluate(([v, ex, lineHeight]) => {
      const app = window.__sanity.app;
      app.scene.exactGlyphAtlas = ex;
      window.__sanity.zoomTo(v / lineHeight);
      const longest = [...app.scene.files.values()]
        .filter((x) => !x.node.stub && !x.node.media)
        .sort((a, b) => b.data.lineCount - a.data.lineCount)[0];
      app.cam.x = longest.node.x + longest.node.w / 2;
      app.cam.y = longest.node.y + longest.node.h / 2;
      app.invalidate();
    }, [ppl, exact, metrics.lineHeight]);
    await settled(page);
    await page.waitForFunction((ex) => {
      const app = window.__sanity.app;
      app.invalidate();
      return !ex || app.scene.inkExact || app.scene.glyphs.count === 0;
    }, exact, { polling: 'raf' });
  };

  const shot = async () => {
    await frameOnScreen(page);
    const box = await canvasBox(page);
    return decodePng(await page.screenshot({
      clip: { x: box.x + box.w / 2 - 200, y: box.y + box.h / 2 - 120, width: 400, height: 240 },
    }));
  };

  const offExact = new Map();
  for (const ppl of dpr === 1 ? [...SMALL_ZOOMS, ...ZOOMS] : ZOOMS) {
    await view(ppl, true);
    const atlas = await shot();
    if (ZOOMS.includes(ppl)) {
      const captured = await page.evaluate(() => window.__textReference.capture());
      const drawn = await page.evaluate((c) => window.__textReference.drawInstead(c), captured);
      const reference = await shot();
      await page.evaluate(() => window.__textReference.restore());
      const share = midRampShare(atlas);
      const ceiling = midRampShareWithin(reference, ROUNDING_LEVELS);
      const { worst, over } = channelsOver(atlas, reference, ROUNDING_LEVELS);
      const at = `dpr ${dpr}, ${ppl.toFixed(1)} px/line, atlas ${drawn.size} px${drawn.oneToOne ? ' drawn 1:1' : ' scaled'}`;
      console.log(
        `${at}: mid-ramp ${pct(share)}, fillText ${pct(midRampShare(reference))}, `
          + `at most ${pct(ceiling)} within the margin; worst channel ${worst} levels off`,
      );
      if (share > ceiling) fail(`${at}: ${pct(share)} of edge pixels mid-ramp, over the ${pct(ceiling)} the engine's own text allows`);
      if (over > 0) fail(`${at}: ${over} channels differ from the engine's own text by more than ${ROUNDING_LEVELS} levels, at most ${worst}`);
    }
    await view(ppl, false);
    offExact.set(ppl, meanDifference(atlas, await shot()));
  }
  await page.evaluate(() => { window.__sanity.app.scene.exactGlyphAtlas = true; });
  await page.close();

  const small = SMALL_ZOOMS.filter((z) => offExact.has(z)).map((z) => offExact.get(z));
  const large = ZOOMS.map((z) => offExact.get(z));
  console.log(
    `dpr ${dpr}  fixed level against the exact atlas, mean difference per pixel: `
      + `${SMALL_ZOOMS.filter((z) => offExact.has(z)).map((z) => `${offExact.get(z).toFixed(2)} at ${z}`).join(', ')}`
      + `${small.length ? ' px/line, ' : ''}at most ${Math.max(...large).toFixed(2)} from ${ZOOMS[0]} px/line up`,
  );
  if (small.length && Math.max(...small) > Math.max(...large)) {
    fail(`dpr ${dpr}: text below ${ZOOMS[0]} px/line is further from the exact atlas while moving than above it`);
  }
}

await browser.close();
console.log(failures === 0
  ? '\ntext at rest is the engine\'s own text, up to the rounding to 8 bits, at every zoom measured'
  : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

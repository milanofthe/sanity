import { decodePng } from './png.mjs';
import { canvasBox, frameOnScreen, launch, loadApp, settled } from './browser.mjs';

const SEARCH_SETTLE_MS = 900;
const FLIGHT_SETTLE_MS = 800;
const UNMATCHED_MAX_BRIGHTNESS = 0.5;
const MATCH_MIN_CONTRAST = 1.5;
const FLIGHT_MIN_GROWTH = 20;
const CLEARED_MIN_BRIGHTNESS = 0.8;
const GLYPH_MIN_PX_PER_LINE = 6;

async function pickQueriesFromOpenProject(page) {
  return page.evaluate(async () => {
    const app = window.__sanity.app;
    const files = app.layout.files;
    const paths = files.map((f) => f.path);

    const sorted = [...files].sort((a, b) => a.lineCount - b.lineCount);
    const mid = sorted[Math.floor(sorted.length / 2)];
    const stem = (mid.path.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
    const name = stem.slice(0, Math.max(4, Math.min(10, stem.length)));

    const words = new Set();
    for (const f of sorted.slice(-40)) {
      for (let line = 0; line < Math.min(120, f.lineCount); line++) {
        const text = app.scene.text.lineText(f.path, line);
        if (!text) continue;
        for (const w of text.toLowerCase().match(/[a-z][a-z_]{5,}/g) ?? []) {
          if (!paths.some((p) => p.toLowerCase().includes(w))) words.add(w);
        }
      }
      if (words.size > 400) break;
    }
    for (const w of words) {
      if (app.search(w).length !== 0) continue;
      const r = await app.findText(w);
      if (r.total >= 4 && r.files >= 2) {
        app.search('');
        return { name, text: w };
      }
    }
    app.search('');
    return { name, text: null };
  });
}

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);
await page.evaluate(() => window.__sanity.app.fit(0));
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const picked = await pickQueriesFromOpenProject(page);
const QUERY = picked.name;
console.log(`queries from the fixture: "${QUERY}" by name, "${picked.text}" in the text`);
await settled(page);

function luminance(png, r) {
  const { width, height, data } = decodePng(png);
  const x0 = Math.max(0, Math.round(r.x));
  const y0 = Math.max(0, Math.round(r.y));
  const x1 = Math.min(width, Math.round(r.x + r.w));
  const y1 = Math.min(height, Math.round(r.y + r.h));
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      sum += 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
      n++;
    }
  }
  return n > 0 ? sum / n / 255 : 0;
}

const box = await canvasBox(page);

const rectOf = (path) =>
  page.evaluate(
    ([p, bx, by]) => {
      const app = window.__sanity.app;
      const f = app.layout.files.find((x) => x.path === p);
      if (!f) return null;
      const [sx, sy] = app.cam.worldToScreen(f.x, f.y);
      const dpr = app.cam.dpr;
      return {
        x: (bx + sx) * dpr,
        y: (by + sy) * dpr,
        w: f.w * app.cam.zoom * dpr,
        h: f.h * app.cam.zoom * dpr,
      };
    },
    [path, box.x, box.y],
  );

const expected = await page.evaluate((q) => {
  const paths = window.__sanity.app.layout.files.map((f) => f.path);
  return window.__sanity.app.search(q).map((m) => m.path).slice(0, 4).concat([String(paths.length)]);
}, QUERY);
await page.evaluate(() => window.__sanity.app.search(''));
const matchPath = expected[0];
if (!matchPath) {
  fail(`the fixture has nothing matching "${QUERY}", so there is nothing to check`);
  await browser.close();
  process.exit(1);
}
console.log(`"${QUERY}" should find ${matchPath} first, out of ${expected.at(-1)} files`);

const other = await page.evaluate(
  async ([q, hit]) => {
    const app = window.__sanity.app;
    const found = new Set(app.search(q).map((m) => m.path));
    await app.findText(q);
    for (const h of app.hits) found.add(h.path);
    app.search('');
    let best = null;
    for (const f of app.layout.files) {
      if (found.has(f.path) || f.path === hit) continue;
      if (!best || f.w * f.h > best.w * best.h) best = f;
    }
    return best?.path ?? null;
  },
  [QUERY, matchPath],
);
if (!other) {
  fail(`"${QUERY}" reaches every file, so there is nothing to watch dim`);
  await browser.close();
  process.exit(1);
}

await frameOnScreen(page);
const before = await page.screenshot({ type: 'png' });
const hitRect = await rectOf(matchPath);
const otherRect = await rectOf(other);

await page.click('header input');
await page.keyboard.type(QUERY, { delay: 15 });
await page.waitForTimeout(SEARCH_SETTLE_MS);
await settled(page);
await frameOnScreen(page);
const filtered = await page.screenshot({ type: 'png' });

const shown = await page.evaluate(() => document.querySelector('header .count')?.textContent ?? '');
const counted = await page.evaluate(async (q) => {
  const app = window.__sanity.app;
  const paths = app.search(q).length;
  const text = await app.findText(q);
  return { paths, hits: text.total, steps: app.hits.length };
}, QUERY);
const expect = counted.paths + counted.hits;
if (!shown.endsWith(`/${expect}`)) {
  fail(`the field says "${shown}" while the app finds ${expect}`);
} else {
  console.log(
    `ok    the field and the app agree on ${expect}: ` +
      `${counted.paths} by name and ${counted.hits} in the text`,
  );
}

const hitBefore = luminance(before, hitRect);
const hitAfter = luminance(filtered, hitRect);
const otherBefore = luminance(before, otherRect);
const otherAfter = luminance(filtered, otherRect);
console.log(
  `match ${hitBefore.toFixed(3)} -> ${hitAfter.toFixed(3)}, ` +
    `the rest ${otherBefore.toFixed(3)} -> ${otherAfter.toFixed(3)}`,
);

if (!(otherAfter < otherBefore * UNMATCHED_MAX_BRIGHTNESS)) {
  fail(`an unmatched panel went from ${otherBefore.toFixed(3)} to ${otherAfter.toFixed(3)}`);
} else {
  console.log(`ok    an unmatched panel keeps ${(otherAfter / otherBefore * 100).toFixed(0)} percent of its brightness`);
}

if (!(hitAfter > otherAfter * MATCH_MIN_CONTRAST)) {
  fail(`the match reads at ${hitAfter.toFixed(3)} against ${otherAfter.toFixed(3)} around it`);
} else {
  console.log(`ok    the match is ${(hitAfter / otherAfter).toFixed(1)} times brighter than what it sits next to`);
}

const target = await page.evaluate(() => window.__sanity.app.steps[0]?.path ?? null);
const beforeRect = await rectOf(target);
const areaBefore = beforeRect.w * beforeRect.h;
await page.keyboard.press('Enter');
await page.waitForTimeout(FLIGHT_SETTLE_MS);
await settled(page);
await frameOnScreen(page);
const flownRect = await rectOf(target);
const areaAfter = flownRect.w * flownRect.h;
if (!(areaAfter > areaBefore * FLIGHT_MIN_GROWTH)) {
  fail(`the match grew only ${(areaAfter / Math.max(1, areaBefore)).toFixed(1)}x on screen`);
} else {
  console.log(
    `ok    Enter flew to ${target}, ${Math.round(areaAfter / Math.max(1, areaBefore))}x its area on screen`,
  );
}
const onScreen =
  flownRect.x + flownRect.w > 0 && flownRect.y + flownRect.h > 0
  && flownRect.x < 1280 && flownRect.y < 800;
if (!onScreen) {
  fail('the camera flew somewhere the match is not');
} else {
  console.log('ok    and it is in view');
}

await page.keyboard.press('Escape');
await settled(page);
await page.evaluate(() => window.__sanity.app.fit(0));
await settled(page);
await frameOnScreen(page);
const cleared = await page.screenshot({ type: 'png' });
const otherCleared = luminance(cleared, otherRect);
const text = await page.evaluate(() => document.querySelector('header input')?.value ?? '');
if (text !== '') {
  fail(`Escape left "${text}" in the field`);
} else if (!(otherCleared > otherBefore * CLEARED_MIN_BRIGHTNESS)) {
  fail(`after clearing, a panel is at ${otherCleared.toFixed(3)} against ${otherBefore.toFixed(3)}`);
} else {
  console.log('ok    Escape clears the query and the canvas comes back');
}

const TEXT = picked.text;
if (!TEXT) {
  fail('no word in the fixture matches its text without also matching a path');
  await browser.close();
  process.exit(1);
}
await page.click('header input');
await page.keyboard.down('Meta');
await page.keyboard.press('a');
await page.keyboard.up('Meta');
await page.keyboard.type(TEXT, { delay: 15 });
await page.waitForTimeout(SEARCH_SETTLE_MS);
await settled(page);

const expectedHits = await page.evaluate(async (q) => {
  const r = await window.__sanity.app.findText(q);
  return { files: r.files, shown: r.shown, total: r.total, hits: window.__sanity.app.hits.length };
}, TEXT);
const note = await page.evaluate(() => document.querySelector('header .count')?.getAttribute('title') ?? '');
const label = await page.evaluate(() => document.querySelector('header .count')?.textContent?.trim() ?? '');
console.log(
  `"${TEXT}" found ${expectedHits.total} hits in ${expectedHits.files} files; ` +
    `the field says ${label}`,
);

const named = await page.evaluate((q) => window.__sanity.app.search(q).length, TEXT);
if (expectedHits.total === 0) {
  fail(`the fixture contains no "${TEXT}", so there is nothing to step through`);
} else if (named !== 0) {
  fail(`"${TEXT}" also matches ${named} paths, so this does not test the text path alone`);
} else if (!label.endsWith(`/${expectedHits.total}`)) {
  fail(`the field says "${label}" for ${expectedHits.total} hits`);
} else if (!note.includes(`text of ${expectedHits.files} file`)) {
  fail(`the tooltip says "${note}" for ${expectedHits.files} files`);
} else {
  console.log('ok    the field counts hits, not files, and says which is which');
}

await page.keyboard.press('Enter');
await page.waitForTimeout(SEARCH_SETTLE_MS);
await settled(page);
const landed = await page.evaluate(() => {
  const app = window.__sanity.app;
  const hit = app.hits[0];
  const rect = app.scene.lineRect(hit.path, hit.line);
  const [sx, sy] = app.cam.worldToScreen(rect[0], rect[1]);
  return {
    path: hit.path,
    line: hit.line,
    pxPerLine: 14 * app.cam.zoom,
    onScreen: sx > -50 && sy > -50 && sx < app.cam.vw + 50 && sy < app.cam.vh + 50,
  };
});
console.log(
  `landed on ${landed.path} line ${landed.line + 1} at ${landed.pxPerLine.toFixed(1)} px/line`,
);
if (!landed.onScreen) {
  fail('the hit line is not on screen after the flight');
} else if (!(landed.pxPerLine >= GLYPH_MIN_PX_PER_LINE)) {
  fail(`${landed.pxPerLine.toFixed(1)} px/line is below where glyphs are drawn`);
} else {
  console.log('ok    Enter put the hit line on screen at a zoom where it is text');
}

const firstAt = await page.evaluate(() => document.querySelector('header .count')?.textContent?.trim());
await page.keyboard.press('Enter');
await page.waitForTimeout(SEARCH_SETTLE_MS);
await settled(page);
const secondAt = await page.evaluate(() => document.querySelector('header .count')?.textContent?.trim());
if (firstAt === secondAt) {
  fail(`stepping did not advance: still ${secondAt}`);
} else {
  console.log(`ok    stepping advances, ${firstAt} then ${secondAt}`);
}

await browser.close();
console.log(failures === 0 ? '\nsearch lights the matches and flies to them' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

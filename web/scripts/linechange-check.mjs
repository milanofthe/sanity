import { decodePng } from './png.mjs';
import { metrics } from '../src/lib/metrics.ts';
import {
  canvasBox, frameOnScreen, ink, launch, loadApp, pixelDiff, settled, withPageHelpers,
} from './browser.mjs';

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await withPageHelpers(page);
await loadApp(page);
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const TOKEN_BAR_ZOOM = 5 / metrics.lineHeight;
const OVERVIEW_ZOOM = 1.7 / metrics.lineHeight;
const MIN_CHANGED_PIXELS = 200;
const MIN_SEAM_COLS = 30;
const MIN_PANEL_PX = 100;
const MIN_INK_TO_MEASURE = 0.1;
const MIN_INK_KEPT = 0.6;

const place = async () =>
  page.evaluate((zoom) => {
    const app = window.__sanity.app;
    for (const f of app.scene.files.values()) {
      if (f.node.stub) continue;
      if (f.data.lineCount < 120) continue;
      if (window.__sanity.target && f.node.path !== window.__sanity.target) continue;
      app.cam.x = f.node.x + f.node.w / 2;
      app.cam.y = f.node.y + f.node.h / 2;
      app.cam.zoom = zoom;
      window.__sanity.target = f.node.path;
      return;
    }
  }, TOKEN_BAR_ZOOM);

await place();
await settled(page);
await frameOnScreen(page);

const target = await page.evaluate(() => window.__sanity.target);
if (!target) {
  fail('no file large enough to edit was found');
  await browser.close();
  process.exit(1);
}
console.log(`editing ${target}`);

await page.evaluate(() => {
  window.__sanity.spliceOf = (path, from, count) => {
    const d = window.__sanity.app.scene.files.get(path).data;
    const keep = [];
    for (let i = 0; i < d.lineCount; i++) if (i < from || i >= from + count) keep.push(i);
    return window.__check.payload(d, keep, true);
  };
});

await place();
await settled(page);
await frameOnScreen(page);
const before = await page.screenshot({ type: 'png' });

const CUT = 8;
const seam = await page.evaluate(
  ([path, count, minCols]) => {
    const cols = window.__sanity.app.scene.files.get(path).data.lineCols;
    const mid = Math.floor(cols.length / 2);
    for (let d = 0; d < mid - count - 1; d++) {
      for (const from of [mid + d, mid - d]) {
        if (from < 1 || from + count >= cols.length) continue;
        if (cols[from + count] >= minCols) return { from, cols: cols[from + count] };
      }
    }
    return { from: mid, cols: cols[mid + count] };
  },
  [target, CUT, MIN_SEAM_COLS],
);
console.log(
  `cutting ${CUT} lines near the middle at ${seam.from}, where the seam lands on a line of ${seam.cols} columns`
    + ` (the nearest with at least ${MIN_SEAM_COLS}, so the band has a width to measure)`,
);

const started = await page.evaluate(([path, mid, count]) => {
  const app = window.__sanity.app;
  const f = app.scene.files.get(path);
  const next = window.__sanity.spliceOf(path, mid, count);
  const linesBefore = f.data.lineCount;
  app.touch(path, next);
  return {
    linesBefore,
    linesAfter: next.lineCount,
    showing: f.data.lineCount,
    phase: f.change?.phase ?? null,
    removed: f.change?.removedRows.length ?? 0,
    added: f.change?.addedRows.length ?? 0,
  };
}, [target, seam.from, CUT]);
console.log(
  `${started.linesBefore} lines -> ${started.linesAfter}, phase ${started.phase}, ` +
    `${started.removed} removed and ${started.added} added, showing ${started.showing}`,
);

if (started.phase !== 'remove') fail(`the change started in phase ${started.phase}, not remove`);
else console.log('ok    a change starts by taking the old lines away');

if (started.removed !== CUT) fail(`${started.removed} lines reported removed, expected ${CUT}`);
else console.log('ok    the diff found exactly the lines that were cut');

if (started.showing !== started.linesBefore) {
  fail('the content was swapped before the removal played');
} else {
  console.log('ok    the old content is still on screen while its lines leave');
}

await frameOnScreen(page);
const removing = await page.screenshot({ type: 'png' });
const removeDiff = pixelDiff(decodePng(before), decodePng(removing));
if (removeDiff < MIN_CHANGED_PIXELS) fail(`the removal moved only ${removeDiff} pixels`);
else console.log(`ok    the removal is on screen (${removeDiff} pixels)`);

await page.waitForFunction(
  (path) => window.__sanity.app.scene.files.get(path)?.change?.phase === 'add',
  target,
  { timeout: 5000 },
).catch(() => fail('the change never reached the add phase'));

const adding = await page.evaluate((path) => {
  const f = window.__sanity.app.scene.files.get(path);
  return { showing: f.data.lineCount, phase: f.change?.phase ?? null };
}, target);
if (adding.showing !== started.linesAfter) {
  fail(`the new content did not land: showing ${adding.showing} of ${started.linesAfter}`);
} else {
  console.log('ok    the new content lands when the removal is done');
}

await settled(page);
const rest = await page.evaluate((path) => {
  const f = window.__sanity.app.scene.files.get(path);
  return { change: f.change, lines: f.data.lineCount };
}, target);
if (rest.change !== null) fail('the change animation never finished');
else console.log('ok    it finishes');
if (rest.lines !== started.linesAfter) fail('the file did not end up as the new version');

await frameOnScreen(page);
const after = await page.screenshot({ type: 'png' });
if (pixelDiff(decodePng(removing), decodePng(after)) < MIN_CHANGED_PIXELS) {
  fail('the picture at rest is the same as during the removal');
} else {
  console.log('ok    the end state differs from the removal');
}

const marksOf = (path) =>
  page.evaluate((p) => {
    const f = window.__sanity.app.scene.files.get(p);
    let n = 0;
    for (let i = 0; i < f.data.lineState.length; i++) if (f.data.lineState[i] !== 0) n++;
    return { marked: n, state: f.state, since: f.since, changed: window.__sanity.app.changedCount() };
  }, path);

const marked = await marksOf(target);
console.log(
  `${marked.marked} lines marked, panel state ${marked.state}, ` +
    `${marked.since.toFixed(2)} s since the change`,
);
if (marked.marked === 0) {
  fail('the change left no mark, so a save is invisible a second later');
} else {
  console.log('ok    the changed lines keep a band after the animation');
}

const rect = await page.evaluate(([path, zoom, lineHeight]) => {
  const app = window.__sanity.app;
  const sc = app.scene;
  const f = sc.files.get(path);
  app.cam.zoom = zoom;
  let line = -1;
  for (let i = 0; i < f.data.lineState.length; i++) {
    if (f.data.lineState[i] !== 0) {
      line = i;
      break;
    }
  }
  const row = f.rows[line];
  const col = Math.floor(row / f.node.geom.linesPerColumn);
  sc.rowInfo(f, row, col);
  app.cam.x = f.node.x + f.node.w / 2;
  app.cam.y = sc.riY;
  app.invalidate();
  const dpr = app.cam.dpr;
  const [px] = app.cam.worldToScreen(f.node.x, f.node.y);
  const [, ry] = app.cam.worldToScreen(f.node.x, sc.riY);
  const box = document.querySelector('canvas').getBoundingClientRect();
  const markedLineAndWrapRow = 2;
  return {
    line,
    row,
    col,
    x: (box.x + px) * dpr,
    y: (box.y + ry - 2) * dpr,
    w: f.node.w * app.cam.zoom * dpr,
    h: (markedLineAndWrapRow * lineHeight * zoom + 4) * dpr,
  };
}, [target, TOKEN_BAR_ZOOM, metrics.lineHeight]);
await settled(page);
await frameOnScreen(page);
console.log(
  `marked line ${rect.line} is row ${rect.row} of column ${rect.col}, ` +
    `${Math.round(rect.w)} by ${Math.round(rect.h)} pixels on screen`,
);
if (rect.w < MIN_PANEL_PX) {
  fail(`the panel is only ${Math.round(rect.w)} pixels wide, so the camera did not stay put`);
}
const withMarks = await page.screenshot({ type: 'png' });
const withoutMarks = await page.evaluate((path) => {
  const f = window.__sanity.app.scene.files.get(path);
  const kept = Array.from(f.data.lineState);
  f.data.lineState.fill(0);
  const wasState = f.state;
  f.state = 0;
  return { kept, wasState };
}, target);
await frameOnScreen(page);
const bare = await page.screenshot({ type: 'png' });
await page.evaluate(([path, saved]) => {
  const f = window.__sanity.app.scene.files.get(path);
  f.data.lineState.set(saved.kept);
  f.state = saved.wasState;
}, [target, withoutMarks]);
const markPixels = pixelDiff(decodePng(withMarks), decodePng(bare), 20, rect);
if (markPixels < MIN_CHANGED_PIXELS) fail(`the marks moved only ${markPixels} pixels inside the panel`);
else console.log(`ok    the marks are on screen (${markPixels} pixels inside the panel)`);

const faded = await page.evaluate(async (path) => {
  const f = window.__sanity.app.scene.files.get(path);
  const longPastRecency = 1e6;
  f.since = longPastRecency;
  const framesToCool = 6;
  for (let i = 0; i < framesToCool && f.state !== 0; i++) {
    await new Promise((r) => requestAnimationFrame(r));
  }
  await new Promise((r) => requestAnimationFrame(r));
  let left = 0;
  for (let i = 0; i < f.data.lineState.length; i++) if (f.data.lineState[i] !== 0) left++;
  return { left, state: f.state };
}, target);
if (faded.left !== 0 || faded.state !== 0) {
  fail(`a cold panel still carries ${faded.left} marks: an old change would light up again`);
} else {
  console.log('ok    the marks clear when the panel goes cold');
}

console.log('\na change that does not fit its panel, applied through a relayout');
const grown = await page.evaluate(async (path) => {
  const app = window.__sanity.app;
  const f = app.scene.files.get(path);
  const d = f.data;
  const n = d.lineCount;
  const doubled = window.__check.payload(d, [...Array(n).keys(), ...Array(n).keys()]);

  const fits = app.fitsInPlace(path, doubled);
  let relayouts = 0;
  const relayoutKeepingScene = async () => {
    relayouts++;
    await app.relayout();
  };
  const structural = await app.applyBatch([[path, doubled]], [], relayoutKeepingScene, true);
  const after = app.scene.files.get(path);
  return { fits, structural, relayouts, since: after.since };
}, target);
console.log(
  `doubling the file: fits in place ${grown.fits}, relayouts ${grown.relayouts}, ` +
    `${grown.since.toFixed(2)} s since the change`,
);

if (grown.fits) {
  fail('the doubled file still fits its panel, so this does not test the relayout path');
} else if (!grown.structural || grown.relayouts !== 1) {
  fail(`the batch reported structural=${grown.structural} with ${grown.relayouts} relayouts`);
} else if (!(grown.since < 0.5)) {
  fail(`the panel came out of the relayout ${grown.since.toFixed(2)} s stale, so it never flashed`);
} else {
  console.log('ok    a change that forces a relayout still glows');
}

await page
  .waitForFunction((p) => !window.__sanity.app.scene.files.get(p).change, target, { timeout: 30000 })
  .catch(() => {});
await settled(page);
const marks = await marksOf(target);
console.log(`after the relayout: ${marks.marked} lines marked, panel state ${marks.state}`);
if (marks.marked === 0 || marks.changed === 0) {
  fail('a relayout swallowed the change: nothing is marked afterwards');
} else {
  console.log('ok    and it leaves the same line marks an in-place change would');
}

console.log('\na file that has just been created');
const created = await page.evaluate((path) => {
  const app = window.__sanity.app;
  const f = app.scene.files.get(path);
  f.data.lineState.fill(0);
  f.state = 0;
  f.since = Infinity;
  app.scene.changes.markCreated([path]);
  let n = 0;
  for (let i = 0; i < f.data.lineState.length; i++) if (f.data.lineState[i] !== 0) n++;
  return { marked: n, of: f.data.lineCount, since: f.since, recent: app.recentCount() };
}, target);
if (created.marked !== created.of || created.since !== 0 || created.recent < 1) {
  fail(
    `a new file arrived with ${created.marked} of ${created.of} lines marked ` +
      `and a clock at ${created.since}`,
  );
} else {
  console.log(`ok    a new file arrives with all ${created.of} lines marked, and flashing`);
}

console.log('\nan untouched file cut to fewer lines than its layout, in pixels at the overview zoom');
const other = await page.evaluate((overviewZoom) => {
  const app = window.__sanity.app;
  const f = [...app.scene.files.values()]
    .filter((x) => !x.node.stub && x.data.lineCount > 150 && x.node.lineCount === x.data.lineCount)
    .sort((a, b) => b.data.lineCount - a.data.lineCount)[0];
  if (!f) return null;
  const path = f.node.path;
  app.cam.zoom = overviewZoom;
  app.cam.x = f.node.x + f.node.w / 2;
  app.cam.y = f.node.y + f.node.h / 2;
  app.invalidate();
  const [sx, sy] = app.cam.worldToScreen(f.node.x, f.node.y);
  const [ex, ey] = app.cam.worldToScreen(f.node.x + f.node.w, f.node.y + f.node.h);
  return {
    path,
    lines: f.data.lineCount,
    x: Math.round(sx), y: Math.round(sy), w: Math.round(ex - sx), h: Math.round(ey - sy),
  };
}, OVERVIEW_ZOOM);
if (!other) {
  fail('no untouched panel was found, so the overview case is untested');
} else {
  await settled(page);
  await frameOnScreen(page);

  const cbox = await canvasBox(page);
  const clip = {
    x: cbox.x + other.x + 2,
    y: cbox.y + other.y + 4,
    width: Math.max(8, other.w - 4),
    height: Math.max(8, other.h - 8),
  };

  const inkBefore = (await ink(page, clip)).ink;
  const shrink = await page.evaluate(([path, count]) => {
    const app = window.__sanity.app;
    const f = app.scene.files.get(path);
    app.touch(path, window.__sanity.spliceOf(path, Math.floor(f.data.lineCount / 2), count));
    return { node: f.node.lineCount, data: f.change?.pending?.lineCount ?? f.data.lineCount };
  }, [other.path, CUT]);
  await page
    .waitForFunction((p) => !window.__sanity.app.scene.files.get(p).change, other.path, { timeout: 30000 })
    .catch(() => {});
  await settled(page);
  await frameOnScreen(page);
  const inkAfter = (await ink(page, clip)).ink;
  console.log(
    `overview: ${other.path} at ${other.lines} lines, ${(inkBefore * 100).toFixed(1)}% of the ` +
      `panel drawn; after cutting ${CUT} it is ${shrink.data} lines in a node of ${shrink.node}, ` +
      `${(inkAfter * 100).toFixed(1)}% drawn`,
  );
  if (shrink.node <= shrink.data) {
    fail(`the file is not smaller than its layout (node ${shrink.node}, data ${shrink.data})`);
  } else if (inkBefore < MIN_INK_TO_MEASURE) {
    fail(`the panel was ${(inkBefore * 100).toFixed(1)}% drawn to begin with, so this proves nothing`);
  } else if (inkAfter < inkBefore * MIN_INK_KEPT) {
    fail(
      `the panel lost its content: ${(inkBefore * 100).toFixed(1)}% drawn before the cut, ` +
        `${(inkAfter * 100).toFixed(1)}% after`,
    );
  } else {
    console.log('ok    and the panel keeps its content at the overview zoom');
  }
}

await browser.close();
console.log(
  failures === 0
    ? '\na change plays as remove then add, and leaves a mark that fades'
    : `\n${failures} check(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);

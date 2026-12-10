import { base, launch, settled } from './browser.mjs';

const FRAME_MS = 16;
const LARGE = 'files=10000&lines=20';

let failures = 0;
const report = (ok, text) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  if (!ok) failures++;
};

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

const open = async (query) => {
  await page.goto(`${base}/?${query}`, { waitUntil: 'load' });
  await page.waitForFunction(() => (document.querySelector('footer')?.textContent ?? '').includes('files'), null, { timeout: 600000 });
  await settled(page, 600000);
};
const rowPaths = () => page.$$eval('.file-tree .tree-row .name', (els) => els.map((e) => e.textContent));
const row = (name) => page.locator('.file-tree .tree-row').filter({ has: page.getByRole('button', { name, exact: true }) }).first();
const item = (name) => row(name).locator('..');
const rowsBecome = (n) => page.waitForFunction((want) => document.querySelectorAll('.file-tree .tree-row').length === want, n, { timeout: 5000 }).then(() => true, () => false);
const rested = async () => {
  await page.waitForFunction(() => document.querySelector('.file-tree').getAnimations({ subtree: true }).length === 0, null, { timeout: 5000 });
  await settled(page);
};
const canvasWidth = () => page.evaluate(() => document.querySelector('canvas').getBoundingClientRect().width);
const whole = () => page.evaluate(() => {
  const app = window.__sanity.app;
  const [x0, y0, x1, y1] = app.layout.bounds;
  const [sx0, sy0] = app.cam.worldToScreen(x0, y0);
  const [sx1, sy1] = app.cam.worldToScreen(x1, y1);
  return app.cam.shows(app.layout.bounds) && sx0 >= 0 && sy0 >= 0 && sx1 <= app.cam.vw && sy1 <= app.cam.vh;
});
const view = () => page.evaluate(() => {
  const cam = window.__sanity.app.cam;
  const [x0, , x1] = cam.visibleRect();
  return { x: cam.x, y: cam.y, width: x1 - x0 };
});
const landed = () => page.waitForFunction(() => !window.__sanity.app.cam.flying, null, { timeout: 10000 });

await open('demo=pathsim');
const shown = () => page.locator('.file-tree [role=tree]').count();
const rail = await page.evaluate(() => document.querySelector('.file-tree').getBoundingClientRect().width);
const full = await canvasWidth();
report((await shown()) === 0 && rail > 0 && full === 1400 - rail, `the tree starts as a ${rail} px rail, the canvas has the rest, ${full} px`);
const sidebar = () => page.evaluate(() => document.querySelector('.file-tree').getBoundingClientRect().width);
const dragTo = async (x, steps = 12) => {
  const h = await page.locator('.file-tree .handle').boundingBox();
  const from = h.x + h.width - 1;
  await page.mouse.move(from, 500);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) await page.mouse.move(from + ((x - from) * i) / steps, 500);
  await page.mouse.up();
  await rested();
};
const watchFrames = () => page.evaluate(() => {
  const app = window.__sanity.app;
  const canvas = document.querySelector('canvas');
  const gl = canvas.getContext('webgl2');
  const px = new Uint8Array(4);
  const s = { frames: 0, cleared: 0, fitted: 0, widths: new Set(), costs: [], stop: false };
  const resize = app.resize;
  app.resize = function () {
    const t = performance.now();
    resize.call(this);
    s.costs.push(performance.now() - t);
  };
  const watch = new ResizeObserver(() => {
    gl.readPixels(gl.drawingBufferWidth >> 1, gl.drawingBufferHeight >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    if (px[0] + px[1] + px[2] === 0) s.cleared++;
  });
  watch.observe(canvas);
  const tick = () => {
    if (s.stop) {
      watch.disconnect();
      app.resize = resize;
      return;
    }
    s.frames++;
    s.widths.add(canvas.clientWidth);
    if (app.cam.shows(app.layout.bounds)) s.fitted++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__frames = s;
});
const framesSeen = () => page.evaluate(() => {
  const s = window.__frames;
  s.stop = true;
  const costs = [...s.costs].sort((a, b) => a - b);
  return {
    frames: s.frames, widths: s.widths.size, cleared: s.cleared, fitted: s.fitted, resizes: costs.length,
    median: costs[costs.length >> 1] ?? 0, max: costs.at(-1) ?? 0,
  };
});

await watchFrames();
await dragTo(300);
const dragged = await framesSeen();
const narrowed = await canvasWidth();
report(
  (await shown()) === 1 && Math.abs((await sidebar()) - 300) <= 1 && narrowed === 1400 - (await sidebar()),
  `dragging the rail's edge to 300 px opens the tree that wide, the canvas ${full} to ${narrowed} px`,
);
report(
  dragged.widths > 2 && dragged.cleared === 0 && dragged.fitted === dragged.frames,
  `the canvas followed through ${dragged.widths} widths, fitted in all ${dragged.frames} frames, ${dragged.cleared} of ${dragged.resizes} resizes blank, a resize ${dragged.median.toFixed(2)} ms median and ${dragged.max.toFixed(2)} ms at most`,
);

await dragTo(360);
report(Math.abs((await sidebar()) - 360) <= 1, `dragging its edge resizes it, now ${(await sidebar()).toFixed(0)} px`);
const bounds = await page.evaluate(() => {
  const h = document.querySelector('.file-tree .handle');
  return { rail: Number(h.getAttribute('aria-valuemin')), max: Number(h.getAttribute('aria-valuemax')) };
});
await dragTo(2000);
report(Math.abs((await sidebar()) - bounds.max) <= 1, `it stops at the widest, ${bounds.max} px`);
await dragTo(150);
const least = await sidebar();
report((await shown()) === 1 && least > 150, `let go short of the narrowest it snaps open to ${least.toFixed(0)} px`);
await dragTo(60);
report((await shown()) === 0 && Math.abs((await sidebar()) - bounds.rail) <= 1, `let go near the rail it snaps to the ${bounds.rail} px rail`);
await page.locator('.file-tree .handle').click();
await rested();
report((await shown()) === 1 && Math.abs((await sidebar()) - least) <= 1, 'a click on the rail opens it again');

await page.locator('.file-tree .handle').focus();
await page.keyboard.press('ArrowRight');
await rested();
const wider = await sidebar();
await page.keyboard.press('Enter');
await rested();
const railed = await shown();
await page.keyboard.press('Enter');
await rested();
report(
  wider > least && railed === 0 && (await shown()) === 1 && Math.abs((await sidebar()) - wider) <= 1,
  `from the keyboard the right arrow widens it to ${wider.toFixed(0)} px, Enter folds it to the rail and opens it again`,
);
const separator = await page.evaluate(() => {
  const h = document.querySelector('.file-tree .handle');
  return h.getAttribute('role') === 'separator' && h.getAttribute('aria-orientation') === 'vertical'
    && Number(h.getAttribute('aria-valuenow')) === Math.round(document.querySelector('.file-tree').getBoundingClientRect().width);
});
report(separator, 'the handle is a vertical separator that says how wide the tree is');

await watchFrames();
await page.keyboard.press('ControlOrMeta+b');
await rested();
const snapped = await framesSeen();
report(
  snapped.widths > 2 && snapped.fitted === snapped.frames && snapped.cleared === 0 && (await shown()) === 0,
  `Cmd or Ctrl and B snaps it to the rail through ${snapped.widths} widths, the project fitted in all ${snapped.frames} frames, ${snapped.cleared} of ${snapped.resizes} resizes blank`,
);
await page.keyboard.press('ControlOrMeta+b');
await rested();
report(await whole(), 'the project fitted before stays fitted, all of it on screen');

const top = await page.evaluate(() => {
  const root = window.__sanity.app.layout.root;
  const dirs = root.children.filter((c) => c.kind === 'dir');
  const biggest = dirs.sort((a, b) => b.children.length - a.children.length)[0];
  const own = biggest.children.flatMap((c) => (c.kind === 'stubs' ? c.children : [c])).length;
  return { dirs: dirs.length, whole: window.__sanity.app.layout.files.length, rows: root.children.flatMap((c) => (c.kind === 'stubs' ? c.children : [c])).length, dir: biggest.path, name: biggest.name, own };
});
const first = await rowPaths();
report(first.length === top.rows, `the tree lists the ${top.rows} entries at the top of the project (${first.length})`);

await page.mouse.click(900, 500);
await page.keyboard.press('ControlOrMeta+b');
await rested();
report((await shown()) === 0 && (await canvasWidth()) === full, 'Cmd or Ctrl and B folds it back to the rail and the canvas widens again');
report(await whole(), 'and the project is still fitted');
await page.evaluate(() => {
  const app = window.__sanity.app;
  app.cam.zoom *= 3;
  app.invalidate();
});
await settled(page);
const zoomed = await view();
await page.keyboard.press('ControlOrMeta+b');
await rested();
const toggled = await view();
report((await shown()) === 1, 'and unfolds it again');
report(
  Math.abs(toggled.x - zoomed.x) < 1e-6 && Math.abs(toggled.y - zoomed.y) < 1e-6 && Math.abs(toggled.width / zoomed.width - 1) < 1e-6,
  `zoomed in, the view keeps its centre and the ${zoomed.width.toFixed(0)} world units it shows across (${toggled.width.toFixed(0)})`,
);

await row(top.name).locator('.fold').click();
const unfolded = await rowPaths();
report(unfolded.length === top.rows + top.own, `unfolding ${top.dir} adds its ${top.own} rows (${unfolded.length - top.rows})`);
const slid = await page.evaluate(async () => {
  const group = document.querySelector('.file-tree [role=group]');
  const start = group.getBoundingClientRect().height;
  await new Promise((r) => setTimeout(r, 400));
  return { start, end: group.getBoundingClientRect().height };
});
report(slid.start < slid.end, `its children slide open, ${slid.start.toFixed(0)} to ${slid.end.toFixed(0)} px`);
const lines = await page.evaluate((name) => {
  const parent = [...document.querySelectorAll('.file-tree [role=treeitem]')].find((i) => i.querySelector('.name').title === name);
  const fold = parent.querySelector('.fold').getBoundingClientRect();
  const trunk = fold.left + fold.width / 2;
  const kids = [...parent.querySelector('[role=group]').children];
  const at = (el) => {
    const box = el.getBoundingClientRect();
    const v = getComputedStyle(el, '::before');
    const h = getComputedStyle(el, '::after');
    return {
      x: box.left + parseFloat(v.left),
      down: parseFloat(v.height),
      elbow: parseFloat(h.top),
      whole: [v.left, v.height, h.top, h.width].every((p) => Number.isInteger(parseFloat(p))),
      row: el.querySelector('.tree-row').getBoundingClientRect().height,
    };
  };
  return { trunk, kids: kids.map(at) };
}, top.name);
const lastKid = lines.kids.at(-1);
report(
  lines.kids.every((k) => Math.abs(k.x - lines.trunk) <= 1 && k.whole && k.elbow === k.row / 2)
    && lines.kids.slice(0, -1).every((k) => k.down >= k.row) && lastKid.down === lastKid.row / 2,
  `each of the ${lines.kids.length} children hangs off a line under its parent's chevron, on whole pixels, the last one ending in a corner`,
);
await row(top.name).locator('.fold').click();
report(await rowsBecome(top.rows), 'folding it takes them away again');
await page.emulateMedia({ reducedMotion: 'reduce' });
await row(top.name).locator('.fold').click();
const still = await page.evaluate(async () => {
  const group = document.querySelector('.file-tree [role=group]');
  const start = group.getBoundingClientRect().height;
  await new Promise((r) => setTimeout(r, 400));
  return { start, end: group.getBoundingClientRect().height };
});
report(still.start === still.end, `with reduced motion they are there at once, ${still.start.toFixed(0)} px`);
await row(top.name).locator('.fold').click();
await page.emulateMedia({ reducedMotion: 'no-preference' });
await rowsBecome(top.rows);

await row(top.name).locator('.fold').click();
await rowsBecome(top.rows + top.own);
const inks = await page.evaluate(async (path) => {
  const url = (part) => performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes(part));
  const { dirColours, dirNameColour } = await import(url('canvas/colour'));
  const { css, readPalette } = await import(url('lib/theme'));
  const { ui } = await import(url('state/ui.svelte'));
  const app = window.__sanity.app;
  const dir = app.layout.dirs.find((d) => d.path === path);
  const row = [...document.querySelectorAll('.file-tree .tree-row')].find((r) => r.querySelector('.name').title === dir.name);
  const child = row.parentElement.querySelector(':scope > [role=group] > [role=treeitem]');
  const file = document.querySelector('.file-tree [role=treeitem]:not([aria-expanded]) > .tree-row');
  const toRgb = (hex) => {
    const probe = document.createElement('i');
    probe.style.color = hex;
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  };
  const read = async (theme) => {
    ui.setTheme(theme);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const pal = readPalette();
    const hue = app.scene.branch.get(path);
    const frame = dirColours(pal, hue, dir.depth);
    const name = dirNameColour(pal, hue);
    return {
      coloured: frame.coloured,
      want: name !== null ? toRgb(css(name)) : getComputedStyle(row).color,
      got: getComputedStyle(row.querySelector('.name')).color,
      frame: toRgb(css(frame.edge)),
      line: getComputedStyle(child, '::before').borderLeftColor,
      guide: toRgb(getComputedStyle(row).getPropertyValue('--tree-guide')),
      file: getComputedStyle(file.querySelector('.name')).color,
      text: getComputedStyle(file).color,
    };
  };
  const tinted = await read('mariana');
  const plain = await read('sanity');
  ui.setTheme('mariana');
  return { tinted, plain };
}, top.dir);
await row(top.name).locator('.fold').click();
await rowsBecome(top.rows);
report(
  inks.tinted.coloured && inks.tinted.got === inks.tinted.want && inks.tinted.file === inks.tinted.text,
  `in mariana ${top.dir} is written in its frame hue at the text's luminance, ${inks.tinted.got}, a file in the text colour`,
);
report(
  inks.tinted.line === inks.tinted.frame && inks.tinted.line !== inks.tinted.got,
  `and its connector lines are in the frame colour itself, ${inks.tinted.line}`,
);
report(
  !inks.plain.coloured && inks.plain.got === inks.plain.want && inks.plain.line === inks.plain.guide,
  `in sanity, which colours no frames, it is written in the text colour, ${inks.plain.got}, its lines in the guide colour`,
);

const aria = await page.evaluate(() => {
  const items = [...document.querySelectorAll('[role=tree] [role=treeitem]')];
  return {
    items: items.length,
    top: items.every((i) => i.getAttribute('aria-level') === '1'),
    dirs: items.filter((i) => i.getAttribute('aria-expanded') === 'false').length,
  };
});
report(
  aria.items === top.rows && aria.top && aria.dirs === top.dirs,
  `a tree of ${aria.items} items at level 1, the ${aria.dirs} directories folded`,
);
await row(top.name).locator('.name').focus();
await page.keyboard.press('ArrowRight');
const opened = (await rowPaths()).length;
const expanded = await item(top.name).getAttribute('aria-expanded');
await page.keyboard.press('ArrowDown');
const below = await page.evaluate(() => document.activeElement.closest('[role=treeitem]').getAttribute('aria-level'));
await page.keyboard.press('ArrowUp');
await page.keyboard.press('ArrowLeft');
report(
  opened === top.rows + top.own && expanded === 'true' && below === '2' && (await rowsBecome(top.rows)),
  'the right arrow unfolds, the down arrow moves into it, the left arrow folds it again',
);

await row(top.name).locator('.name').click();
await landed();
const dirFit = await page.evaluate((path) => {
  const app = window.__sanity.app;
  const d = app.layout.dirs.find((x) => x.path === path);
  const fit = app.cam.fitFor(d.x, d.y, d.x + d.w, d.y + d.h);
  return { zoom: app.cam.zoom / fit.zoom, dx: Math.abs(app.cam.x - fit.x) * app.cam.zoom };
}, top.dir);
report(Math.abs(dirFit.zoom - 1) < 0.02 && dirFit.dx < 2, `a click on ${top.dir} fits it: zoom ${dirFit.zoom.toFixed(3)} of the fit`);

const file = first.at(-1);
await row(file).locator('.name').click();
await landed();
const fileFit = await page.evaluate((name) => {
  const app = window.__sanity.app;
  const f = app.layout.root.children.find((c) => c.kind === 'file' && c.name === name);
  const [x0, y0] = app.cam.worldToScreen(f.x, f.y);
  const [x1, y1] = app.cam.worldToScreen(f.x + f.w, f.y + f.h);
  const inside = x0 >= 0 && y0 >= 0 && x1 <= app.cam.vw && y1 <= app.cam.vh;
  return { inside, share: Math.max((x1 - x0) / app.cam.vw, (y1 - y0) / app.cam.vh) };
}, file);
report(fileFit.inside && fileFit.share > 0.8, `a click on ${file} fits its panel: ${(fileFit.share * 100).toFixed(0)} percent of the view`);

const before = await page.evaluate((path) => {
  const app = window.__sanity.app;
  return {
    files: app.layout.files.filter((f) => f.path.startsWith(`${path}/`)).length,
    outside: app.layout.files.find((f) => !f.path.startsWith(`${path}/`)).path,
  };
}, top.dir);
const hues = () => page.evaluate(() => Object.fromEntries(window.__sanity.app.scene.branch));
const huesBefore = await hues();
await row(top.name).hover();
await row(top.name).locator('.action').click();
await settled(page);
const rooted = await page.evaluate((path) => {
  const files = window.__sanity.app.layout.files;
  return { files: files.length, inside: files.every((f) => f.path.startsWith(`${path}/`)) };
}, top.dir);
report(rooted.inside && rooted.files === before.files, `drawn as the root, ${top.dir} lays out its ${before.files} files and nothing else (${rooted.files})`);
const crumbs = (await page.locator('.file-tree .crumb').allTextContents()).map((t) => t.trim());
report(crumbs.at(-1) === top.dir.split('/').at(-1) && crumbs.length === top.dir.split('/').length + 1, `the crumbs lead to it: ${crumbs.join(' / ')}`);
const huesAfter = await hues();
const kept = Object.entries(huesAfter).filter(([path, hue]) => huesBefore[path] === hue).length;
report(
  kept === Object.keys(huesAfter).length && huesAfter[top.dir] >= 0,
  `its ${kept} directories keep the hues they had in the whole project, ${top.dir} hue ${huesAfter[top.dir]}`,
);

const found = await page.evaluate((path) => {
  const app = window.__sanity.app;
  const hit = app.search(path.split('/').at(-1)).some((m) => m.path === path);
  app.search('');
  return hit;
}, before.outside);
report(!found, `a file outside the root, ${before.outside}, is not found by search`);

await page.locator('.file-tree .crumb').first().click();
await settled(page);
const back = await page.evaluate(() => window.__sanity.app.layout.files.length);
report(back === top.whole, `the first crumb goes back to the whole project, ${back} of ${top.whole} files`);

await open(LARGE);
report((await shown()) === 1 && Math.abs((await sidebar()) - wider) <= 1, `the tree is still open after a reload, ${(await sidebar()).toFixed(0)} px wide`);
const large = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const flush = async () => {
    await Promise.resolve();
    return document.querySelector('.file-tree .rows').offsetHeight;
  };
  const dirs = app.layout.root.children.filter((c) => c.kind === 'dir');
  const biggest = dirs.sort((a, b) => b.children.length - a.children.length)[0];
  const fold = [...document.querySelectorAll('.file-tree .tree-row')]
    .find((r) => r.querySelector('.name')?.title === biggest.name).querySelector('.fold');
  let t0 = performance.now();
  fold.click();
  await flush();
  const unfold = performance.now() - t0;
  const rows = document.querySelectorAll('.file-tree .tree-row').length;
  t0 = performance.now();
  app.onLayout({ root: app.layout.root, hues: app.scene.branch });
  await flush();
  const relayout = performance.now() - t0;
  return { files: app.layout.files.length, dirs: app.layout.dirs.length, rows, unfold, relayout };
});
report(
  Math.max(large.unfold, large.relayout) <= FRAME_MS,
  `at ${large.files} files in ${large.dirs} directories, ${large.rows} rows in the page: unfolding ${large.unfold.toFixed(1)} ms, a new layout ${large.relayout.toFixed(1)} ms, at most ${FRAME_MS}`,
);

await browser.close();
console.log(failures === 0 ? '\nthe file tree works' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

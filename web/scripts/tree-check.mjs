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
const canvasWidth = () => page.evaluate(() => document.querySelector('canvas').getBoundingClientRect().width);
const landed = () => page.waitForFunction(() => !window.__sanity.app.cam.flying, null, { timeout: 10000 });

await open('demo=pathsim');
const full = await canvasWidth();
report(await page.locator('.file-tree').count() === 0, 'the tree starts hidden, the canvas has the window');
await page.locator('header button[aria-pressed]').click();
await settled(page);
const narrowed = await canvasWidth();
report(await page.locator('.file-tree').count() === 1 && narrowed < full, `the toolbar button shows it, the canvas ${full} to ${narrowed} px wide`);

const top = await page.evaluate(() => {
  const root = window.__sanity.app.layout.root;
  const dirs = root.children.filter((c) => c.kind === 'dir');
  const biggest = dirs.sort((a, b) => b.children.length - a.children.length)[0];
  const own = biggest.children.flatMap((c) => (c.kind === 'stubs' ? c.children : [c])).length;
  return { whole: window.__sanity.app.layout.files.length, rows: root.children.flatMap((c) => (c.kind === 'stubs' ? c.children : [c])).length, dir: biggest.path, name: biggest.name, own };
});
const first = await rowPaths();
report(first.length === top.rows, `the tree lists the ${top.rows} entries at the top of the project (${first.length})`);

await page.mouse.click(900, 500);
await page.keyboard.press('ControlOrMeta+b');
await settled(page);
report(await page.locator('.file-tree').count() === 0 && (await canvasWidth()) === full, 'Cmd or Ctrl and B hides it and gives the canvas the window back');
await page.keyboard.press('ControlOrMeta+b');
report(await page.locator('.file-tree').count() === 1, 'and brings it back');
await settled(page);

await row(top.name).locator('.fold').click();
const unfolded = await rowPaths();
report(unfolded.length === top.rows + top.own, `unfolding ${top.dir} adds its ${top.own} rows (${unfolded.length - top.rows})`);
await row(top.name).locator('.fold').click();
report((await rowPaths()).length === top.rows, 'folding it takes them away again');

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
const swatch = await row(top.name).locator('.swatch').evaluate((e) => getComputedStyle(e).backgroundColor);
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
  kept === Object.keys(huesAfter).length && huesAfter[top.dir] >= 0 && swatch !== 'rgba(0, 0, 0, 0)',
  `its ${kept} directories keep the hues they had in the whole project, ${top.dir} drawn in ${swatch}`,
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
report(await page.locator('.file-tree').count() === 1, 'the tree is still shown after a reload');
const large = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const flush = async () => {
    await Promise.resolve();
    return document.querySelector('.file-tree .rows').offsetHeight;
  };
  const dirs = app.layout.root.children.filter((c) => c.kind === 'dir');
  const biggest = dirs.sort((a, b) => b.children.length - a.children.length)[0];
  const fold = [...document.querySelectorAll('.file-tree .tree-row')]
    .find((r) => r.querySelector('.name')?.textContent === biggest.name).querySelector('.fold');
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

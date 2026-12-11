// The pictures in the README, and the ones on the project page of the
// homepage, made the same way every time.
//
//   npm run readme-shots                     README pictures into assets/, as WebP
//   SANITY_HOME_OUT=../home/static/images npm run readme-shots
//                                            and the homepage's as well
//
// Against the dev server, in the sanity theme, at 1600 by 1000 and twice the
// pixels. Each scene is set up through the app's own methods and then drawn
// frame by frame at chosen moments, so a change is caught in the middle of
// its flash rather than wherever a screenshot happened to land.
//
// Two things are staged, because the web build cannot do them: a change is
// an edit made in the page to real files of the demo, since a dump cannot be
// written to; and the history ticker is given the real commits of the demo's
// repository, read here with git, since the web build has no backend to ask.
// The history scene plays the four files the shown commit really changed.
//
// The animations are drawn through the video export's capture, one frame per
// fixed step of its clock, and put together with img2webp from libwebp.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base, launch, settled, withPageHelpers } from './browser.mjs';

const OUT = process.env.SANITY_OUT ?? 'assets';
const HOME = process.env.SANITY_HOME_OUT ?? null;
const ANIM = { fps: 20, quality: { still: 90, moving: 40 } };
mkdirSync(OUT, { recursive: true });
if (HOME) mkdirSync(HOME, { recursive: true });

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await withPageHelpers(page);
await page.addInitScript(() => {
  localStorage.setItem('sanity.theme', 'sanity');
  localStorage.setItem('sanity.dirLabels', '1');
});

let frames = null;
await page.exposeFunction('__keep', (url) => {
  const png = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  writeFileSync(join(frames.dir, `${String(frames.count++).padStart(4, '0')}.png`), png);
});

async function open(demo) {
  await page.goto(`${base}/?demo=${demo}`, { waitUntil: 'load' });
  await page.waitForFunction(() => (document.querySelector('footer')?.textContent ?? '').includes('files'), null, { timeout: 60000 });
  await settled(page);
}

/** Stop the loop and draw frames by hand; see `step` in browser.mjs. */
async function takeOver() {
  await page.evaluate(async () => {
    window.__check.takeOver();
    const app = window.__sanity.app;
    window.__shoot = async (seconds, fps) => {
      for (let i = 0; i < Math.round(seconds * fps); i++) {
        await app.captureFrame(1 / fps);
        await window.__keep(app.canvas.toDataURL('image/png'));
      }
    };
    window.__lines = (path, at) => {
      const n = app.scene.files.get(path).node;
      const zoom = 1.25;
      return { zoom, x: n.x - 12 + app.cam.vw / 2 / zoom, y: n.y + 14 + at * 14 + app.cam.vh / 6 / zoom };
    };
    window.__batch = (paths, at, step, count, from) => app.applyBatch(
      paths.filter((p) => app.scene.files.has(p)).map((p, i) => [p, window.__edit(p, at + i * step, count, from, count)]),
      [], async () => {}, true,
    );
    // An edit to a file: `count` lines at `at` taken out and `add` lines
    // copied from `from` put in their place, as a payload of the kind the
    // backend sends, so the diff sees a real removal and a real addition.
    window.__edit = (path, at, count, from, add) => {
      const d = window.__sanity.app.scene.files.get(path).data;
      const order = [];
      for (let i = 0; i < d.lineCount; i++) {
        if (i === at) for (let k = 0; k < add; k++) order.push(from + k);
        if (i < at || i >= at + count) order.push(i);
      }
      return window.__check.payload(d, order);
    };
  });
}

/** The text of what is on screen, for the scenes readable enough to show it. */
const textIn = () => page.evaluate(async () => {
  await window.__check.step(0);
  await window.__sanity.app.lastSource?.ready?.();
  await window.__check.step(0);
});

/**
 * The README's copy as WebP, the homepage's as PNG, which its build turns
 * into WebP itself. Encoded by the browser, so this needs nothing installed:
 * at 0.9 a canvas of the whole project is a third of its PNG, and the text in
 * the close-up stays as sharp as it was.
 */
async function shoot(name, homeName = null) {
  const png = await page.screenshot();
  if (name) {
    const webp = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/webp', 0.9).split(',')[1];
    }, png.toString('base64'));
    writeFileSync(join(OUT, name), Buffer.from(webp, 'base64'));
  }
  if (HOME && homeName) writeFileSync(join(HOME, homeName), png);
  console.log([name, HOME && homeName].filter(Boolean).join(' and '));
}

// --- The whole project, its directories named. -----------------------------
await open('pathsim');
await takeOver();
await page.evaluate(async () => {
  window.__sanity.app.fit(0);
  await window.__check.step(0.1);
});
await shoot('screenshot-project.webp');

// --- A batch of changes, as a wave, zoomed out. ----------------------------
await open('pathsim');
await takeOver();
await page.evaluate(async () => {
  const app = window.__sanity.app;
  const d = app.layout.dirs.find((x) => x.path === 'src/pathsim');
  app.cam.fit(d.x, d.y, d.x + d.w, d.y + d.h, 0.02);
  await window.__check.step(0.1);
  // As many lines in as out, so each still fits its panel and the batch
  // plays in place.
  await window.__batch([
    'src/pathsim/blocks/scope.py', 'src/pathsim/simulation.py', 'src/pathsim/events/schedule.py',
    'src/pathsim/solvers/esdirk43.py', 'src/pathsim/blocks/lti.py',
  ], 30, 17, 14, 4);
  // The first files are adding their lines, the last are still taking theirs
  // away: the wave caught halfway across.
  await window.__check.step(0.36);
});
await shoot(null, 'sanity-change.png');

// --- One change, where the code can be read. --------------------------------
await open('pathsim');
await takeOver();
await page.evaluate(async () => {
  const app = window.__sanity.app;
  const path = 'src/pathsim/blocks/scope.py';
  // No breadcrumb over the code: this one is about the lines.
  app.setDirLabels(false);
  const at = 60;
  // Line `at` of the first column, at a size where the text reads well.
  // The panel's left edge a little inside the view, the changed lines a
  // third of the way down.
  Object.assign(app.cam, window.__lines(path, at));
  await window.__check.step(0.1);
  // The file with six of its lines taken out, quietly, and then the file as
  // it is: the six arrive as added lines. The other way round, an edit of
  // the file, would draw the demo's text, which cannot be edited, in the
  // colours of lines moved from elsewhere.
  const original = app.scene.files.get(path).data;
  app.touch(path, window.__edit(path, at, 6, 0, 0), false);
  await window.__check.step(2);
  app.touch(path, original);
  // Into the arrival: the new lines at their greenest.
  await window.__check.step(0.4);
});
await textIn();
await page.evaluate(() => window.__check.step(0));
await shoot('screenshot-code.webp');

// --- The history: a real commit of the demo, its real files. ----------------
const repo = join('.demo-src', 'pathsim');
const log = execFileSync('git', ['-C', repo, 'log', '--first-parent', '-n', '40', '--format=%H%x1f%ct%x1f%an%x1f%s'])
  .toString().trim().split('\n').map((l) => {
    const [sha, time, author, subject] = l.split('\x1f');
    return { sha, time: Number(time), author, subject };
  });
const shown = log.findIndex((c) => c.sha.startsWith('4055017'));
const touchedBy = (i) => execFileSync('git', ['-C', repo, 'diff', '--name-only', `${log[i].sha}^1`, log[i].sha])
  .toString().trim().split('\n');
const touched = touchedBy(shown);
await open('pathsim');
await takeOver();
await page.evaluate(async ({ log, shown, touched }) => {
  const history = window.__sanity.history;
  history.commits = log;
  history.at = shown;
  history.target = shown;
  const app = window.__sanity.app;
  // The whole project: the commit's four files are in tests and src, far
  // apart, and the box around them is most of it anyway.
  app.fit(0);
  await window.__check.step(0.1);
  await window.__batch(touched, 20, 9, 12, 2);
  await window.__check.step(0.34);
}, { log, shown, touched });
await shoot(null, 'sanity-history.png');

// --- Search, over names and contents. ----------------------------------------
await open('pathsim');
await page.evaluate(() => window.__sanity.app.fit(0));
await page.keyboard.press('/');
await page.keyboard.type('integrator');
// The names match at once and the contents a moment later, from the
// backend's search; the count settles once they are in.
let last = '';
for (let i = 0; i < 40; i++) {
  await page.waitForTimeout(250);
  const now = await page.evaluate(() => document.querySelector('.count')?.textContent ?? '');
  if (now === last && /\/\d{2,}/.test(now)) break;
  last = now;
}
await settled(page);
await shoot('screenshot-search.webp');

// --- Pictures and the first pages of PDFs. -----------------------------------
await open('rslab');
await page.evaluate(async () => {
  const app = window.__sanity.app;
  // The directory with the most pictures in it, with some of its
  // neighbourhood.
  const d = window.__check.pictureDir();
  const grow = 0.6;
  app.cam.fit(d.x - d.w * grow, d.y - d.h * grow, d.x + d.w * (1 + grow), d.y + d.h * (1 + grow), 0);
  for (let i = 0; i < 20; i++) {
    app.invalidate();
    await new Promise((r) => requestAnimationFrame(r));
  }
  await app.scene.media?.settled();
});
await settled(page);
await shoot('screenshot-pictures.webp');

async function animate(name, [width, height], play, arg = {}) {
  frames = { dir: mkdtempSync(join(tmpdir(), 'sanity-anim-')), count: 0 };
  await page.evaluate(play, { ...arg, width, height, fps: ANIM.fps });
  const pngs = readdirSync(frames.dir).sort().map((f) => join(frames.dir, f));
  const bytes = pngs.map((p) => readFileSync(p));
  const args = ['-loop', '0', '-lossy', '-d', String(Math.round(1000 / ANIM.fps))];
  pngs.forEach((p, i) => args.push('-q', String(bytes[i].equals(bytes[i + 1] ?? bytes[i]) ? ANIM.quality.still : ANIM.quality.moving), p));
  const out = join(OUT, name);
  execFileSync('img2webp', [...args, '-o', out]);
  rmSync(frames.dir, { recursive: true });
  console.log(`${name}: ${width} by ${height}, ${pngs.length} frames, ${(statSync(out).size / 1e6).toFixed(2)} MB`);
}

await open('pathsim');
await takeOver();
await animate('anim-changes.webp', [1280, 800], async ({ width, height, fps }) => {
  const app = window.__sanity.app;
  const dir = 'src/pathsim/blocks';
  app.beginCapture(width, height);
  const d = app.layout.dirs.find((x) => x.path === dir);
  app.cam.fit(d.x, d.y, d.x + d.w, d.y + d.h, 0.02);
  await app.captureSettle();
  const saves = [
    [['scope.py'], 120, 0, 18, 4],
    [['integrator.py', 'lti.py', 'ctrl.py'], 40, 30, 24, 2],
    [['sources.py', 'math.py'], 200, 40, 16, 6],
    [['noise.py', 'scope.py'], 120, 180, 12, 8],
  ].map(([names, ...edit]) => [names.map((n) => `${dir}/${n}`), ...edit]);
  const before = [...new Set(saves.flatMap(([paths]) => paths))].map((p) => [p, app.scene.files.get(p).data]);
  await window.__shoot(0.6, fps);
  for (const [paths, ...edit] of saves) {
    await window.__batch(paths, ...edit);
    await window.__shoot(1, fps);
  }
  await app.applyBatch(before, [], async () => {}, true);
  await window.__shoot(2.6, fps);
  app.endCapture();
});

await open('pathsim');
await takeOver();
await animate('anim-zoom.webp', [960, 600], async ({ width, height, fps }) => {
  const app = window.__sanity.app;
  app.beginCapture(width, height);
  const whole = { x: app.cam.x, y: app.cam.y, zoom: app.cam.zoom };
  const code = window.__lines('src/pathsim/blocks/scope.py', 60);
  await app.captureSettle();
  await window.__shoot(0.6, fps);
  app.cam.flyTo(code.x, code.y, code.zoom, 1.8);
  await window.__shoot(3.2, fps);
  app.cam.flyTo(whole.x, whole.y, whole.zoom, 1.4);
  await window.__shoot(1.8, fps);
  app.endCapture();
});

const newest = log.findIndex((c) => c.sha.startsWith('b175cc6'));
const replay = { log, from: newest + 5, to: newest, touched: log.map((_, i) => (i >= newest && i <= newest + 5 ? touchedBy(i) : [])) };
await open('pathsim');
await takeOver();
await animate('anim-history.webp', [1280, 800], async ({ log, from, to, touched, width, height, fps }) => {
  const history = window.__sanity.history;
  history.commits = log;
  const V = await import('/src/lib/video.ts');
  const source = {
    go: async (i) => {
      history.at = i;
      history.target = i;
      await window.__batch(touched[i], 20, 9, 12, 2);
    },
    caption: (i) => V.commitLine(log[i]),
  };
  await V.playReplay(window.__sanity.app, V.planReplay(from, to, 8, fps), source, width, height, fps, (canvas) => window.__keep(canvas.toDataURL('image/png')));
}, replay);

await browser.close();

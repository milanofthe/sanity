import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, openDemo, settled, withPageHelpers } from './browser.mjs';

const OUT = process.env.SANITY_OUT ?? 'assets';
const HOME = process.env.SANITY_HOME_OUT ?? null;
const ANIM = { fps: 20, quality: { still: 90, moving: 40 } };
const WEBP_QUALITY = 0.9;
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
  await openDemo(page, demo);
  await settled(page);
}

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

const textIn = () => page.evaluate(async () => {
  await window.__check.step(0);
  await window.__sanity.app.lastSource?.ready?.();
  await window.__check.step(0);
});

async function shoot(name, homeName = null) {
  const png = await page.screenshot();
  if (name) {
    const webp = await page.evaluate(async ({ b64, quality }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/webp', quality).split(',')[1];
    }, { b64: png.toString('base64'), quality: WEBP_QUALITY });
    writeFileSync(join(OUT, name), Buffer.from(webp, 'base64'));
  }
  if (HOME && homeName) writeFileSync(join(HOME, homeName), png);
  console.log([name, HOME && homeName].filter(Boolean).join(' and '));
}

await open('pathsim');
await takeOver();
await page.evaluate(async () => {
  window.__sanity.app.fit(0);
  await window.__check.step(0.1);
});
await shoot('screenshot-project.webp');

await open('pathsim');
await takeOver();
await page.evaluate(async () => {
  const app = window.__sanity.app;
  const d = app.layout.dirs.find((x) => x.path === 'src/pathsim');
  app.cam.fit(d.x, d.y, d.x + d.w, d.y + d.h, 0.02);
  await window.__check.step(0.1);
  await window.__batch([
    'src/pathsim/blocks/scope.py', 'src/pathsim/simulation.py', 'src/pathsim/events/schedule.py',
    'src/pathsim/solvers/esdirk43.py', 'src/pathsim/blocks/lti.py',
  ], 30, 17, 14, 4);
  const waveHalfwayS = 0.36;
  await window.__check.step(waveHalfwayS);
});
await shoot(null, 'sanity-change.png');

await open('pathsim');
await takeOver();
await page.evaluate(async () => {
  const app = window.__sanity.app;
  const path = 'src/pathsim/blocks/scope.py';
  app.setDirLabels(false);
  const at = 60;
  Object.assign(app.cam, window.__lines(path, at));
  await window.__check.step(0.1);
  const original = app.scene.files.get(path).data;
  app.touch(path, window.__edit(path, at, 6, 0, 0), false);
  await window.__check.step(2);
  app.touch(path, original);
  const arrivalPeakS = 0.4;
  await window.__check.step(arrivalPeakS);
});
await textIn();
await page.evaluate(() => window.__check.step(0));
await shoot('screenshot-code.webp');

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
  app.fit(0);
  await window.__check.step(0.1);
  await window.__batch(touched, 20, 9, 12, 2);
  await window.__check.step(0.34);
}, { log, shown, touched });
await shoot(null, 'sanity-history.png');

await open('pathsim');
await page.evaluate(() => window.__sanity.app.fit(0));
await page.keyboard.press('/');
await page.keyboard.type('integrator');
async function searchCountSettled() {
  let last = '';
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(250);
    const now = await page.evaluate(() => document.querySelector('.count')?.textContent ?? '');
    if (now === last && /\/\d{2,}/.test(now)) return;
    last = now;
  }
}
await searchCountSettled();
await settled(page);
await shoot('screenshot-search.webp');

await open('rslab');
await page.evaluate(async () => {
  const app = window.__sanity.app;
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
  // https://developers.google.com/speed/webp/docs/img2webp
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

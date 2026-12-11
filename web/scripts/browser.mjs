import { chromium, webkit } from 'playwright';
import { existsSync, readdirSync } from 'node:fs';
import { decodePng } from './png.mjs';

export const base = process.env.SANITY_URL ?? 'http://localhost:5183';
export const src = process.env.SANITY_SRC ?? 'fixture=fixture';

const CACHE_ROOT = {
  darwin: `${process.env.HOME}/Library/Caches/ms-playwright`,
  linux: `${process.env.XDG_CACHE_HOME ?? `${process.env.HOME}/.cache`}/ms-playwright`,
};
const NATIVE_ANGLE_BACKEND = { darwin: 'metal', linux: 'gl' };
const CHROME_IN_BUILD = {
  darwin: [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: ['chrome-linux64/chrome', 'chrome-linux/chrome'],
};

export function chromiumPath() {
  if (process.env.SANITY_CHROME) return process.env.SANITY_CHROME;
  const cacheRoot = CACHE_ROOT[process.platform];
  const names = CHROME_IN_BUILD[process.platform];
  if (!cacheRoot || !existsSync(cacheRoot)) return undefined;
  for (const d of readdirSync(cacheRoot)
    .filter((x) => /^chromium-\d+$/.test(x))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))) {
    for (const c of names.map((n) => `${cacheRoot}/${d}/${n}`)) {
      if (existsSync(c)) return c;
    }
  }
  return undefined;
}

export async function launch({ args = [], headless } = {}) {
  const head = headless ?? process.env.SANITY_HEADED !== '1';
  // The engine of the desktop app: https://v2.tauri.app/reference/webview-versions/
  if (process.env.SANITY_ENGINE === 'webkit') return webkit.launch({ headless: head });
  return chromium.launch({
    executablePath: chromiumPath(),
    headless: head,
    args: ['--use-gl=angle', `--use-angle=${NATIVE_ANGLE_BACKEND[process.platform] ?? 'default'}`, ...args],
  });
}

const INDEXING_TIMEOUT_MS = 180000;
const DEMO_TIMEOUT_MS = 60000;

export async function openApp({
  width = 900,
  height = 600,
  source = src,
  quiet = false,
} = {}) {
  const browser = await launch();
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  if (!quiet) page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
  await loadApp(page, source);
  await settled(page);
  return { browser, page };
}

export async function loadApp(page, source = src) {
  await page.goto(`${base}/?${source}`, { waitUntil: 'load' });
  await page.waitForFunction(
    () => {
      const t = document.querySelector('footer')?.textContent ?? '';
      return t.length > 0 && !t.includes('indexing');
    },
    null,
    { timeout: INDEXING_TIMEOUT_MS },
  );
}

export async function openDemo(page, repo) {
  await page.goto(`${base}/?demo=${repo}`, { waitUntil: 'load' });
  const ok = await page
    .waitForFunction(
      () => {
        const t = document.querySelector('footer')?.textContent ?? '';
        return t.includes('files') && !t.includes('indexing');
      },
      null,
      { timeout: DEMO_TIMEOUT_MS },
    )
    .then(() => true)
    .catch(() => false);
  if (!ok) {
    console.log('no demo in this build, run `npm run demo` first: skipped');
    await page.context().browser()?.close();
    process.exit(0);
  }
}

function pageHelpers() {
  window.__check = {
    payload(d, order, keepState = false) {
      const spanStart = new Uint32Array(order.length + 1);
      const spans = [];
      order.forEach((i, k) => {
        spanStart[k] = spans.length;
        for (let s = d.spanStart[i]; s < d.spanStart[i + 1]; s++) spans.push(d.spans[s]);
      });
      spanStart[order.length] = spans.length;
      return {
        lineCount: order.length, langId: d.langId, flags: d.flags, spanStart,
        lineCols: Uint16Array.from(order.map((i) => d.lineCols[i])),
        lineIndent: Uint8Array.from(order.map((i) => d.lineIndent[i])),
        lineState: keepState ? Uint8Array.from(order.map((i) => d.lineState[i])) : new Uint8Array(order.length),
        spans: Uint32Array.from(spans),
      };
    },
    takeOver() {
      const app = window.__sanity.app;
      cancelAnimationFrame(app.raf);
      app.running = true;
    },
    async step(seconds) {
      const app = window.__sanity.app;
      const dt = 1 / 60;
      for (let t = 0; t < seconds - 1e-9; t += dt) {
        app.scene.advance(dt);
        app.scene.render(app.cam, dt);
        await new Promise((r) => setTimeout(r, 0));
      }
      app.scene.render(app.cam, 0);
    },
    pictureDir() {
      const { layout } = window.__sanity.app;
      const count = new Map();
      for (const f of layout.files) {
        if (!f.media) continue;
        const d = f.path.split('/').slice(0, -1).join('/');
        count.set(d, (count.get(d) ?? 0) + 1);
      }
      const best = [...count].sort((a, b) => b[1] - a[1])[0][0];
      return layout.dirs.find((x) => x.path === best);
    },
  };
}

export async function withPageHelpers(page) {
  await page.addInitScript(pageHelpers);
  await page.evaluate(pageHelpers);
}

export async function ink(page, clip) {
  const png = decodePng(await page.screenshot({ type: 'png', clip }));
  const counts = new Map();
  for (let i = 0; i < png.data.length; i += 4) {
    const key = (png.data[i] << 16) | (png.data[i + 1] << 8) | png.data[i + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let top = 0;
  for (const c of counts.values()) top = Math.max(top, c);
  return { ink: 1 - top / (png.width * png.height), colours: counts.size };
}

export function camera(page) {
  return page.evaluate(() => {
    const c = window.__sanity.app.cam;
    return { x: c.x, y: c.y, zoom: c.zoom };
  });
}

export async function settled(page, timeout = 30000) {
  await page.evaluate(() => window.__sanity?.ready?.()).catch(() => {});
  await page
    .waitForFunction(() => window.__sanity?.app?.settling?.() === false, null, { timeout })
    .catch(() => {});
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

export async function zoomForPanels(page, min = 20, stops = [6, 4.5, 3, 2, 1.4, 1, 0.7]) {
  return page.evaluate(
    async ([min, stops]) => {
      const app = window.__sanity.app;
      for (const ppl of stops) {
        window.__sanity.zoomTo(ppl / 14);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (app.stats.visibleFiles >= min) return app.stats.visibleFiles;
      }
      return app.stats.visibleFiles;
    },
    [min, stops],
  );
}

export async function frameOnScreen(page) {
  await page.evaluate(() => {
    window.__sanity?.app?.invalidate?.();
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await page.waitForTimeout(40);
}

export function frameLine(s) {
  const f = s.scene;
  const ms = (x) => x.toFixed(1);
  return (
    `frame gap ${ms(s.gapMs)} | upload ${s.uploads} in ${ms(s.uploadMs)} | advance ${ms(s.advanceMs)}`
    + ` | draw ${ms(f.cpuMs)} | tiles ${f.tiles} in ${ms(f.tileMs)} | rest ${ms(f.restMs)}`
    + ` | detail ${f.detailWrites} in ${ms(f.streamMs)} | pictures ${ms(s.pictureMs)}`
    + ` | ${f.far ? 'far' : 'live'} level ${f.tileLevel} | ${f.rectQuads} rects`
  );
}

export async function streamFrames(page, print = true) {
  const frames = [];
  await page.exposeFunction('__frame', (s) => {
    frames.push(s);
    if (print) console.log(frameLine(s));
  });
  return frames;
}

export async function canvasBox(page) {
  return page.evaluate(() => {
    const b = document.querySelector('canvas').getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  });
}

export async function canvasShot(page) {
  await frameOnScreen(page);
  const box = await canvasBox(page);
  return decodePng(await page.screenshot({ clip: { x: box.x, y: box.y, width: box.w, height: box.h } }));
}

export function meanDifference(a, b) {
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    sum += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1])
      + Math.abs(a.data[i + 2] - b.data[i + 2]);
  }
  return sum / ((a.data.length / 4) * 3);
}

export function pixelDiff(A, B, threshold = 20, rect = null) {
  const x0 = rect ? Math.max(0, Math.floor(rect.x)) : 0;
  const y0 = rect ? Math.max(0, Math.floor(rect.y)) : 0;
  const x1 = rect ? Math.min(A.width, Math.ceil(rect.x + rect.w)) : A.width;
  const y1 = rect ? Math.min(A.height, Math.ceil(rect.y + rect.h)) : A.height;
  let changed = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * A.width + x) * 4;
      const d =
        Math.abs(A.data[i] - B.data[i]) +
        Math.abs(A.data[i + 1] - B.data[i + 1]) +
        Math.abs(A.data[i + 2] - B.data[i + 2]);
      if (d > threshold) changed++;
    }
  }
  return changed;
}

import { base, launch, settled } from './browser.mjs';

const SIZES = (process.env.SANITY_SCALE ?? '10000,30000').split(',').map(Number);
const EMPTY_VIEW_MAX_MS = 0.3;
const MAX_FRAMES_TO_ARRIVE = 600;
const PAN_FRAMES = 21;
const SOME_PANELS = 1000;

console.log(
  `frame cost by what is on screen, for projects of ${SIZES.join(' and ')} files (SANITY_SCALE): ` +
    'an empty view, one panel filling it, about a thousand panels and the whole project',
);
const browser = await launch();
let failures = 0;

for (const n of SIZES) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  await page.goto(`${base}/?files=${n}&lines=100`, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.__sanity?.app?.layout), null, { timeout: 600000 });
  await settled(page, 600000);
  await page.waitForTimeout(1000);

  const r = await page.evaluate(async ([maxArrive, panFrames, somePanels]) => {
    const app = window.__sanity.app;
    const root = app.layout.root;
    const frames = async (n) => {
      for (let i = 0; i < n; i++) {
        app.invalidate();
        await new Promise((q) => requestAnimationFrame(q));
      }
    };
    const medianPanCostOnceArrived = async (zoom, x, y) => {
      app.cam.zoom = zoom;
      app.cam.x = x;
      app.cam.y = y;
      let streamed = 0;
      for (let i = 0; i < maxArrive; i++) {
        await frames(1);
        streamed += app.scene.stats.streamMs;
        if (i > 2 && !app.scene.residency.streamPending && !app.scene.farView.tilesPending) break;
      }
      const xs = [];
      for (let i = 0; i < panFrames; i++) {
        app.cam.x += 1 / zoom;
        await frames(1);
        xs.push(app.scene.stats.cpuMs);
      }
      xs.sort((a, b) => a - b);
      const d = app.scene.residency.detailStats();
      return {
        ms: xs[xs.length >> 1], streamed, visible: app.scene.stats.visibleFiles,
        detail: d.bytes, detailed: d.files,
      };
    };
    const fit = Math.min(app.cam.vw / root.w, app.cam.vh / root.h);
    const outsideAtReadingZoom = await medianPanCostOnceArrived(1, root.w * 3, root.h * 3);
    const mid = app.layout.files[app.layout.files.length >> 1];
    const one = await medianPanCostOnceArrived(Math.min(app.cam.vw / mid.w, app.cam.vh / mid.h), mid.x + mid.w / 2, mid.y + mid.h / 2);
    const k = Math.sqrt(Math.min(1, somePanels / app.layout.files.length));
    const some = await medianPanCostOnceArrived(fit / k, root.w / 2, root.h / 2);
    const all = await medianPanCostOnceArrived(fit, root.w / 2, root.h / 2);
    return {
      empty: outsideAtReadingZoom, one, some, all,
      tex: app.scene.residency.textures.stats().bytes, layoutMs: app.freshLayout.ms,
    };
  }, [MAX_FRAMES_TO_ARRIVE, PAN_FRAMES, SOME_PANELS]);

  const f = (x) =>
    `${x.ms.toFixed(2)} ms (${x.visible} panels, ${x.streamed.toFixed(0)} ms streaming` +
    ` to ${(x.detail / 1e6).toFixed(0)} MB of detail for ${x.detailed})`;
  console.log(
    `${String(n).padStart(7)} files  empty ${r.empty.ms.toFixed(2)} ms · one panel ${f(r.one)} · some ${f(r.some)} · all ${f(r.all)}` +
      ` · overview texture ${(r.tex / 1e6).toFixed(0)} MB allocated · layout ${r.layoutMs.toFixed(0)} ms`,
  );
  if (r.empty.ms > EMPTY_VIEW_MAX_MS) {
    console.log(
      `FAIL  ${n} files: ${r.empty.ms.toFixed(2)} ms a frame with nothing in view, over ${EMPTY_VIEW_MAX_MS}, ` +
        "so the project's size leaks into a frame that has nothing to draw",
    );
    failures++;
  }
  await page.close();
}

await browser.close();
console.log(failures === 0 ? '\na frame costs what is on screen' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

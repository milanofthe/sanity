// The far view: the canvas drawn from tiles while moving and from a rest
// image while still, once a project has more panels in view than are worth
// drawing one by one; see far.ts.
//
// Three things have to hold, and the other checks cannot see any of them,
// since they all run on projects too small to reach the far view:
//
//   at rest    the picture is the live picture. The rest image is the live
//              frame rendered once, so anything more than rounding between
//              the two is a bug in how it is placed or what it leaves out.
//   moving     the tiles cover the view and sit where the panels are. They
//              are softer than the live frame by construction, resampled
//              twice, but a hole or an offset is far outside that.
//   cost       a frame at rest costs next to nothing, which is the point.
import { base, canvasShot, launch, meanDifference, pixelDiff, settled, withPageHelpers } from './browser.mjs';
import { UPLOAD_BUDGET_MS } from '../src/lib/metrics.ts';

const FILES = Number(process.env.SANITY_FAR_FILES ?? 10000);

/**
 * Mean difference per channel, 0 to 255, against the live frame.
 *
 * Measured at ten thousand files, once the overview detail has streamed in:
 * 0.00 at rest, and 6.9 from tiles while moving. Before the detail kept
 * streaming at rest, the rest image was drawn from the smallest level and
 * came out 12.9 off.
 */
const REST_LIMIT = 1.5;
const MOVING_LIMIT = 12;

/** Milliseconds a frame at rest may cost, against 5.3 drawing every panel. */
const REST_MS = 1.0;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
await withPageHelpers(page);
await page.goto(`${base}/?files=${FILES}&lines=100`, { waitUntil: 'load' });
await page.waitForFunction(() => Boolean(window.__sanity?.app?.layout), null, { timeout: 600000 });
await settled(page, 600000);

const clockStep = await page.evaluate(() => {
  const steps = [];
  let was = performance.now();
  while (steps.length < 101) {
    const now = performance.now();
    if (now === was) continue;
    steps.push(now - was);
    was = now;
  }
  return steps.sort((a, b) => a - b)[50];
});
const STREAM_LATE_LIMIT_MS = UPLOAD_BUDGET_MS + 2 * clockStep;

/** The same view drawn three ways: live, far at rest, far while moving. */
const shot = async (mode) => {
  const ms = await page.evaluate(async (mode) => {
    const app = window.__sanity.app;
    const s = app.scene;
    const root = app.layout.root;
    s.farView.tiled = mode !== 'live';
    app.cam.zoom = Math.min(app.cam.vw / root.w, app.cam.vh / root.h) * 1.5;
    app.cam.x = root.w * 0.45;
    app.cam.y = root.h * 0.45;
    // Until nothing is streaming in any more, so each way draws with the
    // same overview detail. A fixed number of frames compared two different
    // amounts of it and measured anything from 1.5 to 2.6.
    // Ten quiet frames in a row: WebKit's timers are coarser, and a single
    // quiet frame there was sometimes one between two tiles being made.
    let quiet = 0;
    for (let i = 0; i < 1200 && quiet < 10; i++) {
      app.invalidate();
      await new Promise((q) => requestAnimationFrame(q));
      quiet = !s.residency.streamPending && !s.farView.tilesPending ? quiet + 1 : 0;
    }
    // What a frame here costs once it is settled: the median of a few, since
    // the last one of the settling may be the rest image being drawn again.
    const costs = [];
    for (let i = 0; i < 11; i++) {
      app.invalidate();
      await new Promise((q) => requestAnimationFrame(q));
      costs.push(s.stats.cpuMs);
    }
    costs.sort((a, b) => a - b);
    const cost = costs[5];
    if (mode === 'moving') {
      // The camera counts as moving when it differs from the last frame's.
      // Every frame until the screenshot is made to think it did, without
      // moving it, since the frames the screenshot waits for would otherwise
      // be at rest again.
      const render = s.render.bind(s);
      s.render = (cam, dt) => {
        s.camWas.x = Number.NaN;
        render(cam, dt);
      };
      s.restoreRender = () => { s.render = render; };
      app.invalidate();
      await new Promise((q) => requestAnimationFrame(q));
    }
    return cost;
  }, mode);
  const png = await canvasShot(page);
  const far = await page.evaluate(() => {
    const s = window.__sanity.app.scene;
    s.restoreRender?.();
    delete s.restoreRender;
    return s.farView.far;
  });
  return { ms, far, png };
};

await page.evaluate(() => {
  const s = window.__sanity.app.scene.residency;
  const stream = s.stream.bind(s);
  const write = s.write.bind(s);
  let lastStart = 0;
  window.__streamLate = { worst: 0, frames: 0, waiting: 0 };
  s.write = (...a) => {
    lastStart = performance.now();
    return write(...a);
  };
  s.stream = (frame) => {
    const t0 = performance.now();
    const late = window.__streamLate;
    late.waiting = Math.max(late.waiting, s.wanted.size);
    lastStart = t0;
    stream(frame);
    late.worst = Math.max(late.worst, lastStart - t0);
    if (lastStart > t0) late.frames++;
  };
});

let failures = 0;
const rest = await shot('rest');
const live = await shot('live');
const moving = await shot('moving');
const late = await page.evaluate(() => window.__streamLate);

const restRender = (change) => page.evaluate(async (change) => {
  const app = window.__sanity.app;
  const s = app.scene;
  const drawView = s.drawView.bind(s);
  let damage = null;
  s.drawView = (cam, dt, opts) => {
    if (opts.damage) damage = opts.damage;
    return drawView(cam, dt, opts);
  };
  if (change) {
    const [vx0, vy0, vx1, vy1] = app.cam.visibleRect(0);
    const inView = [...s.files.values()].filter((f) => !f.node.stub && f.data.lineCount > 1
      && f.node.x > vx0 && f.node.y > vy0 && f.node.x + f.node.w < vx1 && f.node.y + f.node.h < vy1);
    for (const f of [inView[0], inView[inView.length - 1]]) {
      const order = Array.from({ length: f.data.lineCount }, (_, i) => f.data.lineCount - 1 - i);
      s.ensure(f.node, window.__check.payload(f.data, order, true));
    }
  } else {
    s.farView.damageRest();
  }
  for (let i = 0; i < 120 && !damage; i++) {
    app.invalidate();
    await new Promise((q) => requestAnimationFrame(q));
  }
  s.drawView = drawView;
  const whole = damage && damage.every((v) => !Number.isFinite(v));
  return { drawn: damage !== null, whole };
}, change);
await shot('rest');
await page.evaluate(() => {
  const s = window.__sanity.app.scene.residency;
  s.streamWas = s.stream;
  s.stream = () => {};
});
const unchanged = await canvasShot(page);
const partial = await restRender(true);
const partialPng = await canvasShot(page);
const full = await restRender(false);
const fullPng = await canvasShot(page);
await page.evaluate(() => {
  const s = window.__sanity.app.scene.residency;
  s.stream = s.streamWas;
});
const changedPixels = pixelDiff(unchanged, partialPng, 0);
const partialOff = pixelDiff(partialPng, fullPng, 0);

const restDiff = meanDifference(rest.png, live.png);
const movingDiff = meanDifference(moving.png, live.png);
const report = (ok, text) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  if (!ok) failures++;
};
report(rest.far && moving.far, `the view is drawn far (${FILES} files)`);
report(restDiff <= REST_LIMIT, `at rest, ${restDiff.toFixed(2)} off the live frame`);
report(movingDiff <= MOVING_LIMIT, `moving, from tiles, ${movingDiff.toFixed(2)} off the live frame`);
report(rest.ms <= REST_MS, `a frame at rest costs ${rest.ms.toFixed(2)} ms, drawn live ${live.ms.toFixed(2)}`);
report(
  partial.drawn && !partial.whole && full.whole && changedPixels > 0 && partialOff === 0,
  `two panels changed at rest: ${changedPixels} pixels changed, and the rest image redrawn in part`
    + ` is ${partialOff} pixels off a full render`,
);
report(
  late.frames > 0 && late.worst <= STREAM_LATE_LIMIT_MS,
  `the last write of a frame starts at most ${late.worst.toFixed(1)} ms into its streaming,`
    + ` over ${late.frames} frames with up to ${late.waiting} panels waiting, against a budget of`
    + ` ${UPLOAD_BUDGET_MS} ms and a clock step of ${clockStep.toFixed(3)} ms`,
);

await browser.close();
console.log(failures === 0 ? '\nthe far view is the live view, for less' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

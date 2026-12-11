import { openApp } from './browser.mjs';

const { browser, page } = await openApp({ source: process.env.SANITY_SRC ?? 'fixture=fixture' });

const measure = await page.evaluate(async (plan) => {
  const app = window.__sanity.app;
  const { computeLayout, decoded } = window.__sanity;
  const source = app.lastSource;
  const view = { w: app.cam.vw, h: app.cam.vh };
  const files = decoded();

  const baseEntries = source.entries.map((e) => ({ ...e, lineCols: files.get(e.path)?.lineCols }));

  const grow = (entries, path, lines) => entries.map((e) => {
    if (e.path !== path || !e.lineCols) return e;
    const next = new Uint16Array(Math.max(1, e.lineCols.length + lines));
    next.set(lines >= 0 ? e.lineCols : e.lineCols.slice(0, next.length));
    for (let k = e.lineCols.length; k < next.length; k++) next[k] = 30;
    return { ...e, lineCols: next, lineCount: next.length };
  });
  const added = (path) => ({
    path, lineCount: 40, maxCols: 60, clipCols: 80, lineCols: new Uint16Array(40).fill(30),
  });

  const centresInCanvasUnits = (layout) => {
    const [x0, y0, x1, y1] = layout.bounds;
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    return new Map(
      layout.files.map((f) => [f.path, [(f.x + f.w / 2 - x0) / w, (f.y + f.h / 2 - y0) / h]]),
    );
  };

  const RESCALE_NOT_A_MOVE = 0.005;
  const moved = (a, b) => {
    const ca = centresInCanvasUnits(a);
    const cb = centresInCanvasUnits(b);
    let n = 0;
    let both = 0;
    let far = 0;
    for (const [path, p] of ca) {
      const q = cb.get(path);
      if (!q) continue;
      both++;
      const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d > RESCALE_NOT_A_MOVE) n++;
      far = Math.max(far, d);
    }
    return { share: n / Math.max(1, both), far };
  };

  const baseLayout = computeLayout(baseEntries, view);
  const text = baseEntries.filter((e) => e.lineCols && !e.media && !e.stub);
  const results = [];
  for (const { label, lines, add, remove } of plan) {
    const fresh = [];
    const carried = [];
    for (const i of [0, 7, 19, 41, 83, 150, 230, 320]) {
      const e = text[i % text.length];
      let entries;
      if (add) entries = [...baseEntries, added(e.path.replace(/[^/]+$/, '') + 'freshly-written-file.ts')];
      else if (remove) entries = baseEntries.filter((x) => x.path !== e.path);
      else entries = grow(baseEntries, e.path, lines);
      fresh.push(moved(baseLayout, computeLayout(entries, view)));
      carried.push(moved(baseLayout, computeLayout(entries, view, baseLayout)));
    }
    const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
    const share = (v) => v.map((m) => m.share);
    const far = (v) => v.map((m) => m.far);
    results.push({
      label,
      fresh: median(share(fresh)), freshWorst: Math.max(...share(fresh)),
      freshFar: median(far(fresh)),
      carried: median(share(carried)), carriedWorst: Math.max(...share(carried)),
      carriedFar: median(far(carried)),
    });
  }

  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  let entries = baseEntries;
  let layout = baseLayout;
  const steps = [];
  let freshTaken = 0;
  let worstGap = 0;
  let worstStretch = 0;
  const stretchP95 = (l) => {
    const v = l.files.filter((f) => !f.stub).map((f) => Math.max(f.w, f.h) / Math.max(1, Math.min(f.w, f.h)));
    v.sort((x, y) => x - y);
    return v[Math.floor((v.length - 1) * 0.95)];
  };
  for (let step = 0; step < 60; step++) {
    const pick = entries.filter((e) => e.lineCols && !e.media && !e.stub);
    const e = pick[Math.floor(rand() * pick.length)];
    const r = rand();
    if (r < 0.2) entries = [...entries, added(e.path.replace(/[^/]+$/, '') + `walk-${step}.ts`)];
    else if (r < 0.35) entries = entries.filter((x) => x.path !== e.path);
    else entries = grow(entries, e.path, Math.round((rand() - 0.4) * 120));
    const next = computeLayout(entries, view, layout);
    if (!next.continued) freshTaken++;
    const stats = (l) => window.__sanity.layoutStats(l);
    const scratch = computeLayout(entries, view);
    worstGap = Math.max(worstGap, stats(scratch).fill - stats(next).fill);
    worstStretch = Math.max(worstStretch, stretchP95(next) / stretchP95(scratch));
    steps.push(moved(layout, next).share);
    layout = next;
  }
  steps.sort((a, b) => a - b);

  let drift = baseEntries;
  let driftLayout = baseLayout;
  const text2 = () => drift.filter((e) => e.lineCols && !e.media && !e.stub);
  const hot = text2().filter((_, i) => i % 17 === 3).slice(0, 6).map((e) => e.path);
  const hotDir = hot[0].replace(/[^/]+$/, '');
  for (let step = 0; step < 150; step++) {
    const r = rand();
    if (r < 0.15) drift = [...drift, added(`${hotDir}drift-${step}.ts`)];
    else if (r < 0.7) {
      const p = hot[Math.floor(rand() * hot.length)];
      if (drift.some((e) => e.path === p)) drift = grow(drift, p, Math.round(rand() * 150));
    } else {
      const t = text2();
      drift = grow(drift, t[Math.floor(rand() * t.length)].path, Math.round((rand() - 0.5) * 80));
    }
    driftLayout = computeLayout(drift, view, driftLayout);
  }
  const driftStretch = stretchP95(driftLayout) / stretchP95(computeLayout(drift, view));

  return {
    driftStretch,
    panels: baseLayout.files.length,
    results,
    walk: {
      median: steps[Math.floor(steps.length / 2)],
      p90: steps[Math.floor(steps.length * 0.9)],
      freshTaken,
      steps: steps.length,
      worstGap,
      worstStretch,
    },
  };
}, [
  { label: '+5 lines', lines: 5 },
  { label: '+50 lines', lines: 50 },
  { label: '-30 lines', lines: -30 },
  { label: '+2000 lines', lines: 2000 },
  { label: 'a new file', add: true },
  { label: 'a file gone', remove: true },
]);

let failures = 0;
const STRETCH_LIMIT = 2.5;
const pct = (v) => `${(v * 100).toFixed(1).padStart(5)}%`;
console.log('share of panels that change place, median and worst of 8 files, and how far');
console.log('the furthest one goes, as a share of the canvas:');
console.log('                from scratch               carried over');
for (const r of measure.results) {
  console.log(
    `${r.label.padEnd(14)}  ${pct(r.fresh)} ${pct(r.freshWorst)} ${pct(r.freshFar)}      ` +
      `${pct(r.carried)} ${pct(r.carriedWorst)} ${pct(r.carriedFar)}`,
  );
}
const w = measure.walk;
console.log(
  `a walk of ${w.steps} changes: median ${pct(w.median)} of panels move per step, 90th percentile ${pct(w.p90)}; ` +
    `laid out from scratch ${w.freshTaken} times; fill at worst ${(w.worstGap * 100).toFixed(1)} points under scratch`,
);

const SMALL_PROJECT_PANELS = 100;
const WALK_MEDIAN_LIMIT = 0.1;
const at = (label) => measure.results.find((r) => r.label === label);
const small = measure.panels < SMALL_PROJECT_PANELS;
for (const [label, most, far] of [['+5 lines', 0.02, 0.02], ['a new file', 0.15, 0.05]]) {
  const r = at(label);
  if (!r) continue;
  if (small ? r.carriedFar > far : r.carried > most) {
    console.log(
      small
        ? `FAIL  ${label} moves a panel ${pct(r.carriedFar)} of the canvas carried over, more than ${pct(far)}`
        : `FAIL  ${label} moves ${pct(r.carried)} of panels carried over, more than ${pct(most)}`,
    );
    failures++;
  } else {
    console.log(`ok    ${label}, carried over, moves ${small ? `no panel further than ${pct(far)}` : `under ${pct(most)} of panels`}`);
  }
}
const stretch = Math.max(w.worstStretch, measure.driftStretch);
if (!(stretch <= STRETCH_LIMIT)) {
  console.log(`FAIL  carried over, the panels drifted to ${stretch.toFixed(2)} times a fresh layout's stretch`);
  failures++;
} else {
  console.log(`ok    carried over, the panels stay within ${stretch.toFixed(2)} times a fresh layout's stretch`);
}
if (!small && w.median > WALK_MEDIAN_LIMIT) {
  console.log(`FAIL  a step of the walk moves a median ${pct(w.median)} of panels`);
  failures++;
}

const cost = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const source = app.lastSource;
  const run = async () => {
    const t0 = performance.now();
    await app.open(source, true);
    const queued = app.pending.length;
    let frames = 0;
    while (app.settling() && frames < 900) {
      await new Promise((r) => requestAnimationFrame(r));
      frames++;
    }
    return { queued, ms: Math.round(performance.now() - t0) };
  };
  const settleTheViewportFirst = run;
  await settleTheViewportFirst();
  return run();
});
console.log(`relaying out an unchanged list: ${cost.queued} textures queued, ${cost.ms} ms`);
if (cost.queued > 0) {
  console.log(`FAIL  ${cost.queued} textures re-uploaded for a layout that did not change`);
  failures++;
} else {
  console.log('ok    an unchanged layout costs no texture work');
}

await browser.close();
console.log(
  failures === 0
    ? '\na relayout moves what changed and costs only what changed'
    : `\n${failures} check(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);

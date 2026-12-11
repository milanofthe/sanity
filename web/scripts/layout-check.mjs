import { base, launch, settled } from './browser.mjs';

const CASES = [
  { cfg: 'files=120&lines=90', fill: 0.92, bloat: 1.05 },
  { cfg: 'files=400&lines=180', fill: 0.94, bloat: 1.05 },
  { cfg: 'files=1000&lines=300', fill: 0.95, bloat: 1.05 },
  { cfg: 'files=1200&lines=400', fill: 0.96, bloat: 1.05 },
  { cfg: 'files=2500&lines=600', fill: 0.96, bloat: 1.05 },
  { cfg: 'files=800&lines=12', fill: 0.81, bloat: 1.8 },
  { cfg: 'files=200&lines=4000', fill: 0.98, bloat: 1.1 },
  { cfg: 'files=600&lines=200&stubs=0.66', fill: 0.9, bloat: 1.25 },
  { cfg: 'files=500&lines=200&media=0.12', fill: 0.9, bloat: 1.2 },
];

const browser = await launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

let failures = 0;
const SHORT_SHARE = 3.3;
const INFLATION = 2.5;
const LAYOUT_SETTLE_MS = 1200;

for (const { cfg, fill: minFill, bloat: maxBloat } of CASES) {
  await page.goto(`${base}/?${cfg}`, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.__sanity), null, { timeout: 60000 });
  await settled(page);
  await page.waitForTimeout(LAYOUT_SETTLE_MS);
  const measured = await page.evaluate(() => window.__sanity.app.freshLayout);
  if (!measured) {
    console.log(`${cfg.padEnd(24)} NO STATS`);
    failures++;
    continue;
  }
  const { stats: st, passes, ms } = measured;
  const problems = [];
  if (st.overlaps !== 0) problems.push(`overlaps=${st.overlaps}`);
  if (st.offGrid !== 0) problems.push(`offgrid=${st.offGrid}`);
  if (st.unusable !== 0) problems.push(`unusable=${st.unusable}`);
  if (st.overflowing !== 0) problems.push(`overflowing=${st.overflowing}`);
  if (st.hiddenStubs !== 0) problems.push(`hidden=${st.hiddenStubs}`);
  if (st.escapes !== 0) problems.push(`escapes=${st.escapes}`);
  if (st.fill < minFill) problems.push(`fill=${(st.fill * 100).toFixed(1)}% < ${minFill * 100}%`);
  if (!(st.bloatP95 <= maxBloat)) problems.push(`bloat p95=${st.bloatP95.toFixed(2)} > ${maxBloat}`);
  if (!(st.shortShare <= SHORT_SHARE)) {
    problems.push(`short share=${st.shortShare.toFixed(2)} > ${SHORT_SHARE}`);
  }
  if (!(st.inflation <= INFLATION)) problems.push(`inflation=${st.inflation.toFixed(2)} > ${INFLATION}`);
  const verdict = problems.length === 0 ? 'ok' : `FAIL ${problems.join(' ')}`;
  if (problems.length) failures++;
  console.log(
    `${cfg.padEnd(24)} ${verdict.padEnd(34)} fill ${(st.fill * 100).toFixed(1)}% · aspect ${st.aspect.toFixed(2)} · ` +
      `${st.dirCount} dirs · misfits ${st.misfits} · unusable ${st.unusable} · ` +
      `overflowing ${st.overflowing} · hidden ${st.hiddenStubs} · escapes ${st.escapes} · ` +
      `overlaps ${st.overlaps} · offgrid ${st.offGrid} · mean aspect ${st.meanAspect.toFixed(2)} · ` +
      `mean cols ${st.meanCols.toFixed(1)} · ` +
      `bloat p95 ${st.bloatP95.toFixed(2)} · bloat max ${st.bloatMax.toFixed(2)} · ` +
      `short share ${st.shortShare.toFixed(2)} · breaks ${st.breaks.toFixed(1)} · ` +
      `inflation ${st.inflation.toFixed(2)} · passes ${passes} · ${ms.toFixed(0)} ms` +
      (st.overlaps > 0
        ? ` · worst ${st.worstOverlap.path} ${st.worstOverlap.children} kids in ` +
          `${st.worstOverlap.cellsW}x${st.worstOverlap.cellsH} cells`
        : ''),
  );
}

await browser.close();
console.log(failures === 0 ? '\nall layout invariants hold' : `\n${failures} case(s) failed`);
process.exit(failures === 0 ? 0 : 1);

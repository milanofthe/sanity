// Asserts the layout invariants across a range of repository sizes.
//
// Three of these are hard: no sibling overlaps, no edge off the grid, and no
// panel too narrow to draw. Fill and bloat are quality numbers rather than
// invariants, but fill regressed from 87 percent to 9 once already and bloat
// from 1 to 137, so both get floors. `misfits` is reported but not asserted:
// it counts panels narrower than the preferred width, which is cosmetic.
//
// Fill and bloat pull in opposite directions and that is the point of having
// both. Fill is the share of the canvas covered by panels, so a correction
// loop that hands a three line file ten times the area it needs *raises* fill:
// the waste moves inside a panel, where fill cannot see it. Bloat is how many
// times larger a panel is than the file needs, at the 95th percentile, and it
// sees exactly that. Neither alone says the layout is good.

import { launch, settled } from './browser.mjs';

const base = process.env.SANITY_URL ?? 'http://localhost:5183';

// Floors per case, from measurement, with a little slack. Per case rather than
// one number for all of them because the shapes differ by more than the
// quality does: a repository of 800 twelve line files spends a fifth of every
// panel's height on the one cell gap that keeps neighbouring borders apart, so
// its fill is structurally lower, and 200 files of 4000 lines each run into the
// twelve column cap, so their panels cannot fill a wide slot and the fitting
// loop buys area instead. Both are real weaknesses rather than noise; the
// numbers are here so a change that makes either worse is visible.
const CASES = [
  { cfg: 'files=120&lines=90', fill: 0.92, bloat: 1.05 },
  { cfg: 'files=400&lines=180', fill: 0.94, bloat: 1.05 },
  { cfg: 'files=1000&lines=300', fill: 0.95, bloat: 1.05 },
  { cfg: 'files=1200&lines=400', fill: 0.96, bloat: 1.05 },
  { cfg: 'files=2500&lines=600', fill: 0.96, bloat: 1.05 },
  // Pathological shapes: almost all tiny files, and a few enormous ones. In
  // the first, a twelve line file is smaller than the floor a panel has, so
  // its slot is set by that floor rather than by its content. That used to
  // show as a 95th percentile of 1.56 against 1.00 everywhere else; it is now
  // in `small bloat`, where every one of those files is counted.
  { cfg: 'files=800&lines=12', fill: 0.81, bloat: 1.8 },
  { cfg: 'files=200&lines=4000', fill: 0.98, bloat: 1.1 },
  // Two thirds of the files reduced to placeholders. Fill is structurally
  // lower here and that is the mode working: a placeholder is one line tall
  // whatever the file behind it, so a directory of them is mostly the space
  // between them. What has to hold is that none of them goes missing and that
  // the chips and the panels around them do not overlap.
  //
  // Bloat here is 1.15 rather than 0.99, and that is the column rule, not a
  // runaway: it applies to every file under about 1900 rows, not only to the
  // short ones `shortShare` covers, and with a third of the files left as
  // panels the ones it offers area to are a larger share of what is counted.
  { cfg: 'files=600&lines=200&stubs=0.66', fill: 0.9, bloat: 1.25 },
  // An eighth of the files are pictures, which is roughly what pathsim has.
  //
  // A picture's panel keeps the picture's proportion and is at most one code
  // column wide, so whatever its slot has left over stays empty. That costs
  // about two points of fill here, since the pictures are a small part of the
  // canvas; it would cost a great deal more if they were sized by area. What
  // has to hold is that nothing overlaps, nothing is unusable, and the text
  // panels around them are not bloated to make room.
  { cfg: 'files=500&lines=200&media=0.12', fill: 0.9, bloat: 1.2 },
];

const browser = await launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

let failures = 0;
/**
 * Ceiling on how much more of the canvas short files take than their lines
 * would give them; see `shortShare` in tree.ts.
 *
 * Measured across the nine shapes: 1.48, 1.66, 1.96, 2.04, 2.29, 1.07, 2.80,
 * 1.72, 1.73. Before short files were kept in fewer columns it sat between
 * 0.97 and 1.05; the preference for columns as wide as the lines added the
 * rest. The 2.80 is the case of 200 files of 4000 lines, where the handful of
 * short ones are a rounding error of the canvas.
 */
const SHORT_SHARE = 3.3;

/**
 * Ceiling on what the preferences cost the canvas as a whole; see
 * `inflation` in tree.ts.
 *
 * Measured across the nine shapes: 1.56, 1.30, 1.18, 1.12, 1.08, 2.33, 1.01,
 * 1.26, 1.26. The 2.33 is the project of 800 twelve line files, where every
 * panel is at the floor of what a panel can be and the width a line needs is
 * a large part of it. Past this is a preference running away.
 */
const INFLATION = 2.5;

for (const { cfg, fill: minFill, bloat: maxBloat } of CASES) {
  await page.goto(`${base}/?${cfg}`, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.__sanity), null, { timeout: 60000 });
  await settled(page);
  await page.waitForTimeout(1200);
  const measured = await page.evaluate(() => {
    const { app, layoutStats } = window.__sanity;
    return app.layout ? { st: layoutStats(app.layout), run: app.layoutRun } : null;
  });
  if (!measured) {
    console.log(`${cfg.padEnd(24)} NO STATS`);
    failures++;
    continue;
  }
  const { st, run } = measured;
  const problems = [];
  if (st.overlaps !== 0) problems.push(`overlaps=${st.overlaps}`);
  if (st.offGrid !== 0) problems.push(`offgrid=${st.offGrid}`);
  // misfits are cosmetic (a panel narrower than preferred); unusable is not.
  if (st.unusable !== 0) problems.push(`unusable=${st.unusable}`);
  // Lines with nowhere to go: the wrapping equivalent of clipping, and just
  // as much a loss of content.
  if (st.overflowing !== 0) problems.push(`overflowing=${st.overflowing}`);
  // A placeholder with nowhere to go is a file the view claims to be showing
  // and is not.
  if (st.hiddenStubs !== 0) problems.push(`hidden=${st.hiddenStubs}`);
  // Anything standing outside its own directory box is in somebody else's.
  if (st.escapes !== 0) problems.push(`escapes=${st.escapes}`);
  if (st.fill < minFill) problems.push(`fill=${(st.fill * 100).toFixed(1)}% < ${minFill * 100}%`);
  if (!(st.bloatP95 <= maxBloat)) problems.push(`bloat p95=${st.bloatP95.toFixed(2)} > ${maxBloat}`);
  // What short files cost the canvas for staying in fewer columns. Bounded,
  // because nothing else in this check would notice it growing.
  if (!(st.shortShare <= SHORT_SHARE)) {
    problems.push(`short share=${st.shortShare.toFixed(2)} > ${SHORT_SHARE}`);
  }
  if (!(st.inflation <= INFLATION)) problems.push(`inflation=${st.inflation.toFixed(2)} > ${INFLATION}`);
  // The pass count is reported, not asserted: the pathological case converges
  // on its last allowed pass, and the layout it produces is still valid. What
  // actually has to hold is `unusable`, `overlaps` and `offgrid`, above.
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
      `inflation ${st.inflation.toFixed(2)} · passes ${run.passes} · ${run.ms.toFixed(0)} ms` +
      (st.overlaps > 0
        ? ` · worst ${st.worstOverlap.path} ${st.worstOverlap.children} kids in ` +
          `${st.worstOverlap.cellsW}x${st.worstOverlap.cellsH} cells`
        : ''),
  );
}

await browser.close();
console.log(failures === 0 ? '\nall layout invariants hold' : `\n${failures} case(s) failed`);
process.exit(failures === 0 ? 0 : 1);

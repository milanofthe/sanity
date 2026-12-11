import { frameOnScreen, launch, loadApp, settled, src } from './browser.mjs';

const MIN_ROWS_COMPARED = 10;
const MIN_TAB_ROWS_COMPARED = 3;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const q = (process.env.SANITY_SRC ?? src).split('=');
const fixture = q[0] === 'demo' ? `demo/${q[1]}` : (q[1] ?? 'fixture');
await page.evaluate(async (name) => {
  const raw = await fetch(`/${name}/texts.json`).then((r) => r.json());
  const TAB = 4;
  const expandTabsWithoutTheAppsCode = (line) => {
    if (!line.includes('\t')) return line;
    let out = '';
    for (const ch of line) {
      if (ch === '\t') out += ' '.repeat(TAB - (out.length % TAB));
      else out += ch;
    }
    return out;
  };
  window.__raw = {};
  window.__hasTabs = {};
  for (const [path, text] of Object.entries(raw)) {
    const lines = text.split('\n');
    window.__hasTabs[path] = lines.some((l) => l.includes('\t'));
    window.__hasTabLine ??= {};
    window.__hasTabLine[path] = lines.map((l) => l.includes('\t'));
    window.__raw[path] = lines.map((l) => expandTabsWithoutTheAppsCode(l.endsWith('\r') ? l.slice(0, -1) : l));
  }
}, fixture);

const compareDrawnGlyphsToFileOnDisk = async () =>
  page.evaluate(async () => {
    const app = window.__sanity.app;
    const sc = app.scene;
    const { spanCol, spanLen, spanKind } = await import('/src/lib/canvas/data/wire.ts');
    const { metrics } = await import('/src/lib/metrics.ts');

    const STRIDE = 6;
    const drawn = new Map();
    for (let i = 0; i < sc.glyphs.count; i++) {
      const o = i * STRIDE;
      const y = Math.round(sc.glyphs.data[o + 1] * 100) / 100;
      const x = sc.glyphs.data[o];
      const kind = sc.glyphs.data[o + 3];
      if (!drawn.has(y)) drawn.set(y, []);
      drawn.get(y).push({ x, kind });
    }
    for (const list of drawn.values()) list.sort((a, b) => a.x - b.x);

    const [vx0, vy0, vx1, vy1] = app.cam.visibleRect(64);
    const report = {
      rows: 0, chars: 0, missing: 0, extra: 0, wrongKind: 0, tabRows: 0, examples: [],
    };
    const tf = { scale: 1, bx: 0, by: 0 };

    for (const f of sc.files.values()) {
      if (f.node.stub) continue;
      const n = f.node;
      if (n.x > vx1 || n.y > vy1 || n.x + n.w < vx0 || n.y + n.h < vy0) continue;
      const g = n.geom;
      const cols = g.cols;
      for (const run of sc.visibleRuns(f, vx0, vy0, vx1, vy1)) {
        const [c, colX, firstRow, lastRow] = run;
        for (let row = firstRow; row <= lastRow; row++) {
          sc.rowInfo(f, row, c);
          const line = sc.riLine;
          const text = window.__raw[n.path]?.[line];
          if (text === undefined) continue;
          const from = sc.riWrap * cols;
          const to = Math.min(from + cols, text.length);
          if (to <= from) continue;

          const kinds = new Map();
          for (let s = f.data.spanStart[line]; s < f.data.spanStart[line + 1]; s++) {
            const p = f.data.spans[s];
            const col = spanCol(p);
            const end = col + spanLen(p);
            for (let k = col; k < end; k++) if (!kinds.has(k)) kinds.set(k, spanKind(p));
          }

          const want = [];
          for (let k = from; k < to; k++) {
            if (sc.atlas.index(text.charCodeAt(k)) < 0) continue;
            want.push({ col: k, kind: kinds.has(k) ? kinds.get(k) : 0 });
          }
          if (want.length === 0) continue;

          const y = sc.riY * tf.scale + tf.by;
          const rowMatchTolerance = (metrics.lineHeight / 2) * tf.scale;
          let got = [];
          let best = Infinity;
          for (const [key, quads] of drawn) {
            const d = Math.abs(key - y);
            if (d < best && d < rowMatchTolerance) {
              best = d;
              got = quads;
            }
          }
          const cw = metrics.charWidth;
          const mine = got.filter((q) => {
            const k = Math.round((q.x - colX) / cw) + from;
            return k >= from && k < to;
          });

          report.rows++;
          report.chars += want.length;
          if (window.__hasTabLine?.[n.path]?.[line]) report.tabRows++;
          if (mine.length !== want.length) {
            const d = want.length - mine.length;
            if (d > 0) report.missing += d;
            else report.extra += -d;
            if (report.examples.length < 4) {
              report.examples.push(
                `${n.path}:${line + 1} wants ${want.length} glyphs, drew ${mine.length}: ` +
                  JSON.stringify(text.slice(from, Math.min(to, from + 40))),
              );
            }
            continue;
          }
          for (let i = 0; i < want.length; i++) {
            if (mine[i].kind !== want[i].kind) {
              report.wrongKind++;
              if (report.examples.length < 4) {
                report.examples.push(
                  `${n.path}:${line + 1} column ${want[i].col} drawn as kind ` +
                    `${mine[i].kind}, spans say ${want[i].kind}`,
                );
              }
            }
          }
        }
      }
    }
    return report;
  });

const look = async (label, pick, wantTabs = false) => {
  const path = await page.evaluate((body) => {
    const app = window.__sanity.app;
    // eslint-disable-next-line no-new-func
    const choose = new Function('files', body);
    const f = choose([...app.scene.files.values()]);
    if (!f) return null;
    app.cam.zoom = 15 / 14;
    const rows = window.__hasTabLine?.[f.node.path] ?? [];
    const at = Math.max(0, rows.findIndex(Boolean));
    const rect = app.scene.lineRect(f.node.path, at);
    app.cam.x = rect ? rect[0] + 200 : f.node.x + 300;
    app.cam.y = rect ? rect[1] : f.node.y + 300;
    app.invalidate();
    return f.node.path;
  }, pick);
  if (!path) {
    fail(`${label}: no file matched, so nothing was checked`);
    return;
  }
  await settled(page);
  await frameOnScreen(page);
  const r = await compareDrawnGlyphsToFileOnDisk();
  console.log(
    `${label.padEnd(22)} ${r.rows} rows (${r.tabRows} with tabs), ${r.chars} characters: ` +
      `${r.missing} missing, ${r.extra} extra, ${r.wrongKind} miscoloured  (${path})`,
  );
  for (const e of r.examples) console.log(`        ${e}`);
  if (r.rows < MIN_ROWS_COMPARED) fail(`${label}: only ${r.rows} rows were on screen`);
  if (wantTabs && r.tabRows < MIN_TAB_ROWS_COMPARED) {
    fail(`${label}: only ${r.tabRows} of the rows compared contain a tab, so the case is untested`);
  }
  if (r.missing || r.extra || r.wrongKind) {
    fail(`${label}: ${r.missing} missing, ${r.extra} extra, ${r.wrongKind} miscoloured`);
  }
};

await look(
  'a file with tabs',
  `return files.find((f) => !f.node.stub && f.data.lineCount > 40
     && window.__hasTabs[f.node.path]) ?? null;`,
  true,
);
await look(
  'the largest file in view',
  `return files.filter((f) => !f.node.stub).sort((a, b) => b.data.lineCount - a.data.lineCount)[0] ?? null;`,
);

const notebooks = await page.evaluate(
  () => [...window.__sanity.app.scene.files.values()].filter((f) => f.node.path.endsWith('.ipynb')).length,
);
if (notebooks === 0) {
  console.log('no notebook in this project, so the cell path is not checked here');
} else {
  await look(
    'a notebook',
    `return files.filter((f) => !f.node.stub && f.node.path.endsWith('.ipynb'))
       .sort((a, b) => b.data.lineCount - a.data.lineCount)[0] ?? null;`,
  );
}

await browser.close();
console.log(
  failures === 0 ? '\nthe text on screen is the text in the file' : `\n${failures} check(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);

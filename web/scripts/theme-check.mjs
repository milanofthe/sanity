import { decodePng } from './png.mjs';
import { base, frameOnScreen, launch, loadApp, pixelDiff, settled, src } from './browser.mjs';

const PANELS_HEADERS_AND_CODE_PX_PER_LINE = 5;
const MIN_TEXT_CONTRAST = 0.25;
const MIN_PANEL_CONTRAST = 0.004;
const MIN_PIXELS_FROM_PREVIOUS_THEME = 20000;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);
await page.evaluate((ppl) => window.__sanity.zoomTo(ppl / 14), PANELS_HEADERS_AND_CODE_PX_PER_LINE);
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const list = await page.evaluate(async () => {
  const { THEMES } = await import('/src/lib/theme.ts');
  return THEMES.map((t) => ({ id: t.id, label: t.label }));
});
console.log(`${list.length} themes: ${list.map((t) => t.id).join(', ')}`);

const relativeLuminance = (hex) => {
  const r = ((hex >> 16) & 0xff) / 255;
  const g = ((hex >> 8) & 0xff) / 255;
  const b = (hex & 0xff) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const apply = async (id) => {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
    window.__sanity.app.refreshTheme();
  }, id);
  await settled(page);
  await frameOnScreen(page);
  return {
    shot: await page.screenshot({ type: 'png' }),
    pal: await page.evaluate(async () => {
      const { readPalette } = await import('/src/lib/theme.ts');
      const p = readPalette();
      return { token: p.token, surface: p.surface, data: p.data };
    }),
  };
};

const mariana = await apply('mariana');
let previous = null;
let previousId = '';

for (const { id, label } of list) {
  const now = id === 'mariana' ? mariana : await apply(id);
  const pal = now.pal;

  const same =
    pal.token.filter((c, i) => c === mariana.pal.token[i]).length
    + pal.data.filter((c, i) => c === mariana.pal.data[i]).length;
  const total = pal.token.length + pal.data.length;

  const textGap = Math.abs(relativeLuminance(pal.surface.panelLabel) - relativeLuminance(pal.surface.panelBg));
  const panelGap = Math.abs(relativeLuminance(pal.surface.panelBg) - relativeLuminance(pal.surface.bg));

  const diff = previous ? pixelDiff(decodePng(previous), decodePng(now.shot)) : null;
  console.log(
    `${label.padEnd(9)} ${total - same}/${total} colours its own · ` +
      `text/panel ${textGap.toFixed(2)} · panel/canvas ${panelGap.toFixed(3)}` +
      (diff === null ? '' : ` · ${diff} pixels against ${previousId}`),
  );

  if (id !== 'mariana' && total - same < total / 2) {
    fail(`${label} shares ${same} of ${total} colours with Mariana, the :root fallback, so its block is incomplete`);
  }
  if (textGap < MIN_TEXT_CONTRAST) {
    fail(`${label} puts its panel text at ${textGap.toFixed(2)} contrast, which is unreadable`);
  }
  if (panelGap < MIN_PANEL_CONTRAST) {
    fail(`${label} draws its panels in the canvas colour, so the layout disappears`);
  }
  if (diff !== null && diff < MIN_PIXELS_FROM_PREVIOUS_THEME) {
    fail(`${label} renders ${diff} pixels differently from ${previousId}, so it is not its own theme or has no block`);
  }

  previous = now.shot;
  previousId = label;
}

await page.evaluate(() => {
  document.documentElement.setAttribute('data-theme', 'sanity');
  window.__sanity.app.refreshTheme();
});
await settled(page);
await page.click('header button:has-text("Theme")');
await page.waitForTimeout(300);
const previews = await page.evaluate(() =>
  [...document.querySelectorAll('.themes .cell')].map((row) => {
    const frame = row.querySelector('.frame');
    const cs = (sel) => getComputedStyle(row.querySelector(sel)).backgroundColor;
    return { id: frame.getAttribute('data-theme'), panel: cs('.panel'), ground: cs('.frame') };
  }),
);
await page.keyboard.press('Escape');

const mountedThemeColours = {};
for (const { id } of list) {
  mountedThemeColours[id] = await page.evaluate(async (t) => {
    document.documentElement.setAttribute('data-theme', t);
    const cs = getComputedStyle(document.documentElement);
    return {
      panel: cs.getPropertyValue('--bg-panel').trim(),
      ground: cs.getPropertyValue('--bg').trim(),
    };
  }, id);
}

const computedRgbOf = async (value) =>
  page.evaluate((v) => {
    const probe = document.createElement('span');
    probe.style.color = v;
    document.body.append(probe);
    const out = getComputedStyle(probe).color;
    probe.remove();
    return out;
  }, value);

let wrong = 0;
for (const p of previews) {
  const want = mountedThemeColours[p.id];
  if (!want) continue;
  const panel = await computedRgbOf(want.panel);
  const ground = await computedRgbOf(want.ground);
  if (panel !== p.panel || ground !== p.ground) {
    wrong++;
    fail(
      `the ${p.id} preview draws ${p.panel} on ${p.ground} where the theme is ` +
        `${panel} on ${ground}, so it reads aliases inherited from the active theme`,
    );
  }
}
if (wrong === 0) {
  console.log(`ok    all ${previews.length} previews draw their own theme's panel and ground`);
}

const OPEN_FRAMES = [0, 1, 2, 3, 5, 8];
let during = 0;
for (const frames of OPEN_FRAMES) {
  await page.goto(`${base}/?${src}`, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.__sanity?.app?.scene?.residency.rasterBusy(), null, {
    timeout: 180000,
  });
  const busy = await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r));
    const { ui } = await import('/src/lib/state/ui.svelte.ts');
    const { THEMES } = await import('/src/lib/theme.ts');
    const now = document.documentElement.getAttribute('data-theme');
    const busy = window.__sanity.app.scene.residency.rasterBusy();
    ui.setTheme(THEMES.find((t) => t.id !== now).id);
    return busy;
  }, frames);
  if (busy) during++;
  await page.waitForFunction(
    () => {
      const t = document.querySelector('footer')?.textContent ?? '';
      return t.length > 0 && !t.includes('indexing');
    },
    null,
    { timeout: 180000 },
  );
  await settled(page);
  await page.evaluate(() => window.__sanity.app.fit(0));
  await frameOnScreen(page);
  const r = await page.evaluate(async () => {
    const { readPalette } = await import('/src/lib/theme.ts');
    const app = window.__sanity.app;
    return {
      drawn: app.scene.stats.visibleFiles,
      files: app.layout.files.length,
      bg: app.pal.surface.bg,
      want: readPalette().surface.bg,
    };
  });
  const line = `switched ${frames} frames into the writes${busy ? '' : ' (after them)'}: ` +
    `${r.drawn} of ${r.files} panels drawn`;
  if (r.drawn !== r.files) fail(line);
  else if (r.bg !== r.want) fail(`${line}, but in the colours of the theme before`);
  else console.log(`ok    ${line}`);
}
if (during === 0) fail('no switch landed while the overviews were being written');

await browser.close();
console.log(failures === 0 ? '\nevery theme is complete and legible' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

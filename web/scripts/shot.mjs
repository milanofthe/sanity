import { mkdirSync } from 'node:fs';
import { launch, loadApp, settled, streamFrames } from './browser.mjs';

const files = process.env.SANITY_FILES ?? '400';
const lines = process.env.SANITY_LINES ?? '180';
const outDir = process.env.SANITY_OUT ?? 'shots';
mkdirSync(outDir, { recursive: true });

const browser = await launch({
  args: ['--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--enable-zero-copy'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });

page.on('console', (m) => console.log(`[page] ${m.text()}`));
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

await loadApp(page, `files=${files}&lines=${lines}&changed=0.04`);

const renderer = await page.evaluate(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return 'no webgl2';
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown';
});
console.log(`renderer: ${renderer}`);
await settled(page);

const hud = () => page.evaluate(() => (document.querySelector('footer')?.innerText ?? '').replace(/\n/g, ' | '));

const FIT_ALL = null;
const stops = [
  ['1-structure', FIT_ALL],
  ['2-overview', 0.14],
  ['3-tokens', 0.45],
  ['4-text', 1.1],
];
for (const [name, zoom] of stops) {
  if (zoom === FIT_ALL) await page.keyboard.press('f');
  else await page.evaluate((z) => window.__sanity.zoomTo(z), zoom);
  await page.waitForTimeout(400);
  console.log(`${name.padEnd(12)} ${await hud()}`);
  await page.screenshot({ path: `${outDir}/${name}.png` });
}

await streamFrames(page);
const line = await page.evaluate(() => window.__sanity.bench(12, window.__frame));
console.log(line);

await browser.close();

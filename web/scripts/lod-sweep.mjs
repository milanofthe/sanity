import { mkdirSync } from 'node:fs';
import { launch, loadApp, settled } from './browser.mjs';
import { metrics } from '../src/lib/metrics.ts';

const outDir = process.env.SANITY_OUT ?? 'shots/lod';
mkdirSync(outDir, { recursive: true });

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 700, height: 460 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await loadApp(page);
await settled(page);
await page.waitForTimeout(800);

const PX_PER_LINE_THROUGH_BOTH_BANDS = [1.0, 1.8, 2.2, 2.6, 3.2, 6, 10, 12, 13.5, 15, 17, 22];

for (const ppl of PX_PER_LINE_THROUGH_BOTH_BANDS) {
  await page.evaluate((z) => window.__sanity.zoomTo(z), ppl / metrics.lineHeight);
  await page.waitForTimeout(350);
  const line = await page.evaluate(() => {
    const t = document.querySelector('footer')?.innerText ?? '';
    return t.split('\n').join(' ');
  });
  const lod = line.match(/lod\s+(\w+)/)?.[1] ?? '?';
  const quads = line.match(/([\d,]+)\s+quads/)?.[1] ?? '?';
  console.log(`${String(ppl).padStart(5)} px/line  lod ${lod.padEnd(9)} ${quads.padStart(8)} quads`);
  await page.screenshot({ path: `${outDir}/ppl-${String(ppl).replace('.', '_')}.png` });
}

await browser.close();

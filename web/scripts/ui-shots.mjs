import { mkdirSync } from 'node:fs';
import { launch, loadApp, settled } from './browser.mjs';

const outDir = process.env.SANITY_OUT ?? 'shots/ui';
const OVERVIEW_RERASTER_MS = 700;
mkdirSync(outDir, { recursive: true });

const browser = await launch({ args: ['--ignore-gpu-blocklist'] });
const page = await browser.newPage({
  viewport: { width: 1500, height: 940 },
  deviceScaleFactor: 2,
});
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));

await loadApp(page, 'files=260&lines=200&changed=0.05');
await settled(page);
await page.evaluate(() => window.__sanity.zoomTo(0.1));
await page.waitForTimeout(400);

for (const label of ['Project', 'Files', 'View', 'Theme']) {
  await page.getByRole('button', { name: new RegExp(`^${label}`) }).click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/menu-${label.toLowerCase()}.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);
}

for (const theme of ['sanity', 'mariana', 'monokai', 'breakers']) {
  await page.getByRole('button', { name: /^Theme/ }).click();
  await page.waitForTimeout(150);
  await page.getByRole('button', { name: new RegExp(theme, 'i') }).click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(OVERVIEW_RERASTER_MS);
  await page.screenshot({ path: `${outDir}/theme-${theme}.png` });
  const applied = await page.evaluate(() => document.documentElement.dataset.theme);
  console.log(`theme ${theme.padEnd(6)} applied=${applied}`);
}

await browser.close();

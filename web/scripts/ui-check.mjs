import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { launch, openDemo, settled } from './browser.mjs';

const SRC = 'web/src';

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const components = walk(SRC).filter((f) => f.endsWith('.svelte'));
const offenders = [];
for (const file of components) {
  const text = readFileSync(file, 'utf8');
  const style = text.slice(text.indexOf('<style'));
  for (const [line, i] of style.split('\n').map((l, i) => [l, i])) {
    for (const m of line.matchAll(/(?<![\w-])(\d+(?:\.\d+)?)(px|rem|em)\b/g)) {
      const zeroWithAUnitAsTheRadiusTokenWrites = m[1] === '0';
      if (zeroWithAUnitAsTheRadiusTokenWrites) continue;
      offenders.push(`${file.replace(`${SRC}/`, '')}: ${line.trim()}`);
    }
  }
}
if (offenders.length > 0) {
  for (const o of offenders.slice(0, 10)) console.log(`      ${o}`);
  fail(`${offenders.length} hand-written length(s) in component styles, where every length has to be a token, zero, a percentage or arithmetic on tokens`);
} else {
  console.log(`ok    ${components.length} components, every length from a token`);
}

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
await openDemo(page, 'pathsim');
await settled(page);

for (const menu of ['Project', 'Files', 'View', 'Theme']) {
  await page.getByRole('button', { name: menu, exact: true }).click();
  await page.waitForTimeout(250);
}
const type = await page.evaluate(() => {
  const root = getComputedStyle(document.documentElement);
  const tokens = ['--fs-xxs', '--fs-xs', '--fs-s'].map((t) => root.getPropertyValue(t).trim());
  const families = ['--font-ui', '--font-mono'].map((t) =>
    root.getPropertyValue(t).trim().split(',')[0].replace(/['"]/g, '').trim(),
  );
  const sizes = new Map();
  const wrong = [];
  for (const el of document.querySelectorAll('header *, footer *, .sheet *, .picker *')) {
    if (!el.textContent?.trim()) continue;
    const cs = getComputedStyle(el);
    const size = cs.fontSize;
    const family = cs.fontFamily.split(',')[0].replace(/['"]/g, '').trim();
    sizes.set(size, (sizes.get(size) ?? 0) + 1);
    if (!tokens.includes(size) || !families.includes(family)) {
      wrong.push(`${el.className || el.tagName} at ${size} ${family}`);
    }
  }
  return { tokens, families, sizes: [...sizes].sort((a, b) => b[1] - a[1]), wrong: wrong.slice(0, 6) };
});
console.log(
  `type      ${type.sizes.map(([s, n]) => `${s} x${n}`).join(', ')} ` +
    `from ${type.tokens.join(', ')}`,
);
if (type.wrong.length > 0) {
  for (const w of type.wrong) console.log(`      ${w}`);
  fail(`${type.wrong.length} rendered element(s) outside the type scale, where a stray inherited value shows`);
} else {
  console.log(`ok    every visible element is on the type scale, in one of two families`);
}

await browser.close();
console.log(failures === 0 ? '\nthe interface is built out of the tokens' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { THEMES, UiInk, type ThemeId } from './theme.ts';
import { KIND_COUNT, spanKind } from './canvas/data/wire.ts';
import { font } from './metrics.ts';

const tokensCss = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const blocks = [...tokensCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selectors: selector.split(',').map((s) => s.trim()),
  vars: new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])),
}));

const rootVars = blocks.find((b) => b.selectors.includes(':root'))!.vars;
const themeBlock = (id: ThemeId) => blocks.find((b) => b.selectors.includes(`[data-theme='${id}']`));

function themeVar(id: ThemeId, name: string): string {
  const value = themeBlock(id)?.vars.get(name) ?? rootVars.get(name);
  assert.ok(value, `${id} has no ${name}`);
  const ref = value.match(/^var\((--[\w-]+)\)$/);
  return ref ? themeVar(id, ref[1]) : value;
}

function rgb(colour: string): [number, number, number] {
  const hex = colour.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16) / 255) as [number, number, number];
  const hsl = colour.match(/^hsl\(([\d.]+),\s*([\d.]+)%,\s*([\d.]+)%\)$/);
  assert.ok(hsl, `cannot read ${colour}`);
  const [h, s, l] = [Number(hsl[1]), Number(hsl[2]) / 100, Number(hsl[3]) / 100];
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))) as [number, number, number];
}

/* Relative luminance and contrast ratio as WCAG defines them:
   https://www.w3.org/TR/WCAG21/#dfn-relative-luminance */
function luminance(colour: string): number {
  const [r, g, b] = rgb(colour).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('every theme has its own selector, the default included', () => {
  for (const { id } of THEMES) assert.ok(themeBlock(id), `no [data-theme='${id}'] in tokens.css`);
});

test('the interface inks take the token slots that the wire format leaves free', () => {
  const kindSlots = spanKind(0xffffffff) + 1;
  const slots = Object.values(UiInk);
  assert.equal(new Set(slots).size, slots.length);
  for (const slot of slots) assert.ok(slot >= KIND_COUNT && slot < kindSlots, `slot ${slot}`);
});

test('the glyph atlas rasterises with the font of the interface', () => {
  const unquote = (s: string) => s.replace(/["']/g, '');
  assert.equal(unquote(rootVars.get('--font-mono')!), unquote(font.mono));
});

test('black ink on the paper of every theme has AAA contrast', () => {
  // WCAG 2.1 enhanced contrast for text: https://www.w3.org/TR/WCAG21/#contrast-enhanced
  for (const { id } of THEMES) {
    const ratio = (luminance(themeVar(id, '--paper')) + 0.05) / 0.05;
    assert.ok(ratio >= 7, `${id}: ${ratio.toFixed(2)}`);
  }
});

test('derived colours mix away from the ground of the theme', () => {
  for (const { id } of THEMES) {
    const ground = luminance(themeVar(id, '--bg'));
    assert.ok(Math.abs(luminance(themeVar(id, '--ink-mix')) - ground) > 0.5, `${id}: --ink-mix`);
    assert.ok(Math.abs(luminance(themeVar(id, '--ground-mix')) - ground) < 0.5, `${id}: --ground-mix`);
  }
});

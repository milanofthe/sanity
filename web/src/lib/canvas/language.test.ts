import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FAMILY_COUNT, Family, LANGUAGE_IDS, familyColours, familyOf, familyTints,
} from './language.ts';

const L = LANGUAGE_IDS;

test('LANGUAGE_IDS are the ids of the registry in crates/sanity-core/src/lang.rs', () => {
  const rust = readFileSync(new URL('../../../../crates/sanity-core/src/lang.rs', import.meta.url), 'utf8');
  const registry = new Map<string, number>();
  for (const m of rust.matchAll(/id: (\d+),\s*name: "(\w+)"/g)) registry.set(m[2], Number(m[1]));
  for (const m of rust.matchAll(/^\s*\((\d+), "(\w+)", &\[/gm)) registry.set(m[2], Number(m[1]));
  assert.deepEqual(Object.fromEntries([...registry].sort((a, b) => a[1] - b[1])), LANGUAGE_IDS);
});

test('every language in the registry has a family', () => {
  for (const [name, id] of Object.entries(LANGUAGE_IDS)) {
    assert.ok(familyOf(id) < FAMILY_COUNT - 1, `${name} falls through to the unclaimed colour`);
  }
});

test('a file no grammar claimed takes the unclaimed colour', () => {
  assert.equal(familyOf(0), FAMILY_COUNT - 1);
  assert.equal(familyOf(999), FAMILY_COUNT - 1);
});

test('related languages share a colour and unrelated ones do not', () => {
  assert.equal(familyOf(L.typescript), familyOf(L.javascript), 'typescript and javascript');
  assert.equal(familyOf(L.c), familyOf(L.cpp), 'c and cpp');
  assert.equal(familyOf(L.json), familyOf(L.yaml), 'json and yaml');
  assert.equal(familyOf(L.php), familyOf(L.html), 'php and html');
  assert.equal(familyOf(L.xml), familyOf(L.json), 'xml and json');
  assert.equal(familyOf(L.java), familyOf(L.kotlin), 'java and kotlin');
  assert.notEqual(familyOf(L.rust), familyOf(L.json), 'rust and json');
  assert.notEqual(familyOf(L.markdown), familyOf(L.rust), 'markdown and rust');
});

test('the colour array covers every family and ends with the dim one', () => {
  const data = [0x111111, 0x222222, 0x333333, 0x444444, 0x555555, 0x666666];
  const colours = familyColours(data, 0x0a0a0a);
  assert.equal(colours.length, FAMILY_COUNT);
  assert.equal(colours[colours.length - 1], 0x0a0a0a);
  for (let i = 0; i < FAMILY_COUNT - 1; i++) {
    assert.equal(colours[i], data[i], `family ${i}`);
  }
  for (let id = 0; id <= 25; id++) {
    assert.ok(colours[familyOf(id)] !== undefined, `id ${id}`);
  }
});

test('a palette with fewer hues than families still covers them', () => {
  const colours = familyColours([0xaa0000, 0x00aa00], 0x0a0a0a);
  assert.equal(colours.length, FAMILY_COUNT);
  for (const c of colours) assert.equal(typeof c, 'number');
});

test('the family enum and the count agree', () => {
  const highest = Math.max(
    Family.Systems, Family.Scripting, Family.Web,
    Family.Data, Family.Prose, Family.Hardware,
  );
  assert.equal(highest, FAMILY_COUNT - 2, 'the unclaimed slot is the last one');
});

test('a tint holds its family hue and the texture luminance', () => {
  const tints = familyTints([0x6699cc]);
  for (const lum of [0.05, 0.2, 0.5]) {
    const out = [tints[0] * lum, tints[1] * lum, tints[2] * lum];
    const got = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2];
    assert.ok(Math.abs(got - lum) < 1e-6, `luminance ${lum} came back as ${got}`);
    assert.ok(Math.abs(out[2] / out[0] - 0xcc / 0x66) < 1e-6, 'the hue moved');
  }
});

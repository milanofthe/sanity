// Run with: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { levelAt, levelUnder, MediaTextures } from './mediatex.ts';

// What a panel of a given width on screen is fetched at. Rounding up meant a
// panel one pixel past a power of two paid for four times the texture it could
// show; rounding down with a quarter of slack means a picture is at worst a
// fifth under its own resolution, which a mip chain turns into softness rather
// than into aliasing.
test('a panel is fetched at the level under its own width', () => {
  assert.equal(levelAt(1), 32);
  assert.equal(levelAt(300), 256);
  assert.equal(levelAt(256), 256);
  assert.equal(levelAt(700), 512);
  assert.equal(levelAt(1e9), 2048);
});

// The floor that rounding down puts under picture quality. Levels are powers
// of two and the slack is a quarter, so the worst case is a level 1.6 times
// under its panel, which is five eighths of the panel's own resolution.
test('a level is never under five eighths of the panel it is drawn in', () => {
  for (let w = 32; w < 2048; w += 13) {
    assert.ok(levelAt(w) * 1.6 >= Math.min(w, 2048), `${w}: ${levelAt(w)}`);
  }
});

test('a ceiling on a picture rounds down to a level', () => {
  assert.equal(levelUnder(700), 512);
  assert.equal(levelUnder(512), 512);
  assert.equal(levelUnder(31), 32);
  assert.equal(levelUnder(1e9), 2048);
});

test('a ceiling is never above the level the same width is fetched at', () => {
  for (let w = 1; w < 4096; w += 7) {
    assert.ok(levelUnder(w) <= levelAt(w), `${w}: ${levelUnder(w)} > ${levelAt(w)}`);
  }
});

// The budget share is turned into a level with this arithmetic, so what
// decides how many pictures fit is worth pinning down: 64 MB over 47 pictures
// at four bytes a pixel plus a third for the mip chain is 512 a side.
test('a budget share becomes a level that fits inside it', () => {
  const budget = 64 * 1024 * 1024;
  const perPicture = budget / 47;
  const level = levelUnder(Math.sqrt(perPicture / 5.36));
  assert.equal(level, 512);
  assert.ok(level * level * 5.36 < perPicture * 1.1);
});

const pagesAsked = (screen: { w: number; h: number }) => {
  const asked = new Map<string, number>();
  const gl = {
    getParameter: () => 8192,
    drawingBufferWidth: screen.w,
    drawingBufferHeight: screen.h,
  } as unknown as WebGL2RenderingContext;
  const media = new MediaTextures(
    gl,
    async (path, width) => {
      asked.set(path, width);
      return null;
    },
    () => {},
    undefined,
    { resample: () => ({}) as WebGLTexture, dispose: () => {} },
  );
  return { media, asked };
};

test('a page at rest is asked for at the pixels it covers on screen', async () => {
  const { media, asked } = pagesAsked({ w: 2800, h: 1800 });
  media.tick();
  media.wantExact('slides.pdf#0', 1501, 844);
  await media.settled();
  assert.deepEqual([...asked], [['slides.pdf#0', 1501]]);
  media.dispose();
});

test('pages on screen together are asked for inside the budget', async () => {
  const screen = { w: 2800, h: 1800 };
  const budget = Math.max(64 * 1024 * 1024, 16 * screen.w * screen.h);
  const { media, asked } = pagesAsked(screen);
  const page = { w: 2745, h: 1544 };
  for (const pages of [1, 2, 4, 12]) {
    asked.clear();
    for (let frame = 0; frame < 2; frame++) {
      media.tick();
      for (let p = 0; p < pages; p++) media.wantExact(`${pages}.pdf#${p}`, page.w, page.h);
    }
    await media.settled();
    let bytes = 0;
    for (const width of asked.values()) bytes += width * ((width * page.h) / page.w) * 5.36;
    assert.equal(asked.size, pages);
    assert.ok(bytes <= budget, `${pages} pages ask for ${(bytes / 1048576).toFixed(1)} MB`);
    if (pages === 1) assert.deepEqual([...asked.values()], [page.w]);
  }
  media.dispose();
});

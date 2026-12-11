import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distribute, subdivide } from './treemap.ts';

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test('the pieces add up to the whole, and are whole cells', () => {
  const cases: [number[], number, number[]][] = [
    [[10, 10, 10], 30, [1, 1, 1]],
    [[97, 2, 1], 100, [1, 1, 1]],
    [[97, 2, 1], 100, [14, 14, 14]],
    [[1, 1, 1, 1, 1, 1, 1], 23, [3, 3, 3, 3, 3, 3, 3]],
    [[5], 7, [2]],
    [[0, 0], 10, [1, 1]],
  ];
  for (const [areas, side, mins] of cases) {
    const out = distribute(areas, side, mins);
    assert.equal(sum(out), side, `${JSON.stringify(areas)} in ${side}: ${JSON.stringify(out)}`);
    for (const v of out) assert.ok(Number.isInteger(v), `${v} is not a whole cell`);
  }
});

test('nothing lands below its minimum while the minimums fit', () => {
  const areas = [200, 3, 2, 1];
  const mins = [4, 6, 6, 6];
  const out = distribute(areas, 40, mins);
  assert.equal(sum(out), 40);
  for (let i = 0; i < out.length; i++) {
    assert.ok(out[i] >= mins[i], `member ${i} got ${out[i]}, minimum ${mins[i]}`);
  }
  assert.ok(out[0] >= 20, `the large member got only ${out[0]} of 40`);
});

test('clamping one member to its minimum keeps the proportions among the others', () => {
  const out = distribute([50, 50, 1], 101, [1, 1, 20]);
  assert.equal(sum(out), 101);
  assert.equal(out[2], 20);
  assert.ok(Math.abs(out[0] - out[1]) <= 1, `${out[0]} against ${out[1]}`);
});

test('minimums that cannot all be met come out proportional, every member present and the tiling exact', () => {
  const out = distribute([1, 1, 1], 9, [14, 14, 14]);
  assert.equal(sum(out), 9);
  for (const v of out) assert.ok(v >= 1, `a member got ${v} cells`);
});

test('one member takes the whole side', () => {
  assert.deepEqual(distribute([7], 12, [3]), [12]);
});

test('the largest weight gets the largest piece', () => {
  const out = distribute([1, 2, 4, 8], 60, [1, 1, 1, 1]);
  assert.equal(sum(out), 60);
  for (let i = 1; i < out.length; i++) {
    assert.ok(out[i] >= out[i - 1], `${JSON.stringify(out)} is not ordered by weight`);
  }
});

test('a subdivision given its own rows comes out the same', () => {
  const items = [40, 31, 22, 17, 9, 6, 3, 2].map((area) => ({ area }));
  const rect = { x: 0, y: 0, w: 60, h: 40 };
  const first = subdivide(items, rect, []);
  const again = subdivide(items, rect, first.rows);
  assert.deepEqual(again.rects, first.rects);
  assert.deepEqual(again.rows, first.rows);
});

test('given rows hold when a weight changes, and the tiling stays exact', () => {
  const items = [40, 31, 22, 17, 9, 6, 3, 2].map((area) => ({ area }));
  const rect = { x: 0, y: 0, w: 60, h: 40 };
  const { rows } = subdivide(items, rect, []);
  const grown = items.map((it, i) => (i === 3 ? { area: it.area * 1.5 } : it));
  const out = subdivide(grown, rect, rows);
  assert.deepEqual(out.rows, rows);
  const cells = out.rects.reduce((s, r) => s + r.w * r.h, 0);
  assert.equal(cells, rect.w * rect.h);
});

test('a given row the rectangle cannot hold ends the given ones', () => {
  const items = [10, 10, 10].map((area) => ({ area, minW: 8 }));
  const threeAbreast = [{ count: 3, horizontal: true }];
  const out = subdivide(items, { x: 0, y: 0, w: 12, h: 40 }, threeAbreast);
  for (const r of out.rects) assert.ok(r.w >= 8, `${r.w} wide`);
});

const holdMinimums = (items: { minW: number; minH?: number }[], rects: { w: number; h: number }[]) =>
  items.every((it, i) => rects[i].w >= it.minW && rects[i].h >= (it.minH ?? 1));

test('a row is as deep as its members need, where the widest shape of another asks for less', () => {
  const items = [{ area: 5, minW: 8, maxAspect: 1 }, { area: 13, minW: 8 }, { area: 44, minW: 7, maxAspect: 0.75 }];
  const { rects } = subdivide(items, { x: 0, y: 0, w: 17, h: 16 }, []);
  assert.ok(holdMinimums(items, rects), JSON.stringify(rects));
});

test('a row takes no more members than their minimum lengths fit along its side', () => {
  const items = [
    { area: 8, minW: 10, minH: 3 }, { area: 24, minW: 3, minH: 2 }, { area: 5, minW: 5, minH: 2 },
    { area: 6, minW: 9, minH: 2 }, { area: 6, minW: 4, minH: 4 }, { area: 25, minW: 5, minH: 2 },
  ];
  const { rects } = subdivide(items, { x: 0, y: 0, w: 24, h: 17 }, []);
  assert.ok(holdMinimums(items, rects), JSON.stringify(rects));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { widthPercentile } from './wrap.ts';

const WIDTHS_OF_THE_RUST_TEST: [number[], number, number][] = [
  [[0, 0, 20, 22, 24, 21, 23, 20, 22, 300], 0.9, 24],
  [[5, 1, 3, 2, 4, 0, 7, 6, 9, 8, 10], 0.9, 9],
  [[3, 1, 2], 0.5, 2],
  [[], 0.9, 1],
  [[0, 0], 0.9, 1],
];

test('widthPercentile agrees with width_percentile in sanity-core', () => {
  for (const [cols, p, expected] of WIDTHS_OF_THE_RUST_TEST) {
    assert.equal(widthPercentile(new Uint16Array(cols), p), expected, `${cols} at ${p}`);
  }
});

test('the width percentile is the percentile of the sorted widths of the lines that are not blank', () => {
  let s = 7;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let t = 0; t < 200; t++) {
    const n = 1 + Math.floor(rand() * 400);
    const cols = new Uint16Array(n);
    for (let i = 0; i < n; i++) cols[i] = rand() < 0.15 ? 0 : Math.floor(rand() * 180);
    for (const p of [0.5, 0.75, 0.9, 1]) {
      const widths = Array.from(cols).filter((w) => w > 0).sort((a, b) => a - b);
      const want = widths.length ? widths[Math.min(widths.length - 1, Math.floor((widths.length - 1) * p))] : 1;
      assert.equal(widthPercentile(Array.from(cols), p), Math.max(1, want));
    }
  }
});

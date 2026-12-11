import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PANEL_WIDTH_PERCENTILE } from '../../metrics.ts';
import { widthPercentile } from './synth.ts';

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

test('a synthetic panel is sized for the percentile that sanity-core sizes a real one for', () => {
  const rust = readFileSync(new URL('../../../../../crates/sanity-core/src/constants.rs', import.meta.url), 'utf8')
    .match(/pub const PANEL_WIDTH_PERCENTILE: f64 = ([\d.]+);/);
  assert.ok(rust, 'constants.rs declares PANEL_WIDTH_PERCENTILE');
  assert.equal(PANEL_WIDTH_PERCENTILE, Number(rust[1]));
});

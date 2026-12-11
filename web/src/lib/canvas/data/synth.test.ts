import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PANEL_WIDTH_PERCENTILE } from '../../metrics.ts';

test('a synthetic panel is sized for the percentile that sanity-core sizes a real one for', () => {
  const rust = readFileSync(new URL('../../../../../crates/sanity-core/src/constants.rs', import.meta.url), 'utf8')
    .match(/pub const PANEL_WIDTH_PERCENTILE: f64 = ([\d.]+);/);
  assert.ok(rust, 'constants.rs declares PANEL_WIDTH_PERCENTILE');
  assert.equal(PANEL_WIDTH_PERCENTILE, Number(rust[1]));
});

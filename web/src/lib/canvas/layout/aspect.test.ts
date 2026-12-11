import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROOT_ASPECT } from '../../metrics.ts';
import { rootAspect } from './tree.ts';

const fittedCoverage = (canvasAspect: number, windowAspect: number): number =>
  Math.min(canvasAspect / windowAspect, windowAspect / canvasAspect);

test('a canvas with the proportion of the window covers all of it', () => {
  for (const [w, h] of [[1600, 900], [1400, 900], [1200, 1000], [2560, 1080]] as const) {
    const a = rootAspect({ w, h });
    const covered = fittedCoverage(a, w / h);
    assert.ok(covered > 0.999, `${w}x${h}: canvas ${a.toFixed(2)} covers only ${(covered * 100).toFixed(1)}%`);
  }
});

test('a fixed 16:9 canvas leaves part of other windows empty', () => {
  const fixed = 16 / 9;
  assert.ok(fittedCoverage(fixed, 1200 / 1000) < 0.7);
  assert.ok(fittedCoverage(fixed, 2560 / 1080) < 0.8);
});

test('a very tall or very wide window gets a canvas within the bounds, not a ribbon', () => {
  assert.equal(rootAspect({ w: 900, h: 1200 }), ROOT_ASPECT.min);
  assert.equal(rootAspect({ w: 4000, h: 600 }), ROOT_ASPECT.max);
  assert.ok(fittedCoverage(rootAspect({ w: 900, h: 1200 }), 900 / 1200) > 0.85);
});

test('without a window the canvas takes the fallback proportion', () => {
  assert.equal(rootAspect(), ROOT_ASPECT.fallback);
  assert.equal(rootAspect({ w: 0, h: 0 }), ROOT_ASPECT.fallback);
});

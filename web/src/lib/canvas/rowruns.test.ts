import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_RUN, rowRuns } from './rowruns.ts';

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const states = [NO_RUN, 0x2ea043, 0xf85149];

test('runs cover exactly the rows of each state, one rect per run', () => {
  const rand = random(7);
  for (let trial = 0; trial < 200; trial++) {
    const n = Math.floor(rand() * 300);
    const keys = new Int32Array(n + 5).fill(0x123456);
    let state = NO_RUN;
    for (let i = 0; i < n; i++) {
      if (rand() < 0.2) state = states[Math.floor(rand() * states.length)];
      keys[i] = state;
    }
    const runs = rowRuns(keys, n, []);
    const covered = new Int32Array(n).fill(NO_RUN);
    for (let r = 0; r < runs.length; r += 3) {
      const [from, to, key] = [runs[r], runs[r + 1], runs[r + 2]];
      assert.ok(from < to && to <= n);
      assert.notEqual(key, NO_RUN);
      for (let i = from; i < to; i++) {
        assert.equal(covered[i], NO_RUN);
        covered[i] = key;
      }
    }
    assert.deepEqual(covered, keys.subarray(0, n));
    let segments = 0;
    for (let i = 0; i < n; i++) if (keys[i] !== NO_RUN && (i === 0 || keys[i - 1] !== keys[i])) segments++;
    assert.equal(runs.length / 3, segments);
  }
});

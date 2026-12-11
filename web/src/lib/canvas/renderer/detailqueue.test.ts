import test from 'node:test';
import assert from 'node:assert/strict';
import { DetailQueue } from './detailqueue.ts';

const drain = (q: DetailQueue<number>) => {
  const out: { key: number; level: number; area: number }[] = [];
  for (let r = q.take(); r; r = q.take()) out.push(r);
  return out;
};

test('requests come out largest area first, each key once', () => {
  const q = new DetailQueue<number>();
  const areas = new Map<number, number>();
  for (let k = 0; k < 500; k++) {
    areas.set(k, (k * 7919) % 1000);
    q.ask(k, 3, areas.get(k)!);
    q.ask(k, 3, 0);
  }
  const out = drain(q);
  assert.equal(out.length, areas.size);
  assert.equal(new Set(out.map((r) => r.key)).size, areas.size);
  for (const r of out) assert.equal(r.area, areas.get(r.key));
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].area >= out[i].area);
  assert.equal(q.size, 0);
});

test('asking again for another level replaces the request', () => {
  const q = new DetailQueue<number>();
  q.ask(1, 3, 10);
  q.ask(2, 3, 5);
  q.ask(1, 1, 2);
  assert.equal(q.size, 2);
  assert.deepEqual(drain(q), [{ key: 2, level: 3, area: 5 }, { key: 1, level: 1, area: 2 }]);
});

test('clear drops every request', () => {
  const q = new DetailQueue<number>();
  for (let k = 0; k < 10; k++) q.ask(k, 2, k);
  q.clear();
  assert.equal(q.size, 0);
  assert.equal(q.take(), undefined);
  q.ask(7, 2, 1);
  assert.deepEqual(drain(q), [{ key: 7, level: 2, area: 1 }]);
});

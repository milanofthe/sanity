import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateState, Changes, type ChangingFile } from './changes.ts';
import { signatures } from './linediff.ts';
import { flashAt, recent } from './recency.ts';
import { LineState, type FileData } from './data/wire.ts';
import { timing } from '../metrics.ts';

interface Panel extends ChangingFile {
  path: string;
}

const file = (...widths: number[]): FileData => ({
  lineCount: widths.length,
  langId: 0,
  flags: 0,
  spanStart: new Uint32Array(widths.length + 1),
  lineCols: Uint16Array.from(widths),
  lineIndent: new Uint8Array(widths.length),
  lineState: new Uint8Array(widths.length),
  spans: new Uint32Array(0),
});

const signatureOf = (d: FileData) => signatures(d.lineCount, d.lineCols, d.spanStart, d.spans);

const panel = (path: string, data: FileData): Panel => ({
  path, data, sig: signatureOf(data), since: Infinity, shownMark: 0, state: aggregateState(data),
  change: null, writing: null,
});

function scene(...panels: Panel[]) {
  const files = new Map(panels.map((p) => [p.path, p]));
  const written: [string, FileData][] = [];
  const invalidated: string[] = [];
  const changes = new Changes<Panel>(files, {
    write: (f, data) => {
      written.push([f.path, data]);
      f.sig = signatureOf(data);
      f.data = data;
      f.state = aggregateState(data);
    },
    invalidate: (f) => invalidated.push(f.path),
  });
  const run = (seconds: number, step = 1 / 60) => {
    for (let t = 0; t < seconds; t += step) changes.advance(step);
  };
  return { files, written, invalidated, changes, run };
}

test('a save with the same content is written at once and starts the clock', () => {
  const a = panel('a', file(10, 20, 30));
  const { changes, written } = scene(a);
  const same = file(10, 20, 30);
  changes.touch('a', same);
  assert.deepEqual(written, [['a', same]]);
  assert.equal(a.change, null);
  assert.equal(flashAt(a.since), 1);
  assert.ok(changes.active.has(a));
});

test('a change takes the old lines away before the new content is written', () => {
  const old = file(10, 20, 30);
  const a = panel('a', old);
  const { changes, written, run } = scene(a);
  const next = file(10, 25, 30);
  changes.touch('a', next);
  assert.equal(flashAt(a.since), 1, 'the clock starts when the file is written, not when its content lands');
  assert.equal(a.change?.phase, 'remove');
  assert.deepEqual(a.change?.removedRows, [1]);
  assert.deepEqual(a.change?.addedRows, [1]);
  run(timing.changeOut / 2);
  assert.equal(a.data, old);
  assert.deepEqual(written, []);
  run(timing.changeOut);
  assert.deepEqual(written, [['a', next]]);
  assert.equal(a.change?.phase, 'add');
  run(timing.changeIn + 0.1);
  assert.equal(a.change, null);
  assert.equal(a.data.lineState[1], LineState.Added);
  assert.equal(a.state, LineState.Added);
});

test('advance asks for frames while a change plays and for none once it is over', () => {
  const a = panel('a', file(10, 20, 30));
  const { changes, invalidated, run } = scene(a);
  changes.touch('a', file(10, 25, 30));
  assert.deepEqual(changes.advance(1 / 60), { redraw: true, ticking: true });
  assert.equal(changes.changing, true);
  run(timing.changeOut + timing.changeIn + timing.markHold + 0.5);
  assert.equal(changes.changing, false);
  assert.ok(!recent(a.since));
  assert.ok(a.data.lineState.every((s) => s === LineState.Unchanged));
  assert.equal(a.state, LineState.Unchanged);
  assert.equal(changes.active.size, 0);
  assert.deepEqual(invalidated, ['a']);
  assert.deepEqual(changes.advance(1 / 60), { redraw: false, ticking: false });
});

test('a second save while a change plays finishes the first one', () => {
  const a = panel('a', file(10, 20, 30));
  const { changes, written } = scene(a);
  const first = file(10, 25, 30);
  const second = file(10, 25, 35);
  changes.touch('a', first);
  changes.touch('a', second);
  assert.deepEqual(written, [['a', first]]);
  assert.equal(a.change?.pending, second);
  assert.deepEqual(a.change?.removedRows, [2]);
});

test('a baseline that moves plays the change without warming the file', () => {
  const a = panel('a', file(10, 20, 30));
  const { changes } = scene(a);
  changes.touch('a', file(10, 25, 30), false);
  assert.equal(a.change?.phase, 'remove');
  assert.equal(a.since, Infinity);
});

test('a file created before its panel exists is marked when the panel arrives', () => {
  const { files, changes } = scene();
  changes.markCreated(['b'], new Map([['b', 0.25]]));
  assert.equal(changes.changedCount(), 1);
  assert.equal(changes.recentCount(), 1);
  const b = panel('b', file(5, 6));
  files.set('b', b);
  changes.arrive('b', b);
  assert.ok(b.data.lineState.every((s) => s === LineState.Added));
  assert.equal(b.state, LineState.Added);
  assert.equal(b.since, -0.25);
  assert.ok(changes.active.has(b));
  assert.equal(changes.changedCount(), 1);
});

test('forgetting the changes finishes them and leaves nothing marked', () => {
  const a = panel('a', file(10, 20, 30));
  const b = panel('b', file(1, 2));
  const { changes, written, invalidated } = scene(a, b);
  const next = file(10, 25, 30);
  changes.touch('a', next);
  changes.markCreated(['c']);
  changes.forgetChanges();
  assert.deepEqual(written, [['a', next]]);
  assert.ok(next.lineState.every((s) => s === LineState.Unchanged));
  assert.equal(a.change, null);
  assert.equal(a.since, Infinity);
  assert.equal(a.state, LineState.Unchanged);
  assert.equal(changes.active.size, 0);
  assert.equal(changes.changing, false);
  assert.equal(changes.changedCount(), 0);
  assert.deepEqual(invalidated, ['a']);
});

test('the new lines arrive only once their overview is written, which is asked for once', () => {
  const a = panel('a', file(10, 20, 30));
  const files = new Map([['a', a]]);
  const written: FileData[] = [];
  const changes = new Changes<Panel>(files, {
    write: (f, data) => {
      written.push(data);
      f.writing = { data };
    },
    invalidate: () => {},
  });
  const next = file(10, 25, 30);
  changes.touch('a', next);
  for (let t = 0; t < 2 * timing.changeOut; t += 1 / 60) changes.advance(1 / 60);
  assert.equal(a.change?.phase, 'remove');
  assert.deepEqual(written, [next]);
  a.data = next;
  a.writing = null;
  changes.advance(1 / 60);
  assert.equal(a.change?.phase, 'add');
});

test('a fading mark is not a change in progress, so nothing waits on it', () => {
  const a = panel('a', file(10, 20, 30));
  const { changes, run } = scene(a);
  changes.touch('a', file(10, 25, 30));
  run(timing.changeOut + timing.changeIn + 0.1);
  assert.ok(recent(a.since));
  assert.equal(changes.advance(1 / 60).ticking, true);
  assert.equal(changes.changing, false);
});

test('marks whose window has passed are cleared, however the clock was set', () => {
  const a = panel('a', file(10, 20, 30));
  const { changes } = scene(a);
  a.data.lineState.fill(LineState.Added);
  a.state = LineState.Added;
  a.since = timing.markHold + 5;
  changes.active.add(a);
  changes.advance(1 / 60);
  assert.ok(a.data.lineState.every((s) => s === LineState.Unchanged));
  assert.equal(a.state, LineState.Unchanged);
  assert.equal(changes.active.size, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Residency } from './residency.ts';
import type { SceneFile } from './scene.ts';
import { fakeGl } from './fakegl.ts';
import type { FileData } from '../data/wire.ts';

const LINES = 4000;

function sceneFile(path: string): SceneFile {
  const data = {
    lineCount: LINES, langId: 0, flags: 0, spanStart: new Uint32Array(LINES + 1), spans: new Uint32Array(0),
    lineCols: new Uint16Array(LINES).fill(10), lineIndent: new Uint8Array(LINES), lineState: new Uint8Array(LINES),
  } as FileData;
  return {
    node: { path, stub: false, geom: { cols: 80 } }, data, detail: null, rows: new Uint32Array(1),
    slot: { classIdx: 0, chunkIdx: 0, layer: 0, texRows: 0, level: 0, released: true },
    drawnAt: -1, shownAt: -1, writing: null,
  } as unknown as SceneFile;
}

function residencyWithFullBudget() {
  const { gl } = fakeGl();
  const files = new Map<string, SceneFile>();
  const residency = new Residency(gl, files, [0], { changed: () => {}, invalidate: () => {} });
  const add = (path: string) => {
    const f = sceneFile(path);
    files.set(path, f);
    residency.write(f, f.data, null, true);
    return f;
  };
  const detailed: SceneFile[] = [];
  while (residency.detailStats().bytes < residency.detailStats().budget) {
    const f = add(`held${detailed.length}`);
    residency.write(f, f.data, 0, false);
    f.drawnAt = detailed.length;
    detailed.push(f);
  }
  return { residency, detailed, wanting: add('wanting') };
}

test('detail of a panel drawn this frame is not taken for another panel', () => {
  const { residency, detailed, wanting } = residencyWithFullBudget();
  for (const f of detailed) f.shownAt = 7;
  residency.wanted.ask(wanting, 0, 1);
  residency.stream(7);
  assert.equal(wanting.detail, null);
  assert.ok(detailed.every((f) => f.detail !== null));
});

test('detail is taken from the panels drawn longest ago', () => {
  const { residency, detailed, wanting } = residencyWithFullBudget();
  for (const f of detailed) f.shownAt = 6;
  residency.wanted.ask(wanting, 0, 1);
  residency.stream(7);
  assert.notEqual(wanting.detail, null);
  const lost = detailed.filter((f) => f.detail === null);
  assert.ok(lost.length > 0);
  assert.deepEqual(lost, detailed.slice(0, lost.length));
});

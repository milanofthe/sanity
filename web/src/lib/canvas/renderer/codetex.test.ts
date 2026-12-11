import test from 'node:test';
import assert from 'node:assert/strict';
import { OverviewTextures } from './codetex.ts';
import type { RasterLevel, RasterPool } from './rasterpool.ts';
import type { RasterInput } from './raster.ts';
import { BASE_LEVEL } from '../../metrics.ts';
import type { FileData } from '../data/wire.ts';

function fakeGl() {
  const deleted: object[] = [];
  const gl = new Proxy(
    {
      getParameter: () => 2048,
      getExtension: () => null,
      createTexture: () => ({}),
      deleteTexture: (t: object) => deleted.push(t),
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : typeof key === 'string' && /^[A-Z_0-9]+$/.test(key) ? 0 : () => {}) },
  ) as unknown as WebGL2RenderingContext;
  return { gl, deleted };
}

const file = { lineCount: 10, spans: new Uint32Array(0), spanStart: new Uint32Array(11) } as unknown as FileData;
const rows = new Uint32Array(11).map((_, i) => i);

function fakePool() {
  const out: ((levels: RasterLevel[]) => void)[] = [];
  const pool = { submit: (_input: RasterInput, done: (levels: RasterLevel[]) => void) => out.push(done) };
  return { pool: pool as unknown as RasterPool, out };
}

test('a released layer is taken again before a new one', () => {
  const { gl } = fakeGl();
  const tex = new OverviewTextures(gl, [0]);
  const a = tex.allocate(10, BASE_LEVEL);
  tex.allocate(10, BASE_LEVEL);
  tex.release(a);
  const b = tex.allocate(10, BASE_LEVEL);
  assert.deepEqual([b.classIdx, b.chunkIdx, b.layer], [a.classIdx, a.chunkIdx, a.layer]);
  assert.equal(tex.stats().layers, 2);
});

test('a chunk is deleted when its last layer is released', () => {
  const { gl, deleted } = fakeGl();
  const tex = new OverviewTextures(gl, [0]);
  const a = tex.allocate(10, 0);
  const b = tex.allocate(10, 0);
  tex.release(a);
  assert.equal(deleted.length, 0);
  tex.release(b);
  tex.release(b);
  assert.equal(deleted.length, 1);
  assert.equal(tex.stats().bytes, 0);
});

test('a worker result for a slot written again since, or released, is dropped', () => {
  const { gl } = fakeGl();
  const tex = new OverviewTextures(gl, [0]);
  const { pool, out } = fakePool();
  const landed: string[] = [];
  const slot = tex.allocate(10, BASE_LEVEL);
  tex.rasterAsync(pool, slot, file, 40, rows, () => landed.push('first'));
  tex.rasterAsync(pool, slot, file, 40, rows, () => landed.push('second'));
  tex.rasterAsync(pool, slot, file, 40, rows, () => landed.push('third'));
  tex.write(slot, file, 40, rows);
  const other = tex.allocate(10, BASE_LEVEL);
  tex.rasterAsync(pool, other, file, 40, rows, () => landed.push('released'));
  tex.release(other);
  const kept = tex.allocate(10, BASE_LEVEL);
  tex.rasterAsync(pool, kept, file, 40, rows, () => landed.push('kept'));
  for (const done of out) done([]);
  assert.deepEqual(landed, ['kept']);
});

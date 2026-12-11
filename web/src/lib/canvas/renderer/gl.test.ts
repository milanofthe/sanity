import test from 'node:test';
import assert from 'node:assert/strict';
import { InstanceBuffer } from './gl.ts';

const gl = { createBuffer: () => ({}) } as unknown as WebGL2RenderingContext;

test('the instances reserved are allocated without replacing the data array', () => {
  const b = new InstanceBuffer(gl, 4, 2);
  b.alloc();
  b.reserve(100);
  const data = b.data;
  for (let i = 0; i < 100; i++) b.alloc();
  assert.equal(b.data, data);
  assert.equal(b.count, 101);
});

test('growing keeps the instances already written', () => {
  const b = new InstanceBuffer(gl, 2, 1);
  for (let i = 0; i < 9; i++) {
    const o = b.alloc();
    b.data[o] = i;
    b.data[o + 1] = -i;
  }
  b.reserve(50);
  for (let i = 0; i < 9; i++) assert.deepEqual([b.data[2 * i], b.data[2 * i + 1]], [i, -i]);
});

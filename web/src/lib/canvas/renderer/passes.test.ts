import test from 'node:test';
import assert from 'node:assert/strict';
import { RECT_STRIDE, writeRect } from './passes.ts';
import { InstanceBuffer } from './gl.ts';

const gl = { createBuffer: () => ({}) } as unknown as WebGL2RenderingContext;
const faded = (alpha: number, scale = 1) => ({ scale, bx: 0, by: 0, alpha });
const RED = 0xff0000;
const BLACK = 0x000000;

test('a rect faded all the way out is not drawn, border included', () => {
  const b = new InstanceBuffer(gl, RECT_STRIDE, 4);
  writeRect(b, faded(0), BLACK, 0, 0, 10, 10, RED, 1, RED, 1);
  assert.equal(b.count, 0);
});

test('a fading rect blends its border into the background, which has no alpha of its own', () => {
  const b = new InstanceBuffer(gl, RECT_STRIDE, 4);
  writeRect(b, faded(0.5), BLACK, 0, 0, 10, 10, RED, 1, RED, 1);
  assert.ok(Math.abs(b.data[8] - 0.5) <= 1 / 255, `border red ${b.data[8]}`);
  assert.equal(b.data[7], 0.5);
});

test('a border stays as wide in device pixels at every scale', () => {
  const b = new InstanceBuffer(gl, RECT_STRIDE, 4);
  writeRect(b, faded(1, 3), BLACK, 0, 0, 10, 10, RED, 1, RED, 2);
  assert.equal(b.data[2], 30);
  assert.equal(b.data[11], 2);
});

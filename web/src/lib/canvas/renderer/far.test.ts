import test from 'node:test';
import assert from 'node:assert/strict';
import { FarView, type FarHost } from './far.ts';
import type { Passes } from './passes.ts';
import { Camera } from '../camera.ts';
import { FAR_ENTER, FAR_LEAVE } from '../../metrics.ts';
import type { Layout } from '../layout/tree.ts';
import { fakeGl } from './fakegl.ts';

function far() {
  let files = 0;
  const host = {
    layout: () => ({ bounds: [0, 0, 1000, 1000], files: { length: files } }) as unknown as Layout,
  } as FarHost;
  const view = new FarView(fakeGl().gl, {} as Passes, host);
  const cam = new Camera();
  cam.vw = 1000;
  cam.vh = 1000;
  cam.x = 500;
  cam.y = 500;
  return { view, cam, inView: (n: number) => (files = n) };
}

test('the far view switches on above one panel count and off below a lower one', () => {
  const { view, cam, inView } = far();
  const between = Math.round((FAR_ENTER + FAR_LEAVE) / 2);
  inView(between);
  assert.equal(view.use(cam, false), false);
  inView(FAR_ENTER + 1);
  assert.equal(view.use(cam, false), true);
  inView(between);
  assert.equal(view.use(cam, false), true);
  inView(FAR_LEAVE - 1);
  assert.equal(view.use(cam, false), false);
});

test('the far view is off while panels slide', () => {
  const { view, cam, inView } = far();
  inView(FAR_ENTER * 10);
  assert.equal(view.use(cam, true), false);
});

test('the tile level is the one whose texels are nearest the pixels, not the finer one', () => {
  const { view, cam } = far();
  cam.dpr = 2;
  cam.zoom = 2 ** -1.6 / 2;
  assert.equal(view.tileLevel(cam), 2);
  cam.zoom = 2 ** -1.4 / 2;
  assert.equal(view.tileLevel(cam), 1);
});

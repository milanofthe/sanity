// Why the settle is a similarity, and its arithmetic kept apart: https://github.com/milanofthe/sanity/issues/95

import { timing } from '../metrics.ts';
import type { Rect } from './layout/treemap.ts';

export interface PanelAnim {
  s0: number;
  dx0: number;
  dy0: number;
  a0: number;
  delay: number;
  dur: number;
  t: number;
  out?: boolean;
}

export interface Transform {
  scale: number;
  bx: number;
  by: number;
  alpha: number;
}

export const IDENTITY: Transform = { scale: 1, bx: 0, by: 0, alpha: 1 };

export const easeOut = (t: number): number => 1 - (1 - t) ** 3;

export function progress(a: PanelAnim): number {
  if (a.t <= a.delay) return 0;
  return Math.min(1, (a.t - a.delay) / a.dur);
}

export function finished(a: PanelAnim): boolean {
  return a.t >= a.delay + a.dur;
}

export function transformFor(target: Rect, anim: PanelAnim): Transform {
  const e = anim.out ? 1 - easeOut(progress(anim)) : easeOut(progress(anim));
  const scale = anim.s0 + (1 - anim.s0) * e;
  const shift = 1 - e;
  return {
    scale,
    bx: target.x * (1 - scale) + anim.dx0 * shift,
    by: target.y * (1 - scale) + anim.dy0 * shift,
    alpha: anim.a0 + (1 - anim.a0) * e,
  };
}

export function applyTo(tf: Transform, r: Rect): Rect {
  return {
    x: r.x * tf.scale + tf.bx,
    y: r.y * tf.scale + tf.by,
    w: r.w * tf.scale,
    h: r.h * tf.scale,
  };
}

export function slideFrom(was: Rect, target: Rect): PanelAnim {
  const ratio = Math.sqrt((was.w * was.h) / Math.max(1, target.w * target.h));
  const s0 = Math.min(4, Math.max(0.25, ratio));
  return {
    s0,
    dx0: was.x + was.w / 2 - target.x - (s0 * target.w) / 2,
    dy0: was.y + was.h / 2 - target.y - (s0 * target.h) / 2,
    a0: 1,
    delay: 0,
    dur: timing.reflow,
    t: 0,
  };
}

export function settleIn(target: Rect, delay: number): PanelAnim {
  const s0 = timing.appearScale;
  const grow = (1 - s0) / 2;
  return {
    s0,
    dx0: target.w * grow,
    dy0: target.h * grow,
    a0: 0,
    delay,
    dur: timing.appear,
    t: 0,
  };
}

export function fadeOut(target: Rect): PanelAnim {
  return { ...settleIn(target, 0), dur: timing.reflow, out: true };
}

export function same(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

// Why a flash and a mark rather than a glow: https://github.com/milanofthe/sanity/issues/95

import { timing } from '../metrics.ts';

export function flashAt(since: number): number {
  if (!(since >= 0) || since >= timing.flash) return 0;
  const t = 1 - since / timing.flash;
  return t * t;
}

export function markAt(since: number): number {
  if (!(since >= 0) || since >= timing.markHold) return 0;
  const left = timing.markHold - since;
  if (left >= timing.markFade) return 1;
  return left / timing.markFade;
}

export function recent(since: number): boolean {
  return since < timing.markHold && since > -Infinity;
}

const MARK_STEPS = 12;

export function markStep(since: number): number {
  return Math.ceil(markAt(since) * MARK_STEPS) / MARK_STEPS;
}

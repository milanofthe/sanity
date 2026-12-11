import { EXACT_GLYPH_MIN_PX } from '../../metrics.ts';

export const CELL_RATIO = 1.4;
export const BASELINE_RATIO = 1.05;

export const MAX_SIZE = 240;

export function exactSize(emPixels: number): number {
  return Math.max(EXACT_GLYPH_MIN_PX, Math.min(MAX_SIZE, Math.round(emPixels)));
}

export function oneToOne(emPixels: number): boolean {
  return exactSize(emPixels) === Math.round(emPixels);
}

export function baselineAt(size: number): number {
  return Math.round(size * BASELINE_RATIO);
}

// Why the weights are a partition: https://github.com/milanofthe/sanity/issues/95

import { LOD_BANDS, SPAN_BAR_FILL } from '../metrics.ts';

export interface LodBands {
  tokensFrom: number;
  tokensTo: number;
  textFrom: number;
  textTo: number;
}

export const lodBands: LodBands = { ...LOD_BANDS };

export function setBands(next: Partial<LodBands>): void {
  Object.assign(lodBands, next);
}

export function bandsFromQuery(search: string): Partial<LodBands> | null {
  const raw = new URLSearchParams(search).get('lod');
  if (!raw) return null;
  const parts = raw.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  const [tokensFrom, tokensTo, textFrom, textTo] = parts;
  if (!(tokensFrom < tokensTo && tokensTo <= textFrom && textFrom < textTo)) return null;
  return { tokensFrom, tokensTo, textFrom, textTo };
}

export interface LodWeights {
  overview: number;
  spans: number;
  glyphs: number;
}

export type LodName = 'structure' | 'overview' | 'tokens' | 'text';

const smoothstep = (a: number, b: number, x: number): number => {
  if (b <= a) return x >= b ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function lodWeights(pxPerLine: number): LodWeights {
  const toTokens = smoothstep(lodBands.tokensFrom, lodBands.tokensTo, pxPerLine);
  const toText = smoothstep(lodBands.textFrom, lodBands.textTo, pxPerLine);
  return {
    overview: 1 - toTokens,
    spans: toTokens * (1 - toText),
    glyphs: toText,
  };
}

// Why a language tint at the outer zoom: https://github.com/milanofthe/sanity/issues/95
export function languageTint(pxPerLine: number): number {
  return lodWeights(pxPerLine).overview;
}

export function lodName(pxPerLine: number): LodName {
  const w = lodWeights(pxPerLine);
  if (w.glyphs >= 0.5) return 'text';
  if (w.spans >= 0.5) return 'tokens';
  return pxPerLine >= 1 ? 'overview' : 'structure';
}

// Why a bar is full under the texture and thins under the text: https://github.com/milanofthe/sanity/issues/95
export function spanBarHeight(pxPerLine: number): number {
  const toText = smoothstep(lodBands.textFrom, lodBands.textTo, pxPerLine);
  return SPAN_BAR_FILL - 0.34 * toText;
}

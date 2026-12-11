import { Kind, KIND_COUNT } from './canvas/data/wire.ts';

export type ThemeId =
  | 'sanity'
  | 'mariana'
  | 'one'
  | 'nord'
  | 'gruvbox'
  | 'monokai'
  | 'breakers'
  | 'solar';

export interface ThemeInfo {
  id: ThemeId;
  label: string;
}

export const THEMES: ThemeInfo[] = [
  { id: 'sanity', label: 'Sanity' },
  { id: 'mariana', label: 'Mariana' },
  { id: 'one', label: 'One' },
  { id: 'nord', label: 'Nord' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'monokai', label: 'Monokai' },
  { id: 'breakers', label: 'Breakers' },
  { id: 'solar', label: 'Solar' },
];

const TOKEN_VARS: Record<Kind, string> = {
  [Kind.Plain]: '--tok-plain',
  [Kind.Comment]: '--tok-comment',
  [Kind.DocComment]: '--tok-doc-comment',
  [Kind.String]: '--tok-string',
  [Kind.Number]: '--tok-number',
  [Kind.Keyword]: '--tok-keyword',
  [Kind.Type]: '--tok-type',
  [Kind.Function]: '--tok-function',
  [Kind.Variable]: '--tok-variable',
  [Kind.Punctuation]: '--tok-punctuation',
  [Kind.Constant]: '--tok-constant',
  [Kind.Attribute]: '--tok-attribute',
};

export const UiInk = {
  Name: KIND_COUNT,
  Path: KIND_COUNT + 1,
  Badge: KIND_COUNT + 2,
  DirLabel: KIND_COUNT + 3,
} as const;

const UI_VARS: Record<number, string> = {
  [UiInk.Name]: '--text',
  [UiInk.Path]: '--text-faint',
  [UiInk.Badge]: '--text-dim',
  [UiInk.DirLabel]: '--dir-label',
};

const OVERVIEW_OVERRIDES: Partial<Record<Kind, string>> = {
  [Kind.Plain]: '--ov-plain',
  [Kind.Type]: '--ov-type',
  [Kind.Function]: '--ov-function',
  [Kind.Variable]: '--ov-variable',
  [Kind.Punctuation]: '--ov-punctuation',
};

const DATA_VARS = ['--data-1', '--data-2', '--data-3', '--data-4', '--data-5', '--data-6'];

export const DATA_HUES = DATA_VARS.length;

export function tokenValue(token: string): number {
  return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(token)) || 0;
}

export function dataColour(hue: number): string {
  return `var(${DATA_VARS[hue]})`;
}

const SURFACE_VARS = {
  bg: '--canvas-bg',
  panelBg: '--panel-bg',
  panelBgAlt: '--panel-bg-alt',
  dirBg: '--dir-bg',
  dirLabel: '--dir-label',
  panelLabel: '--panel-label',
  border: '--border',
  borderStrong: '--border-strong',
  ink: '--text',
  chrome: '--bg-panel',
  inkDim: '--text-dim',
  added: '--added',
  modified: '--modified',
  deleted: '--deleted',
  accent: '--accent',
  reducedBg: '--reduced-bg',
  reducedInk: '--reduced-ink',
  paper: '--paper',
} as const;

export type SurfaceKey = keyof typeof SURFACE_VARS;

export interface Palette {
  dirTint: number;
  dirWash: number;
  token: number[];
  overview: number[];
  surface: Record<SurfaceKey, number>;
  data: number[];
}

/* A 2D canvas parses the computed colour, because color-mix() serialises in the space it mixes in:
   https://www.w3.org/TR/css-color-5/#serial-color-mix */
function makeResolver(): (cssVar: string) => number {
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.documentElement.appendChild(probe);

  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const cache = new Map<string, number>();

  return (cssVar: string): number => {
    const hit = cache.get(cssVar);
    if (hit !== undefined) return hit;

    probe.style.color = `var(${cssVar})`;
    const str = getComputedStyle(probe).color;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = str || '#ff00ff';
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    const packed = (r << 16) | (g << 8) | b;
    cache.set(cssVar, packed);
    return packed;
  };
}

function readNumber(name: string, fallback: number): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const v = Number.parseFloat(raw);
  return Number.isFinite(v) ? v : fallback;
}

export function readPalette(): Palette {
  const resolve = makeResolver();
  const token: number[] = [];
  for (const [slot, v] of [...Object.entries(TOKEN_VARS), ...Object.entries(UI_VARS)]) token[Number(slot)] = resolve(v);
  const overview = token.slice();
  for (const [i, v] of Object.entries(OVERVIEW_OVERRIDES)) {
    overview[Number(i)] = resolve(v!);
  }
  const surface = {} as Record<SurfaceKey, number>;
  for (const [key, v] of Object.entries(SURFACE_VARS)) {
    surface[key as SurfaceKey] = resolve(v);
  }
  return {
    token,
    overview,
    surface,
    data: DATA_VARS.map(resolve),
    dirTint: readNumber('--dir-tint', 0.55),
    dirWash: readNumber('--dir-wash', 0.1),
  };
}

export const css = (hex: number): string => `#${hex.toString(16).padStart(6, '0')}`;

const STORAGE_KEY = 'sanity.theme';

export function applyTheme(id: ThemeId): void {
  document.documentElement.dataset.theme = id;
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {}
}

export function storedTheme(): ThemeId {
  try {
    const v = localStorage.getItem(STORAGE_KEY) as ThemeId | null;
    if (v && THEMES.some((t) => t.id === v)) return v;
  } catch {}
  return 'sanity';
}

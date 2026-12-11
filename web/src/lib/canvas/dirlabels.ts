// Why directory names are placed in screen space: https://github.com/milanofthe/sanity/issues/95

import type { Rect } from './layout/treemap';

// Why one size, and ten: https://github.com/milanofthe/sanity/issues/95
export const LABEL_SIZE = 10;

const MIN_SIDE = 170;
const FADE_IN_SHARE = 0.1;

export const PLATE_LINE = 1.5;
export const PLATE_PAD = 0.45;

const INSET_PX = 3;
const GAP_PX = 2;

const HEIGHTS_PER_LABEL = 3;

export const MIN_LABELLED = {
  w: 2 * INSET_PX + 2 * PLATE_PAD * LABEL_SIZE,
  h: LABEL_SIZE * PLATE_LINE * HEIGHTS_PER_LABEL,
};

export interface ScreenDir extends Rect {
  path: string;
  name: string;
  depth: number;
}

export interface PlacedLabel {
  path: string;
  text: string;
  size: number;
  plate: Rect;
  alpha: number;
}

export interface Crumb {
  path: string;
  text: string;
  box: Rect;
}

export interface Breadcrumb {
  crumbs: Crumb[];
  seps: { text: string; x: number }[];
  plate: Rect;
  size: number;
}

export interface Placement {
  labels: PlacedLabel[];
  crumb: Breadcrumb | null;
}

export interface PlaceOpts {
  vw: number;
  vh: number;
  advance: number;
  dpr: number;
}

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w + GAP_PX && b.x < a.x + a.w + GAP_PX
  && a.y < b.y + b.h + GAP_PX && b.y < a.y + a.h + GAP_PX;

const plateW = (chars: number, size: number, advance: number): number =>
  chars * advance * size + 2 * PLATE_PAD * size;

export function labelAlpha(whole: Rect, shown: Rect, chars: number, advance: number): number {
  const side = Math.sqrt(Math.max(0, whole.w) * Math.max(0, whole.h));
  const fits = plateW(chars, LABEL_SIZE, advance) <= shown.w - 2 * INSET_PX
    && LABEL_SIZE * PLATE_LINE * HEIGHTS_PER_LABEL <= shown.h;
  if (!fits) return 0;
  return Math.min(1, Math.max(0, (side - (1 - FADE_IN_SHARE) * MIN_SIDE) / (FADE_IN_SHARE * MIN_SIDE)));
}

function clip(b: Rect, vw: number, vh: number): Rect {
  const x0 = Math.max(0, b.x);
  const y0 = Math.max(0, b.y);
  const x1 = Math.min(vw, b.x + b.w);
  const y1 = Math.min(vh, b.y + b.h);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

// Why a label is left out rather than moved: https://github.com/milanofthe/sanity/issues/95
export function placeLabels(dirs: ScreenDir[], o: PlaceOpts): Placement {
  const cx = o.vw / 2;
  const cy = o.vh / 2;
  const chain: ScreenDir[] = [];
  for (const d of dirs) {
    if (!d.name) continue;
    const holds = d.x <= cx && cx <= d.x + d.w && d.y <= cy && cy <= d.y + d.h;
    if (holds && (d.x < 0 || d.y < 0)) chain.push(d);
  }
  const crumb = chain.length > 0 ? placeCrumb(chain, o) : null;
  const inChain = new Set(chain.map((d) => d.path));

  const placed: Rect[] = crumb ? [crumb.plate] : [];
  const labels: PlacedLabel[] = [];
  for (const d of dirs) {
    if (!d.name || inChain.has(d.path)) continue;
    const shown = clip(d, o.vw, o.vh);
    if (shown.w <= 0 || shown.h <= 0) continue;
    const alpha = labelAlpha(d, shown, d.name.length, o.advance);
    if (alpha <= 0) continue;
    const size = LABEL_SIZE;
    const snap = (v: number) => Math.round(v * o.dpr) / o.dpr;
    const plate = {
      x: snap(shown.x), y: snap(shown.y),
      w: snap(plateW(d.name.length, size, o.advance)), h: snap(size * PLATE_LINE),
    };
    if (placed.some((p) => overlaps(p, plate))) continue;
    if (plate.x + plate.w > shown.x + shown.w - INSET_PX) continue;
    placed.push(plate);
    labels.push({ path: d.path, text: d.name, size, plate, alpha });
  }
  return { labels, crumb };
}

function placeCrumb(chain: ScreenDir[], o: PlaceOpts): Breadcrumb {
  const size = LABEL_SIZE;
  const ch = o.advance * size;
  const sep = '/';
  const room = Math.max(1, Math.floor((o.vw - 4 * INSET_PX - 2 * PLATE_PAD * size) / ch));
  let first = 0;
  const width = (from: number) =>
    chain.slice(from).reduce((n, d) => n + d.name.length, 0)
    + (chain.length - from - 1) * sep.length + (from > 0 ? 2 + sep.length : 0);
  while (first < chain.length - 1 && width(first) > room) first++;

  const h = size * PLATE_LINE;
  const x0 = 0;
  const y = 0;
  let x = x0 + PLATE_PAD * size;
  const crumbs: Crumb[] = [];
  const seps: { text: string; x: number }[] = [];
  if (first > 0) {
    seps.push({ text: `..${sep}`, x });
    x += (2 + sep.length) * ch;
  }
  for (let i = first; i < chain.length; i++) {
    const d = chain[i];
    if (i > first) {
      seps.push({ text: sep, x });
      x += sep.length * ch;
    }
    const w = d.name.length * ch;
    crumbs.push({ path: d.path, text: d.name, box: { x, y, w, h } });
    x += w;
  }
  const plate = { x: x0, y, w: x + PLATE_PAD * size - x0, h };
  return { crumbs, seps, plate, size };
}

export function labelAt(p: Placement, sx: number, sy: number): string | null {
  const inside = (b: Rect) => sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h;
  if (p.crumb) {
    for (const c of p.crumb.crumbs) if (inside(c.box)) return c.path;
    if (inside(p.crumb.plate)) return null;
  }
  for (const l of p.labels) if (inside(l.plate)) return l.path;
  return null;
}

// Why this order, and why hues by branch: https://github.com/milanofthe/sanity/issues/95
const BRANCH_ORDER = [0, 3, 2, 1, 4, 5];

export function branchHues(
  files: readonly SizedFile[], dirs: readonly string[], hues: number,
): Map<string, number> {
  const out = new Map<string, number>();
  const order = BRANCH_ORDER.filter((i) => i < hues);
  if (order.length === 0) return out;

  let trunk = '';
  let below = sizesBelow(files, trunk);
  while (below.children.size === 1) {
    const [[only, size]] = below.children;
    if (size < 0.5 * below.total) break;
    trunk = only;
    below = sizesBelow(files, trunk);
  }
  const ranked = [...below.children].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const branch = new Map(ranked.map(([path], i) => [path, order[i % order.length]]));
  const from = trunk ? trunk.length + 1 : 0;
  for (const d of dirs) {
    if (d === trunk || !within(d, trunk)) {
      out.set(d, -1);
      continue;
    }
    const cut = d.indexOf('/', from);
    out.set(d, branch.get(cut < 0 ? d : d.slice(0, cut)) ?? -1);
  }
  return out;
}

export interface SizedFile {
  path: string;
  lineCount: number;
}

export function within(path: string, dir: string): boolean {
  return dir === '' || path.startsWith(`${dir}/`);
}

function sizesBelow(
  files: readonly SizedFile[], dir: string,
): { total: number; children: Map<string, number> } {
  const children = new Map<string, number>();
  let total = 0;
  const from = dir ? dir.length + 1 : 0;
  for (const f of files) {
    if (!within(f.path, dir)) continue;
    const size = Math.max(1, f.lineCount);
    total += size;
    const cut = f.path.indexOf('/', from);
    if (cut < 0) continue;
    const child = f.path.slice(0, cut);
    children.set(child, (children.get(child) ?? 0) + size);
  }
  return { total, children };
}

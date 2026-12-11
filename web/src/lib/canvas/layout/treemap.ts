// Why a squarified treemap on an integer grid: https://github.com/milanofthe/sanity/issues/90
import { carry, CELL } from '../../metrics.ts';

export { CELL };

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type IntRect = Rect;

// Why a minimum extent and a widest shape, and not a tallest: https://github.com/milanofthe/sanity/issues/90
export interface Sized {
  area: number;
  minW?: number;
  minH?: number;
  maxAspect?: number;
}

export const toWorld = (r: IntRect): Rect => ({
  x: r.x * CELL,
  y: r.y * CELL,
  w: r.w * CELL,
  h: r.h * CELL,
});

export const cells = (units: number): number => Math.max(1, Math.ceil(units / CELL));

const aspect = (w: number, h: number): number => (w > h ? w / h : h / w);

const alongTheShorterSide = (r: IntRect): boolean => r.w <= r.h;

function worstAspect(areas: number[], sum: number, side: number): number {
  const depth = sum / side;
  let worst = 1;
  for (const a of areas) {
    const r = aspect(a / depth, depth);
    if (r > worst) worst = r;
  }
  return worst;
}

// Why flexbox's resolution, in whole cells: https://github.com/milanofthe/sanity/issues/90
export function distribute(areas: number[], side: number, mins: number[]): number[] {
  const n = areas.length;
  const out = new Array<number>(n).fill(0);
  if (n === 0) return out;
  const floors = mins.map((m) => Math.max(1, Math.ceil(m)));

  const minTotal = floors.reduce((s, m) => s + m, 0);
  if (minTotal > side) {
    return wholeCells(floors, side, new Array<number>(n).fill(1));
  }

  const want = new Array<number>(n).fill(0);
  const frozen = new Array<boolean>(n).fill(false);
  let free = side;
  for (;;) {
    let pool = 0;
    for (let i = 0; i < n; i++) if (!frozen[i]) pool += Math.max(0, areas[i]);

    let hit = false;
    for (let i = 0; i < n; i++) {
      if (frozen[i]) continue;
      const share = pool > 0 ? (Math.max(0, areas[i]) / pool) * free : free / n;
      if (share < floors[i]) {
        frozen[i] = true;
        want[i] = floors[i];
        free -= floors[i];
        hit = true;
      }
    }
    if (hit) continue;

    for (let i = 0; i < n; i++) {
      if (frozen[i]) continue;
      want[i] = pool > 0 ? (Math.max(0, areas[i]) / pool) * free : free / n;
    }
    break;
  }

  return wholeCells(want, side, floors);
}

function wholeCells(want: number[], side: number, floors: number[]): number[] {
  const n = want.length;
  const out = new Array<number>(n);
  const total = want.reduce((s, v) => s + Math.max(0, v), 0);
  const scaled = want.map((v) => (total > 0 ? (Math.max(0, v) / total) * side : side / n));

  let used = 0;
  for (let i = 0; i < n; i++) {
    out[i] = Math.floor(scaled[i]);
    used += out[i];
  }
  const largestFractionFirst = scaled
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; used < side && k < largestFractionFirst.length * 2; k++) {
    out[largestFractionFirst[k % largestFractionFirst.length].i]++;
    used++;
  }
  while (used > side) {
    let pick = -1;
    for (let i = 0; i < n; i++) if (out[i] > 1 && (pick < 0 || out[i] > out[pick])) pick = i;
    if (pick < 0) break;
    out[pick]--;
    used--;
  }

  for (;;) {
    let short = -1;
    for (let i = 0; i < n; i++) if (out[i] < floors[i]) { short = i; break; }
    if (short < 0) return out;
    let donor = -1;
    let best = 0;
    for (let i = 0; i < n; i++) {
      const spare = out[i] - floors[i];
      if (spare > best) {
        best = spare;
        donor = i;
      }
    }
    if (donor < 0) return out;
    out[donor]--;
    out[short]++;
  }
}

// The derivation, and why the floor wins: https://github.com/milanofthe/sanity/issues/90
function depthRange<T extends Sized>(
  items: T[], from: number, to: number, scale: number, horizontal: boolean,
): { min: number; max: number } {
  let min = 1;
  let max = Infinity;
  for (let i = from; i < to; i++) {
    const it = items[i];
    const area = Math.max(0, it.area) * scale;
    const thick = horizontal ? it.minH : it.minW;
    if (thick && thick > min) min = thick;
    const wide = it.maxAspect;
    if (wide && wide > 0 && Number.isFinite(wide)) {
      if (horizontal) {
        const need = Math.sqrt(area / wide);
        if (need > min) min = need;
      } else {
        const cap = Math.sqrt(area * wide);
        if (cap < max) max = cap;
      }
    }
  }
  return { min, max: Math.max(min, max) };
}

export interface Row {
  count: number;
  horizontal: boolean;
}

function growRow<T extends Sized>(
  items: T[], i: number, scale: number, free: IntRect,
): { horizontal: boolean; side: number; row: number[]; sum: number; j: number; worst: number } {
  const horizontal = alongTheShorterSide(free);
  const side = horizontal ? free.w : free.h;
  const row: number[] = [Math.max(0, items[i].area) * scale];
  let sum = row[0];
  let j = i + 1;
  // Why a row stops where its minimums fill the side: https://github.com/milanofthe/sanity/issues/90
  let minRun = Math.max(1, (horizontal ? items[i].minW : items[i].minH) ?? 1);
  while (j < items.length) {
    const add = Math.max(0, items[j].area) * scale;
    const nextMin = Math.max(1, (horizontal ? items[j].minW : items[j].minH) ?? 1);
    if (minRun + nextMin > side) break;
    const bounds = depthRange(items, i, j, scale, horizontal);
    const shallow = sum / side < bounds.min;
    if (!shallow) {
      if (worstAspect([...row, add], sum + add, side) > worstAspect(row, sum, side)) break;
      const grown = depthRange(items, i, j + 1, scale, horizontal);
      if (!horizontal && (sum + add) / side > grown.max) break;
    }
    row.push(add);
    sum += add;
    minRun += nextMin;
    j++;
  }
  return { horizontal, side, row, sum, j, worst: worstAspect(row, sum, side) };
}

export function subdivide<T extends Sized>(
  items: T[], rect: IntRect, given: Row[], carriedFromEstimates = false,
): { rects: IntRect[]; rows: Row[] } {
  const out: IntRect[] = new Array(items.length);
  const rows: Row[] = [];
  if (items.length === 0) return { rects: out, rows };
  if (items.length === 1) {
    out[0] = { ...rect };
    rows.push({ count: 1, horizontal: alongTheShorterSide(rect) });
    return { rects: out, rows };
  }

  const total = items.reduce((s, it) => s + Math.max(0, it.area), 0);
  if (total <= 0) {
    let x = rect.x;
    items.forEach((_, i) => {
      const next = rect.x + Math.round(((i + 1) / items.length) * rect.w);
      out[i] = { x, y: rect.y, w: next - x, h: rect.h };
      x = next;
    });
    rows.push({ count: items.length, horizontal: true });
    return { rects: out, rows };
  }

  // Why the scale is computed again after every row: https://github.com/milanofthe/sanity/issues/90
  let scale = (rect.w * rect.h) / total;
  let left = total;
  let free: IntRect = { ...rect };
  let i = 0;
  let next = 0;

  while (i < items.length) {
    const greedy = growRow(items, i, scale, free);

    let fixed: Row | null = null;
    if (next < given.length) {
      const g = given[next++];
      const count = Math.min(g.count, items.length - i);
      const along = g.horizontal ? free.w : free.h;
      let run = 0;
      const areas: number[] = [];
      let total = 0;
      for (let k = i; k < i + count; k++) {
        run += Math.max(1, (g.horizontal ? items[k].minW : items[k].minH) ?? 1);
        const a = Math.max(0, items[k].area) * scale;
        areas.push(a);
        total += a;
      }
      const shape = count > 0 ? worstAspect(areas, total, along) : Infinity;
      const [slack, least] = carriedFromEstimates ? carry.aspectLoose : [carry.aspectSlack, carry.aspectFine];
      const fine = Math.max(least, greedy.worst * slack);
      if (count > 0 && run <= along && shape <= fine) {
        fixed = { count, horizontal: g.horizontal };
      } else {
        next = given.length;
      }
    }

    let horizontal: boolean;
    let side: number;
    let row: number[];
    let sum: number;
    let j: number;
    if (fixed) {
      horizontal = fixed.horizontal;
      side = horizontal ? free.w : free.h;
      row = [];
      sum = 0;
      for (j = i; j < i + fixed.count; j++) {
        const add = Math.max(0, items[j].area) * scale;
        row.push(add);
        sum += add;
      }
    } else {
      ({ horizontal, side, row, sum, j } = greedy);
    }

    rows.push({ count: j - i, horizontal });
    const across = horizontal ? free.h : free.w;
    const isLast = j >= items.length;
    const after = items.length - j;
    const bounds = depthRange(items, i, j, scale, horizontal);
    const leavesACellForEachItemAfter = Math.max(1, across - after);
    const wanted = Math.max(1, Math.round(sum / side));
    const depth = isLast
      ? across
      : Math.min(leavesACellForEachItemAfter, Math.max(Math.min(wanted, Math.round(bounds.max)), Math.round(bounds.min), 1));

    const mins = new Array<number>(row.length);
    for (let k = 0; k < row.length; k++) {
      const it = items[i + k];
      mins[k] = Math.max(1, Math.min(side, (horizontal ? it.minW : it.minH) ?? 1));
    }
    const lens = distribute(row, side, mins);

    let pos = 0;
    for (let k = 0; k < row.length; k++) {
      const len = k === row.length - 1 ? Math.max(1, side - pos) : lens[k];
      out[i + k] = horizontal
        ? { x: free.x + pos, y: free.y, w: len, h: depth }
        : { x: free.x, y: free.y + pos, w: depth, h: len };
      pos += len;
    }

    if (horizontal) {
      free = { x: free.x, y: free.y + depth, w: free.w, h: free.h - depth };
    } else {
      free = { x: free.x + depth, y: free.y, w: free.w - depth, h: free.h };
    }
    for (let k = i; k < j; k++) left -= Math.max(0, items[k].area);
    if (left > 0 && free.w > 0 && free.h > 0) scale = (free.w * free.h) / left;
    i = j;
    if (free.w <= 0 || free.h <= 0) {
      gridFallback(items.length - i, rect, out, i);
      break;
    }
  }
  return { rects: out, rows };
}

function gridFallback(count: number, rect: IntRect, out: IntRect[], offset: number): void {
  const cellsAvailable = Math.max(0, rect.w * rect.h);
  const cols = Math.max(1, Math.min(rect.w, Math.ceil(Math.sqrt(count))));
  const rows = Math.max(1, Math.ceil(count / cols));
  const cw = Math.max(1, Math.floor(rect.w / cols));
  const ch = Math.max(1, Math.floor(rect.h / rows));
  for (let k = 0; k < count; k++) {
    if (k >= cellsAvailable) {
      out[offset + k] = { x: rect.x, y: rect.y, w: 0, h: 0 };
      continue;
    }
    const cx = k % cols;
    const cy = Math.floor(k / cols);
    out[offset + k] = {
      x: rect.x + cx * cw,
      y: rect.y + Math.min(cy * ch, Math.max(0, rect.h - ch)),
      w: cw,
      h: ch,
    };
  }
}

export interface Plan {
  keys: string[];
  rows: Row[];
  carriedFromEstimates?: boolean;
}

// Why a relayout keeps the order and the rows of its plan: https://github.com/milanofthe/sanity/issues/90
export function layoutTreemap<T extends Sized>(
  items: T[],
  rect: IntRect,
  assign: (item: T, r: IntRect) => void,
  key?: (item: T) => string,
  plan?: Plan,
): Plan {
  const byArea = (a: { it: T; i: number }, b: { it: T; i: number }) =>
    b.it.area - a.it.area || a.i - b.i;
  const indexed = items.map((it, i) => ({ it, i }));
  let order = indexed.sort(byArea);
  let given: Row[] = [];
  if (key && plan) {
    const at = new Map(plan.keys.map((k, i) => [k, i]));
    const known = order.filter((o) => at.has(key(o.it)))
      .sort((a, b) => at.get(key(a.it))! - at.get(key(b.it))!);
    const fresh = order.filter((o) => !at.has(key(o.it)));
    order = [...known, ...fresh];
    const here = new Set(known.map((o) => key(o.it)));
    let k = 0;
    for (const r of plan.rows) {
      let count = 0;
      for (let n = 0; n < r.count && k < plan.keys.length; n++, k++) {
        if (here.has(plan.keys[k])) count++;
      }
      if (count > 0) given.push({ count, horizontal: r.horizontal });
    }
  }
  const { rects, rows } = subdivide(order.map((o) => o.it), rect, given, plan?.carriedFromEstimates);
  order.forEach((o, k) => assign(o.it, rects[k]));
  return { keys: key ? order.map((o) => key(o.it)) : [], rows };
}

// Why lines wrap rather than clip, and why the caches: https://github.com/milanofthe/sanity/issues/90
import { MAX_COLS } from '../data/wire.ts';

export function rowsFor(len: number, cols: number): number {
  if (cols <= 0) return 1;
  return Math.max(1, Math.ceil(len / cols));
}

export function visualRows(lineCols: ArrayLike<number>, cols: number): number {
  let total = 0;
  for (let i = 0; i < lineCols.length; i++) total += rowsFor(lineCols[i], cols);
  return total;
}

export function wrapOffsets(lineCols: ArrayLike<number>, cols: number): Uint32Array {
  const n = lineCols.length;
  const out = new Uint32Array(n + 1);
  let row = 0;
  for (let i = 0; i < n; i++) {
    out[i] = row;
    row += rowsFor(lineCols[i], cols);
  }
  out[n] = row;
  return out;
}

export function lineAtRow(offsets: Uint32Array, row: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= row) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const MEMO_ENTRIES_PER_FILE = 16;

export function remember<K, V>(
  memo: WeakMap<ArrayLike<number>, Map<K, V>>, lineCols: ArrayLike<number>, key: K, make: () => V,
): V {
  let byKey = memo.get(lineCols);
  if (!byKey) {
    byKey = new Map();
    memo.set(lineCols, byKey);
  }
  const held = byKey.get(key);
  if (held !== undefined) return held;
  const made = Object.freeze(make());
  if (byKey.size >= MEMO_ENTRIES_PER_FILE) byKey.clear();
  byKey.set(key, made);
  return made;
}

const rowMemo = new WeakMap<ArrayLike<number>, Map<number, number>>();

export function visualRowsCached(lineCols: ArrayLike<number>, cols: number): number {
  return remember(rowMemo, lineCols, cols, () => visualRows(lineCols, cols));
}

const coverMemo = new WeakMap<ArrayLike<number>, Map<number, number>>();

export function widthCovering(lineCols: ArrayLike<number>, share: number): number {
  return remember(coverMemo, lineCols, share, () => countedWidthCovering(lineCols, share));
}

const WIDER_THAN_THE_WIRE_FORMAT = MAX_COLS + 1;
const widthCounts = new Uint32Array(WIDER_THAN_THE_WIRE_FORMAT + 1);

function countedWidthCovering(lineCols: ArrayLike<number>, share: number): number {
  widthCounts.fill(0);
  let n = 0;
  let top = 0;
  for (let i = 0; i < lineCols.length; i++) {
    const w = Math.min(WIDER_THAN_THE_WIRE_FORMAT, lineCols[i]);
    if (w <= 0) continue;
    widthCounts[w]++;
    n++;
    if (w > top) top = w;
  }
  if (n === 0) return 1;
  const sortedIndex = Math.min(n - 1, Math.floor((n - 1) * share));
  let seen = 0;
  for (let w = 1; w <= top; w++) {
    seen += widthCounts[w];
    if (seen > sortedIndex) return w;
  }
  return top;
}

// Myers' O(ND) diff: http://www.xmailserver.org/diff2.pdf
// Why line signatures and a bound on the edits: https://github.com/milanofthe/sanity/issues/95

export type Signature = Uint32Array;

export interface LineDiff {
  removed: number[];
  added: number[];
  wholesale: boolean;
}

const MAX_EDITS = 400;

export function signatures(
  lineCount: number,
  lineCols: ArrayLike<number>,
  spanStart: ArrayLike<number>,
  spans: ArrayLike<number>,
): Signature {
  const out = new Uint32Array(lineCount);
  for (let i = 0; i < lineCount; i++) {
    // FNV-1a: http://www.isthe.com/chongo/tech/comp/fnv/
    let h = 0x811c9dc5;
    h = ((h ^ (lineCols[i] & 0xffff)) * 0x01000193) >>> 0;
    const from = spanStart[i];
    const to = spanStart[i + 1];
    for (let s = from; s < to; s++) {
      const v = spans[s];
      h = ((h ^ (v & 0xffff)) * 0x01000193) >>> 0;
      h = ((h ^ (v >>> 16)) * 0x01000193) >>> 0;
    }
    out[i] = h;
  }
  return out;
}

function trim(a: Signature, b: Signature): [number, number] {
  const n = Math.min(a.length, b.length);
  let head = 0;
  while (head < n && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < n - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return [head, tail];
}

export function diffLines(before: Signature, after: Signature): LineDiff {
  if (before.length === 0 && after.length === 0) {
    return { removed: [], added: [], wholesale: false };
  }

  const [head, tail] = trim(before, after);
  const aLen = before.length - head - tail;
  const bLen = after.length - head - tail;

  if (aLen === 0 && bLen === 0) {
    return { removed: [], added: [], wholesale: false };
  }
  if (aLen === 0) {
    return {
      removed: [],
      added: Array.from({ length: bLen }, (_, i) => head + i),
      wholesale: false,
    };
  }
  if (bLen === 0) {
    return {
      removed: Array.from({ length: aLen }, (_, i) => head + i),
      added: [],
      wholesale: false,
    };
  }

  const max = aLen + bLen;
  if (max > MAX_EDITS * 4) {
    return whole(before.length, after.length);
  }

  const offset = max;
  const v = new Int32Array(2 * max + 1).fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const goDown = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
      let x = goDown ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < aLen && y < bLen && before[head + x] === after[head + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= aLen && y >= bLen) {
        return walkBack(trace, d, k, offset, head, aLen, bLen);
      }
    }
    if (d > MAX_EDITS) return whole(before.length, after.length);
  }
  return whole(before.length, after.length);
}

function whole(aLen: number, bLen: number): LineDiff {
  return {
    removed: Array.from({ length: aLen }, (_, i) => i),
    added: Array.from({ length: bLen }, (_, i) => i),
    wholesale: true,
  };
}

function walkBack(
  trace: Int32Array[],
  d: number,
  kEnd: number,
  offset: number,
  head: number,
  aLen: number,
  bLen: number,
): LineDiff {
  const removed: number[] = [];
  const added: number[] = [];
  let x = aLen;
  let y = bLen;
  let k = kEnd;

  for (let step = d; step > 0; step--) {
    const v = trace[step];
    const goDown = k === -step || (k !== step && v[offset + k - 1] < v[offset + k + 1]);
    const kPrev = goDown ? k + 1 : k - 1;
    const xStart = v[offset + kPrev];
    const yStart = xStart - kPrev;
    const xMid = goDown ? xStart : xStart + 1;
    const yMid = xMid - k;
    while (x > xMid && y > yMid) {
      x--;
      y--;
    }
    if (goDown) added.push(head + yStart);
    else removed.push(head + xStart);
    x = xStart;
    y = yStart;
    k = kPrev;
  }

  removed.reverse();
  added.reverse();
  return { removed, added, wholesale: false };
}

export interface Seam {
  line: number;
  side: 'above' | 'below';
}

export function seams(diff: LineDiff, oldLen: number, newLen: number): Seam[] {
  if (diff.removed.length === 0) return [];
  const removed = new Set(diff.removed);
  const added = new Set(diff.added);
  const out: Seam[] = [];

  let oi = 0;
  let ni = 0;
  while (oi < oldLen || ni < newLen) {
    if (oi < oldLen && removed.has(oi)) {
      const past = ni >= newLen;
      const at = past ? newLen - 1 : ni;
      if (at >= 0 && !added.has(at) && out[out.length - 1]?.line !== at) {
        out.push({ line: at, side: past ? 'below' : 'above' });
      }
      oi++;
      continue;
    }
    if (ni < newLen && added.has(ni)) {
      ni++;
      continue;
    }
    oi++;
    ni++;
  }
  return out;
}

// Why three tiers, and not a fourth: https://github.com/milanofthe/sanity/issues/95

export type Score = number | null;

const NAME_RUN = 0;
const PATH_RUN = 1000;
const NAME_GAPS = 2000;
const POSITION_WEIGHT = 0.1;
const LENGTH_WEIGHT = 0.01;

function subsequenceSpan(q: string, s: string): number {
  let i = 0;
  let first = -1;
  for (let k = 0; k < s.length && i < q.length; k++) {
    if (s[k] !== q[i]) continue;
    if (first < 0) first = k;
    i++;
    if (i === q.length) return k - first + 1;
  }
  return -1;
}

export function score(query: string, path: string): Score {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const p = path.toLowerCase();
  const cut = p.lastIndexOf('/') + 1;
  const name = p.slice(cut);

  const inName = name.indexOf(q);
  if (inName >= 0) return NAME_RUN + inName * POSITION_WEIGHT + name.length * LENGTH_WEIGHT;

  const inPath = p.indexOf(q);
  if (inPath >= 0) return PATH_RUN + inPath * POSITION_WEIGHT + p.length * LENGTH_WEIGHT;

  const nameSpan = subsequenceSpan(q, name);
  if (nameSpan >= 0) return NAME_GAPS + nameSpan * POSITION_WEIGHT + name.length * LENGTH_WEIGHT;

  return null;
}

export interface Ranked {
  path: string;
  score: number;
}

export function rank(query: string, paths: Iterable<string>): Ranked[] {
  const out: Ranked[] = [];
  for (const path of paths) {
    const s = score(query, path);
    if (s !== null) out.push({ path, score: s });
  }
  out.sort((a, b) => a.score - b.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

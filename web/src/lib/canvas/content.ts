// Why a copy of find_in_text in the browser: https://github.com/milanofthe/sanity/issues/95

export interface FileHits {
  path: string;
  at: number[];
  more: number;
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

export function findInText(
  text: string, needleLower: string, cap: number,
): { at: number[]; more: number } {
  const at: number[] = [];
  let more = 0;
  if (!needleLower) return { at, more };

  const lines = text.split('\n');
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line];
    const s = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (s.length < needleLower.length) continue;
    const lower = asciiLower(s);
    let from = 0;
    for (;;) {
      const found = lower.indexOf(needleLower, from);
      if (found < 0) break;
      if (at.length / 2 < cap) at.push(line, [...s.slice(0, found)].length);
      else more++;
      from = found + needleLower.length;
    }
  }
  return { at, more };
}

export function findInTexts(
  texts: Iterable<[string, string]>, query: string, cap: number,
): FileHits[] {
  const needle = asciiLower(query);
  const out: FileHits[] = [];
  if (!needle) return out;
  for (const [path, text] of texts) {
    const { at, more } = findInText(text, needle, cap);
    if (at.length > 0) out.push({ path, at, more });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

export function countHits(files: FileHits[]): { shown: number; total: number } {
  let shown = 0;
  let total = 0;
  for (const f of files) {
    shown += f.at.length / 2;
    total += f.at.length / 2 + f.more;
  }
  return { shown, total };
}

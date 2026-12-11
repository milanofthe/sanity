// Why the canvas expands tabs: https://github.com/milanofthe/sanity/issues/90
export const TAB_WIDTH = 4;

export function expandTabs(line: string): string {
  if (!line.includes('\t')) return line;
  let out = '';
  let col = 0;
  for (const ch of line) {
    if (ch === '\t') {
      const width = TAB_WIDTH - (col % TAB_WIDTH);
      out += ' '.repeat(width);
      col += width;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

export function expandLines(text: string): string[] {
  return text.split('\n').map((line) =>
    expandTabs(line.endsWith('\r') ? line.slice(0, -1) : line),
  );
}

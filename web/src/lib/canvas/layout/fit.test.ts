import test from 'node:test';
import assert from 'node:assert/strict';
import { fitting, metrics, picture } from '../../metrics.ts';
import { synthRepo } from '../data/synth.ts';
import { decodeFile } from '../data/wire.ts';
import { computeLayout, layoutStats, mediaWant, passesUsed, type FileEntry, type FitLayout } from './tree.ts';
import { fillSlot, mediaBox, MIN_PANEL_COLS, panelArea } from './panel.ts';

const view = { w: 1600, h: 1000 };

const pathShare = (path: string): number => {
  let h = 2166136261;
  for (let i = 0; i < path.length; i++) h = ((h ^ path.charCodeAt(i)) * 16777619) >>> 0;
  return (h % 1000) / 1000;
};

const PICTURES = [{ w: 3900, h: 700 }, { w: 1600, h: 900 }, { w: 1024, h: 1024 }, { w: 256, h: 256 }, { w: 32, h: 32 }];

function layoutCheckShape(files: number, lines: number, stubs = 0, media = 0): FileEntry[] {
  const repo = synthRepo({ fileCount: files, seed: 7, medianLines: lines });
  return repo.entries.map((e, i) => {
    const share = pathShare(e.path);
    if (share < media) {
      const p = PICTURES[i % PICTURES.length];
      return { ...e, lineCount: 0, maxCols: 0, clipCols: 0, media: { kind: 'image' as const, w: p.w, h: p.h, pages: 0 } };
    }
    return { ...e, stub: share < stubs, lineCols: decodeFile(repo.payloads.get(e.path)!).lineCols };
  });
}

const SHAPES: [string, () => FileEntry[]][] = [
  ['120 files of 90 lines', () => layoutCheckShape(120, 90)],
  ['400 files of 180 lines', () => layoutCheckShape(400, 180)],
  ['1200 files of 400 lines', () => layoutCheckShape(1200, 400)],
  ['800 files of 12 lines', () => layoutCheckShape(800, 12)],
  ['200 files of 4000 lines', () => layoutCheckShape(200, 4000)],
  ['600 files, two thirds placeholders', () => layoutCheckShape(600, 200, 0.66)],
  ['500 files, an eighth pictures', () => layoutCheckShape(500, 200, 0, 0.12)],
];

const laidOut = new Map<string, { layout: FitLayout; passes: number }>();
const layoutOf = (name: string, entries: () => FileEntry[]) => {
  let held = laidOut.get(name);
  if (!held) {
    const layout = computeLayout(entries(), view);
    held = { layout, passes: passesUsed };
    laidOut.set(name, held);
  }
  return held;
};

test('every panel can be drawn, holds its lines, sits on the grid and inside its directory', () => {
  for (const [name, entries] of SHAPES) {
    const s = layoutStats(layoutOf(name, entries).layout);
    const broken = { unusable: s.unusable, overflowing: s.overflowing, hiddenStubs: s.hiddenStubs, escapes: s.escapes, overlaps: s.overlaps, offGrid: s.offGrid };
    assert.deepEqual(broken, { unusable: 0, overflowing: 0, hiddenStubs: 0, escapes: 0, overlaps: 0, offGrid: 0 }, name);
  }
});

test('the fitting loop settles before its cap', () => {
  for (const [name, entries] of SHAPES) {
    const { passes } = layoutOf(name, entries);
    assert.ok(passes < fitting.passes, `${name}: ${passes} passes`);
  }
});

test('directories are listed outermost first', () => {
  for (const [name, entries] of SHAPES) {
    const { dirs } = layoutOf(name, entries).layout;
    for (let i = 1; i < dirs.length; i++) assert.ok(dirs[i - 1].depth <= dirs[i].depth, `${name}: ${dirs[i].path}`);
  }
});

const longLines = (n: number, len: number) =>
  Uint16Array.from({ length: n }, (_, i) => (i % 7 === 0 ? 0 : len - (i % 5) * 3));

const slotsOf = (lineCols: Uint16Array, each: (fit: ReturnType<typeof fillSlot>, clipCols: number) => void) => {
  const clipCols = Math.max(...lineCols);
  for (let w = 4; w <= 160; w += 3) {
    for (let h = 3; h <= 120; h += 5) each(fillSlot(lineCols, clipCols, w * metrics.lineHeight, h * metrics.lineHeight), clipCols);
  }
};

test('every code column starts on the character lattice', () => {
  for (const [n, len] of [[300, 120], [2000, 80], [150, 60]]) {
    slotsOf(longLines(n, len), (fit) => assert.equal(fit.pitch % metrics.charWidth, 0, `pitch ${fit.pitch}`));
  }
});

test('surplus slot width becomes gutter, not text wider than the longest line', () => {
  for (const [n, len] of [[300, 120], [2000, 80], [150, 60]]) {
    slotsOf(longLines(n, len), (fit, clipCols) =>
      assert.ok(fit.cols <= Math.max(MIN_PANEL_COLS, clipCols), `${fit.cols} columns of text for lines of ${clipCols}`));
  }
});

test('one line more rarely changes the preferred size of a panel', () => {
  let changed = 0;
  let tried = 0;
  for (let n = 40; n < 3000; n += 7) {
    tried++;
    if (panelArea(new Uint16Array(n).fill(50), 50) !== panelArea(new Uint16Array(n + 1).fill(50), 50)) changed++;
  }
  assert.ok(changed * 20 < tried, `${changed} of ${tried} sizes changed`);
});

test('the panel of a picture keeps its proportion under both ceilings', () => {
  const widest = picture.maxCols * metrics.charWidth;
  const tallest = picture.maxLines * metrics.lineHeight;
  for (const [w, h] of [[1080, 2340], [4000, 2000], [3900, 700], [1600, 900], [2000, 3000]]) {
    const box = mediaBox(w / h, w * h);
    assert.ok(box.w <= widest + 1e-9 && box.h <= tallest + 1e-9, `${w}x${h}: ${box.w} by ${box.h}`);
    assert.ok(Math.abs(box.w / box.h / (w / h) - 1) < 1e-9, `${w}x${h}: ${box.w} by ${box.h}`);
  }
});

test('a picture placed among code comes out as large as it asked for', () => {
  const { layout } = layoutOf('500 files, an eighth pictures', SHAPES[6][1]);
  for (const f of layout.files.filter((f) => f.media)) {
    const want = mediaWant(f.media!);
    assert.ok(f.w * f.h >= want.w * want.h * 0.95, `${f.path}: ${f.w} by ${f.h} against ${want.w} by ${want.h}`);
  }
});

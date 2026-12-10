// Run with: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout, mediaContent, mediaWant, pageGrid, pageSheet, type FileEntry, type Layout } from './tree.ts';
import type { Rect } from './treemap.ts';

const files = (n: number): FileEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    path: `${['src', 'lib', 'tests'][i % 3]}/${i % 5 === 0 ? 'deep/' : ''}f${i}.rs`,
    lineCount: 40 + ((i * 37) % 400),
    maxCols: 30 + ((i * 13) % 60),
  }));

const view = { w: 1400, h: 900 };
const rects = (l: Layout) => new Map(l.files.map((f) => [f.path, [f.x, f.y, f.w, f.h]]));

// Centres as a share of the canvas, so the canvas growing is not movement.
const centre = (l: Layout, f: Rect) => {
  const [x0, y0, x1, y1] = l.bounds;
  return [(f.x + f.w / 2 - x0) / (x1 - x0), (f.y + f.h / 2 - y0) / (y1 - y0)];
};

const moves = (from: Layout, to: Layout) => {
  const before = new Map(from.files.map((f) => [f.path, centre(from, f)]));
  let far = 0;
  let noticeable = 0;
  for (const f of to.files) {
    const p = before.get(f.path);
    if (!p) continue;
    const q = centre(to, f);
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    far = Math.max(far, d);
    if (d > 0.01) noticeable++;
  }
  return { far, noticeable };
};

test('laid out again from itself, a layout does not move', () => {
  const report = { kind: 'document' as const, w: 595, h: 842, pages: 40, expanded: true };
  for (const all of [files(120), [...files(120), { path: 'docs/report.pdf', lineCount: 0, maxCols: 0, media: report }]]) {
    const first = computeLayout(all, view);
    const again = computeLayout(all, view, first);
    assert.equal(again.continued, true);
    assert.deepEqual(rects(again), rects(first));
  }
});

test('a new file moves little, and nothing far, laid out from the layout before', () => {
  const all = files(120);
  const first = computeLayout(all, view);
  const next = computeLayout([...all, { path: 'lib/fresh.rs', lineCount: 60, maxCols: 50 }], view, first);
  assert.equal(next.continued, true);
  assert.ok(next.files.some((f) => f.path === 'lib/fresh.rs'));
  // Three directories share the root, so the one that gained a file pushes
  // the other two along by a little; nothing may jump.
  // The room the file takes comes from the end of its directory, where the
  // new file goes, so the panels there give way and the rest stay. From
  // scratch the same file reshuffles most of the canvas.
  const carried = moves(first, next);
  const fresh = moves(first, computeLayout([...all, { path: 'lib/fresh.rs', lineCount: 60, maxCols: 50 }], view));
  assert.ok(carried.far < 0.08, `a panel moved ${(carried.far * 100).toFixed(1)} percent of the canvas`);
  assert.ok(
    carried.noticeable * 3 < fresh.noticeable,
    `${carried.noticeable} panels moved noticeably, ${fresh.noticeable} from scratch`,
  );
});

test('the pages of a document are a grid near a screen, and never an empty row', () => {
  // Two A4 pages side by side, not one above the other.
  assert.deepEqual(pageGrid(2, 595 / 842), { cols: 2, rows: 1 });
  for (const [pages, aspect] of [[3, 0.707], [7, 0.707], [26, 454 / 255], [40, 0.707], [400, 0.707]]) {
    const { cols, rows } = pageGrid(pages, aspect);
    assert.ok(cols * rows >= pages, `${pages} pages fit`);
    assert.ok((rows - 1) * cols < pages, `${pages} pages leave no empty row`);
    const w = cols * aspect;
    assert.ok(w / rows > 0.6 && w / rows < 4, `${pages} pages at ${cols} by ${rows}`);
  }
});

test('an expanded document gives every page the room its one page has collapsed', () => {
  for (const [w, h, pages] of [[595, 842, 2], [595, 842, 16], [454, 255, 26], [612, 792, 400], [0, 0, 7]]) {
    const doc = { kind: 'document' as const, w, h, pages };
    const one = mediaContent(doc);
    const all = mediaContent({ ...doc, expanded: true });
    const sheet = pageSheet(pages, one.w, one.h);
    const drawn = Math.min(all.w / sheet.w, all.h / sheet.h) * one.w;
    assert.ok(Math.abs(drawn / one.w - 1) < 1e-9, `${pages} pages: a page ${drawn} wide against ${one.w}`);
    assert.ok(all.w * all.h >= pages * one.w * one.h, `${pages} pages in ${all.w} by ${all.h}`);
  }
  const doc = { kind: 'document' as const, w: 595, h: 842, pages: 1 };
  assert.deepEqual(mediaContent({ ...doc, expanded: true }), mediaContent(doc));
});

test('laid out among code, an expanded document takes the room of its pages', () => {
  const doc = { kind: 'document' as const, w: 595, h: 842, pages: 12 };
  const entries = (expanded: boolean): FileEntry[] => [
    ...files(120),
    { path: 'docs/report.pdf', lineCount: 0, maxCols: 0, media: { ...doc, expanded } },
  ];
  const panel = (l: Layout) => l.files.find((f) => f.path === 'docs/report.pdf')!;
  const one = panel(computeLayout(entries(false), view));
  const all = panel(computeLayout(entries(true), view));
  const want = mediaWant({ ...doc, expanded: true });
  const ratio = (all.w * all.h) / (one.w * one.h);
  assert.ok(ratio > doc.pages * 0.8, `${ratio.toFixed(1)} times the collapsed panel for ${doc.pages} pages`);
  assert.ok(all.w * all.h >= want.w * want.h * 0.95, `${all.w} by ${all.h} against ${want.w} by ${want.h}`);
});

test('a folder filling in follows its files from the layout of its estimates', () => {
  // Estimated sizes off by up to a fifth either way, as they are for a file
  // whose head is not like the rest of it; then the real ones arrive.
  const real = files(120);
  const estimated = real.map((f, i) => ({ ...f, lineCount: Math.max(1, Math.round(f.lineCount * (0.8 + (i % 5) * 0.1))) }));
  const first = computeLayout(estimated, view);
  const filled = computeLayout(real, view, first, true);
  assert.equal(filled.continued, true);
  const { far } = moves(first, filled);
  // Nothing jumps: the panels slide to their real sizes where they are.
  assert.ok(far < 0.1, `a panel moved ${(far * 100).toFixed(1)} percent of the canvas`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { crumbsTo, draggedWidth, folderName, settledWidth, treeChildren } from './filetree.ts';
import { computeLayout, type FileEntry } from './canvas/layout/tree.ts';

const entry = (path: string, stub = false): FileEntry => ({ path, lineCount: 30, maxCols: 40, stub });

const layout = computeLayout(
  [
    entry('README.md'),
    entry('src/main.ts'),
    entry('src/core/a.ts'),
    entry('src/core/b.ts'),
    entry('src/core/gen.json', true),
    entry('docs/guide.md'),
  ],
  { w: 1400, h: 900 },
);

test('a directory lists its directories first, then its files, stubs included', () => {
  assert.deepEqual(treeChildren(layout.root).map((e) => e.path), ['docs', 'src', 'README.md']);
  const src = treeChildren(layout.root).find((e) => e.path === 'src')!.dir!;
  assert.deepEqual(treeChildren(src).map((e) => e.path), ['src/core', 'src/main.ts']);
  const core = treeChildren(src)[0].dir!;
  const entries = treeChildren(core);
  assert.deepEqual(entries.map((e) => e.path), ['src/core/a.ts', 'src/core/b.ts', 'src/core/gen.json']);
  assert.equal(entries[2].stub, true);
  assert.ok(entries.every((e) => e.dir === null && e.layoutDepth === core.depth + 1));
});

test('the crumbs lead from the project to the rendering root', () => {
  assert.deepEqual(crumbsTo('', 'sanity'), [{ path: '', name: 'sanity' }]);
  assert.deepEqual(crumbsTo('web/src/lib', 'sanity').map((c) => c.path), ['', 'web', 'web/src', 'web/src/lib']);
  assert.equal(folderName('/home/me/sanity/'), 'sanity');
  assert.equal(folderName('C:\\Repositories\\sanity'), 'sanity');
});

const BOUNDS = { rail: 26, min: 190, max: 440 };

test('a drag follows the pointer between the rail and the widest tree', () => {
  assert.equal(draggedWidth(300, BOUNDS), 300);
  assert.equal(draggedWidth(5, BOUNDS), BOUNDS.rail);
  assert.equal(draggedWidth(900, BOUNDS), BOUNDS.max);
});

test('a released drag snaps below the narrowest tree, to the rail or open', () => {
  assert.equal(settledWidth(300, BOUNDS), 300);
  assert.equal(settledWidth(900, BOUNDS), BOUNDS.max);
  assert.equal(settledWidth(150, BOUNDS), BOUNDS.min);
  assert.equal(settledWidth(60, BOUNDS), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { crumbsTo, folderName, treeRows } from './filetree.ts';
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

test('a folded directory produces one row and none of its contents', () => {
  const rows = treeRows(layout.root, new Set());
  assert.deepEqual(rows.map((r) => r.path), ['docs', 'src', 'README.md']);
  assert.ok(rows.every((r) => r.depth === 0));
});

test('an unfolded directory lists its directories first, then its files, stubs included', () => {
  const rows = treeRows(layout.root, new Set(['src', 'src/core']));
  assert.deepEqual(
    rows.map((r) => `${r.depth} ${r.path}`),
    ['0 docs', '0 src', '1 src/core', '2 src/core/a.ts', '2 src/core/b.ts', '2 src/core/gen.json',
      '1 src/main.ts', '0 README.md'],
  );
  assert.equal(rows.find((r) => r.path === 'src/core/gen.json')?.stub, true);
  assert.equal(rows.find((r) => r.path === 'src')?.open, true);
});

test('a directory inside a folded one stays hidden even when it is marked open', () => {
  const rows = treeRows(layout.root, new Set(['src/core']));
  assert.ok(!rows.some((r) => r.path.startsWith('src/')));
});

test('the crumbs lead from the project to the rendering root', () => {
  assert.deepEqual(crumbsTo('', 'sanity'), [{ path: '', name: 'sanity' }]);
  assert.deepEqual(crumbsTo('web/src/lib', 'sanity').map((c) => c.path), ['', 'web', 'web/src', 'web/src/lib']);
  assert.equal(folderName('/home/me/sanity/'), 'sanity');
  assert.equal(folderName('C:\\Repositories\\sanity'), 'sanity');
});

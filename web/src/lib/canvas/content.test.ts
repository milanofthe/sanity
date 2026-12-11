import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { countHits, findInText, findInTexts } from './content.ts';

describe('the cases of find_in_text in crates/sanity-core/src/find.rs', () => {
  test('finds every occurrence with its line and column', () => {
    const { at, more } = findInText('let x = 1;\nlet y = x + x;\n', 'x', 10);
    assert.equal(more, 0);
    assert.deepEqual(at, [0, 4, 1, 8, 1, 12]);
  });

  test('ignores case on both sides', () => {
    assert.equal(findInText('Foo FOO foo', 'foo', 10).at.length / 2, 3);
  });

  test('only ASCII letters are folded', () => {
    assert.deepEqual(findInText('\u00c4rger \u00e4rger', '\u00e4rger', 10).at, [0, 6]);
  });

  test('an empty query finds nothing', () => {
    const { at, more } = findInText('anything', '', 10);
    assert.deepEqual(at, []);
    assert.equal(more, 0);
  });

  test('a hit does not overlap the one before it', () => {
    assert.deepEqual(findInText('aaa', 'aa', 10).at, [0, 0]);
    assert.deepEqual(findInText('aaaa', 'aa', 10).at, [0, 0, 0, 2]);
  });

  test('columns are characters, not bytes', () => {
    assert.deepEqual(findInText('\u00fcb\u{1f600}b x', 'x', 10).at, [0, 5]);
  });

  test('the cap counts what it leaves out', () => {
    const { at, more } = findInText('x x x x x', 'x', 2);
    assert.equal(at.length / 2, 2);
    assert.equal(more, 3);
  });

  test('a line shorter than the query is skipped', () => {
    assert.deepEqual(findInText('a\nab\nabc\n', 'abc', 10).at, [2, 0]);
  });

  test('a needle with no hit reports none', () => {
    const { at, more } = findInText('the quick brown fox', 'zebra', 10);
    assert.deepEqual(at, []);
    assert.equal(more, 0);
  });
});

test('a carriage return is not part of the line', () => {
  assert.deepEqual(findInText('ab\r\nxb\r\n', 'b', 10).at, [0, 1, 1, 1]);
});

test('a query is folded over ASCII only', () => {
  const files = findInTexts([['a.ts', 'FOO \u00c4rger \u00e4rger']], 'Foo \u00c4rger', 10);
  assert.deepEqual(files.map((f) => f.at), [[0, 0]]);
});

test('files with no hit are left out, and the rest come in path order', () => {
  const files = findInTexts(
    [
      ['b.ts', 'nothing at all'],
      ['a.ts', 'a hit here\nand here\n'],
      ['c.ts', 'here too'],
    ],
    'here',
    10,
  );
  assert.deepEqual(files.map((f) => f.path), ['a.ts', 'c.ts']);
  assert.deepEqual(countHits(files), { shown: 3, total: 3 });
});

test('the count separates what is shown from what there is', () => {
  const files = findInTexts([['a.ts', 'x x x x']], 'x', 2);
  assert.deepEqual(countHits(files), { shown: 2, total: 4 });
});

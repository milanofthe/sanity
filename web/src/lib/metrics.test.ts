import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CELL, columns, metrics, overview } from './metrics.ts';

const { charWidth, lineHeight } = metrics;

test('the cell divides evenly by the character metrics', () => {
  assert.equal(CELL % lineHeight, 0, 'cell must be whole lines tall');
  assert.equal(CELL % charWidth, 0, 'cell must be whole characters wide');
});

test('the text origin lands on the lattice', () => {
  assert.equal((metrics.titleHeight + metrics.panelPadY) % lineHeight, 0);
  assert.equal(metrics.panelPadX % charWidth, 0);
});

test('column gutters and directory frames stay on the lattice', () => {
  assert.equal(metrics.columnGutter % charWidth, 0);
  assert.equal(metrics.dirPad % CELL, 0);
  assert.equal(metrics.dirLabelHeight % CELL, 0);
});

test('a panel of whole cells holds whole lines and characters', () => {
  for (const cellsW of [4, 7, 13, 40, 97]) {
    for (const cellsH of [2, 3, 11, 30, 64]) {
      const innerW = cellsW * CELL - 2 * metrics.panelPadX;
      const innerH = cellsH * CELL - metrics.titleHeight - 2 * metrics.panelPadY;
      assert.equal(innerW % charWidth, 0, `${cellsW}x${cellsH} width off lattice`);
      assert.equal(innerH % lineHeight, 0, `${cellsW}x${cellsH} height off lattice`);
    }
  }
});

test('the overview texture is at least one texel per character', () => {
  assert.ok(
    overview.texCols >= columns.max,
    `texCols ${overview.texCols} < max panel columns ${columns.max}`,
  );
});

test('the column bounds are ordered', () => {
  assert.ok(columns.hardMin < columns.preferredMin);
  assert.ok(columns.preferredMin < columns.max);
});

// Why a panel wraps into columns and is its slot: https://github.com/milanofthe/sanity/issues/90
import { columns as colBounds, metrics, picture } from '../../metrics.ts';
import { remember, visualRowsCached } from './wrap.ts';

const TARGET_ASPECT = 1.0;
export const MAX_COLUMNS = colBounds.maxPerPanel;
const MIN_COLUMN_LINES = colBounds.minLines;
const MIN_LINES_PER_COLUMN = colBounds.minPerColumn;
export const SMALL_FILE_LINES = 150;

export function columnsWorth(rows: number): number {
  return Math.max(1, Math.min(MAX_COLUMNS, Math.floor(rows / MIN_LINES_PER_COLUMN)));
}

const HARD_MIN_COLS = colBounds.hardMin;
export const MIN_PANEL_COLS = colBounds.preferredMin;
export const MAX_PANEL_COLS = colBounds.max;
export const COLUMN_GUTTER = metrics.columnGutter;

// Why sizes are quantized: https://github.com/milanofthe/sanity/issues/90
function quantize(n: number, min = 8): number {
  if (n <= min) return min;
  const mag = 2 ** Math.floor(Math.log2(n));
  const step = Math.max(min, mag / 8);
  return Math.ceil(n / step) * step;
}

export interface PanelGeometry {
  cols: number;
  numberCols: number;
  columns: number;
  linesPerColumn: number;
  pitch: number;
  w: number;
  h: number;
}

// Why a picture is at most one code column: https://github.com/milanofthe/sanity/issues/90
export function mediaBox(aspect: number, pixels: number): { w: number; h: number } {
  const a = Math.max(0.1, Math.min(10, aspect));
  const wanted = Math.sqrt(Math.max(1, pixels) * picture.pixelShare * a);
  const widthAtMaxLines = picture.maxLines * metrics.lineHeight * a;
  const innerW = Math.max(
    MIN_PANEL_COLS * metrics.charWidth,
    Math.min(picture.maxCols * metrics.charWidth, widthAtMaxLines, wanted),
  );
  const lines = Math.max(picture.minLines, innerW / a / metrics.lineHeight);
  return { w: innerW, h: lines * metrics.lineHeight };
}

export function mediaGeometry(innerW: number, innerH: number): PanelGeometry {
  return {
    cols: MIN_PANEL_COLS,
    numberCols: 0,
    columns: 1,
    linesPerColumn: 0,
    pitch: innerW + COLUMN_GUTTER,
    w: innerW + 2 * metrics.panelPadX,
    h: innerH + metrics.titleHeight + 2 * metrics.panelPadY,
  };
}

export function stubGeometry(): PanelGeometry {
  return {
    cols: MIN_PANEL_COLS,
    numberCols: 0,
    columns: 1,
    linesPerColumn: 0,
    pitch: MIN_PANEL_COLS * metrics.charWidth + COLUMN_GUTTER,
    w: MIN_PANEL_COLS * metrics.charWidth + 2 * metrics.panelPadX,
    h: metrics.titleHeight,
  };
}

export function stubArea(): number {
  const g = stubGeometry();
  return g.w * g.h;
}

function panelCols(maxCols: number): number {
  return Math.min(MAX_PANEL_COLS, Math.max(MIN_PANEL_COLS, quantize(Math.max(1, maxCols), 8)));
}

export function panelArea(lineCols: ArrayLike<number>, maxCols: number): number {
  const g = panelGeometry(lineCols, maxCols);
  return g.w * g.h;
}

// Why ok, usable, holdsAll, crowded and narrow are apart: https://github.com/milanofthe/sanity/issues/90
export interface SlotFit extends PanelGeometry {
  ok: boolean;
  usable: boolean;
  holdsAll: boolean;
  crowded: boolean;
  narrow: boolean;
}

const LINE_NUMBER_MIN_COLS = 28;

export function numberColsFor(lineCount: number, availableCols: number): number {
  const digits = String(Math.max(1, lineCount)).length;
  return availableCols >= digits + 1 + LINE_NUMBER_MIN_COLS ? digits + 1 : 0;
}

// Why both are memoised per line-width array: https://github.com/milanofthe/sanity/issues/90
const slotMemo = new WeakMap<ArrayLike<number>, Map<string, SlotFit>>();
const shapeMemo = new WeakMap<ArrayLike<number>, Map<number, PanelGeometry>>();

export function fillSlot(
  lineCols: ArrayLike<number>, clipCols: number, slotW: number, slotH: number,
  fullCols = 0,
): SlotFit {
  return remember(slotMemo, lineCols, `${clipCols},${slotW},${slotH},${fullCols}`,
    () => fillSlotNow(lineCols, clipCols, slotW, slotH, fullCols));
}

function fillSlotNow(
  lineCols: ArrayLike<number>, clipCols: number, slotW: number, slotH: number,
  fullCols: number,
): SlotFit {
  const innerW = slotW - 2 * metrics.panelPadX;
  const innerH = slotH - metrics.titleHeight - 2 * metrics.panelPadY;
  const lineCount = Math.max(1, lineCols.length);

  if (innerW < metrics.charWidth * HARD_MIN_COLS || innerH < metrics.lineHeight) {
    return {
      cols: HARD_MIN_COLS,
      numberCols: 0,
      columns: 1,
      linesPerColumn: Math.max(1, Math.floor(innerH / metrics.lineHeight)),
      pitch: HARD_MIN_COLS * metrics.charWidth + COLUMN_GUTTER,
      w: slotW,
      h: slotH,
      ok: false,
      usable: false,
      holdsAll: false,
      crowded: false,
      narrow: false,
    };
  }

  const linesPerColumn = Math.max(1, Math.floor(innerH / metrics.lineHeight));

  // Why the loop applies the caps of the final width: https://github.com/milanofthe/sanity/issues/90
  const latticePitch = (n: number) =>
    Math.floor((innerW + COLUMN_GUTTER) / n / metrics.charWidth) * metrics.charWidth;
  const longestLineCols = Math.max(MIN_PANEL_COLS, Math.min(MAX_PANEL_COLS, clipCols));
  const textWidthAt = (n: number) => {
    const avail = Math.floor((latticePitch(n) - COLUMN_GUTTER) / metrics.charWidth);
    const margin = numberColsFor(lineCount, avail);
    return Math.max(HARD_MIN_COLS, Math.min(avail - margin, longestLineCols));
  };

  let columns = Math.max(
    1,
    Math.min(columnsWorth(lineCount), Math.ceil(lineCount / linesPerColumn)),
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const rows = visualRowsCached(lineCols, textWidthAt(columns));
    const next = Math.min(MAX_COLUMNS, Math.max(1, Math.ceil(rows / linesPerColumn)));
    if (next <= columns) break;
    columns = next;
  }

  const pitch = latticePitch(columns);
  const available = Math.floor((pitch - COLUMN_GUTTER) / metrics.charWidth);
  const numberCols = numberColsFor(lineCount, available);
  const cols = Math.max(HARD_MIN_COLS, Math.min(available - numberCols, longestLineCols));

  const neededRows = visualRowsCached(lineCols, cols);
  const holdsAll = columns * linesPerColumn >= neededRows;

  return {
    cols,
    numberCols,
    columns,
    linesPerColumn,
    pitch,
    w: slotW,
    h: slotH,
    ok: available >= MIN_PANEL_COLS && holdsAll,
    usable: available >= HARD_MIN_COLS,
    holdsAll,
    crowded: columns > columnsWorth(neededRows),
    narrow: cols < fullCols,
  };
}

export function panelGeometry(
  lineCols: ArrayLike<number>, maxCols: number,
): PanelGeometry {
  return remember(shapeMemo, lineCols, maxCols, () => panelGeometryNow(lineCols, maxCols));
}

function panelGeometryNow(
  lineCols: ArrayLike<number>, maxCols: number,
): PanelGeometry {
  const cols = panelCols(maxCols);
  const rows = Math.max(1, visualRowsCached(lineCols, cols));
  const numberCols = numberColsFor(lineCols.length, cols + 8);
  const colWidth = (cols + numberCols) * metrics.charWidth;
  const columnsForTargetAspect = Math.sqrt((TARGET_ASPECT * rows * metrics.lineHeight) / colWidth);
  const columns = Math.min(columnsWorth(rows), Math.max(1, Math.round(columnsForTargetAspect)));

  const linesPerColumn = quantize(Math.ceil(rows / columns), MIN_COLUMN_LINES);
  const inner = {
    w: columns * colWidth + (columns - 1) * COLUMN_GUTTER,
    h: linesPerColumn * metrics.lineHeight,
  };

  return {
    cols,
    numberCols,
    columns,
    linesPerColumn,
    pitch: colWidth + COLUMN_GUTTER,
    w: inner.w + 2 * metrics.panelPadX,
    h: inner.h + 2 * metrics.panelPadY + metrics.titleHeight,
  };
}

export const textOriginX = metrics.panelPadX;
export const textOriginY = metrics.titleHeight + metrics.panelPadY;

export function columnPitch(g: PanelGeometry): number {
  return g.pitch;
}

export function columnWidth(g: PanelGeometry): number {
  return g.cols * metrics.charWidth;
}

export function textIndent(g: PanelGeometry): number {
  return g.numberCols * metrics.charWidth;
}

export function rowTop(y: number, g: PanelGeometry, row: number, column: number): number {
  return y + textOriginY + (row - column * g.linesPerColumn) * metrics.lineHeight;
}

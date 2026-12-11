// Why areas go bottom up, rects top down, and then a fitting loop: https://github.com/milanofthe/sanity/issues/90
import { carry, columns as colBounds, fitting, metrics, ROOT_ASPECT } from '../../metrics.ts';
import {
  COLUMN_GUTTER, columnsWorth, fillSlot, MAX_COLUMNS, MAX_PANEL_COLS, MIN_PANEL_COLS, numberColsFor,
  panelArea as panelArea_, panelGeometry,
  mediaBox, mediaGeometry, stubArea, stubGeometry, type PanelGeometry,
  SMALL_FILE_LINES,
} from './panel.ts';
import { visualRowsCached, widthPercentile } from './wrap.ts';
import { CELL, cells, layoutTreemap, toWorld, type IntRect, type Plan } from './treemap.ts';

// Why the canvas follows the window: https://github.com/milanofthe/sanity/issues/90
export function rootAspect(viewport?: { w: number; h: number }): number {
  if (!viewport || viewport.w <= 0 || viewport.h <= 0) return ROOT_ASPECT.fallback;
  return Math.min(ROOT_ASPECT.max, Math.max(ROOT_ASPECT.min, viewport.w / viewport.h));
}

// Why one cell between panels and one more between directories: https://github.com/milanofthe/sanity/issues/90
const PANEL_GAP_CELLS = 1;
const DIR_PAD_CELLS = 1;
const DIR_LABEL_CELLS = 1;
const DIR_GAP_CELLS = 1;
const DIR_ASPECT_CAP = 10;

const MEDIA_ASPECT_CAP = 6;
const MEDIA_FIT_SLACK = 0.95;
const MEDIA_MIN_EFFICIENCY = 0.1;
const MEDIA_OVERSHOOT = 1.25;

export interface FileEntry {
  path: string;
  lineCount: number;
  maxCols: number;
  clipCols?: number;
  lineCols?: ArrayLike<number>;
  stub?: boolean;
  media?: MediaSize;
}

export interface MediaSize {
  kind: 'image' | 'document';
  w: number;
  h: number;
  pages: number;
  expanded?: boolean;
  version?: string;
}

export function sameMedia(a: MediaSize | undefined, b: MediaSize | undefined): boolean {
  if (a === b) return true;
  return a !== undefined && b !== undefined && a.kind === b.kind && a.w === b.w && a.h === b.h
    && a.pages === b.pages && a.expanded === b.expanded && a.version === b.version;
}

const PAGE_GAP_SHARE_OF_WIDTH = 0.05;
const SCREEN_ASPECT = 1.6;
const A4_POINTS = { w: 595, h: 842 };

export function pageGrid(pages: number, pageAspect: number): { cols: number; rows: number } {
  const n = Math.max(1, pages);
  let best = { cols: 1, rows: n };
  let err = Infinity;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    if ((rows - 1) * cols >= n) continue;
    const { w, h } = sheetExtent(cols, rows, 1, 1 / pageAspect);
    const e = Math.abs(Math.log(w / h / SCREEN_ASPECT));
    if (e < err) {
      err = e;
      best = { cols, rows };
    }
  }
  return best;
}

function sheetExtent(cols: number, rows: number, pageW: number, pageH: number) {
  const gap = PAGE_GAP_SHARE_OF_WIDTH * pageW;
  return { gap, w: cols * pageW + (cols - 1) * gap, h: rows * pageH + (rows - 1) * gap };
}

export function pageSheet(pages: number, pageW: number, pageH: number) {
  const { cols, rows } = pageGrid(pages, pageW / pageH);
  return { cols, rows, ...sheetExtent(cols, rows, pageW, pageH) };
}

export function showsAllPages(m: MediaSize): boolean {
  return m.kind === 'document' && m.expanded === true && m.pages > 1;
}

export function mediaWant(m: MediaSize): PanelGeometry {
  const content = mediaContent(m);
  return mediaGeometry(content.w, content.h);
}

export function mediaContent(m: MediaSize): { w: number; h: number } {
  const w = m.w > 0 ? m.w : A4_POINTS.w;
  const h = m.h > 0 ? m.h : A4_POINTS.h;
  const pages = m.kind === 'document' ? Math.max(1, m.pages) : 1;
  const page = mediaBox(w / h, w * h * pages);
  return showsAllPages(m) ? pageSheet(pages, page.w, page.h) : page;
}

export interface FileNode {
  kind: 'file';
  name: string;
  path: string;
  lineCount: number;
  geom: PanelGeometry;
  stub: boolean;
  media?: MediaSize;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DirNode {
  kind: 'dir';
  name: string;
  path: string;
  children: Node[];
  depth: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StubBlock {
  kind: 'stubs';
  path: string;
  children: FileNode[];
}

export type Node = FileNode | DirNode | StubBlock;

export interface Layout {
  root: DirNode;
  files: FileNode[];
  dirs: DirNode[];
  bounds: [number, number, number, number];
  totalLines: number;
  continued: boolean;
}

export interface FitFile extends FileNode {
  maxCols: number;
  clipCols: number;
  lineCols: ArrayLike<number>;
  fits: boolean;
  crowded: boolean;
  narrow: boolean;
  offered: boolean;
  fullCols: number;
  usable: boolean;
  holdsAll: boolean;
  area: number;
  baseArea: number;
  minW: number;
  minH: number;
  maxAspect: number;
  slotW: number;
  slotH: number;
}

// Why a directory has a widest shape: https://github.com/milanofthe/sanity/issues/90
export interface FitDir extends DirNode {
  children: FitNode[];
  area: number;
  minW: number;
  minH: number;
  maxAspect: number;
  plan: Plan | null;
  planBefore: Plan | null;
}

// Why placeholders are one block in the treemap: https://github.com/milanofthe/sanity/issues/90
export interface FitBlock extends StubBlock {
  children: FitFile[];
  area: number;
  baseArea: number;
  minW: number;
  minH: number;
  maxAspect: number;
  hidden: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type FitNode = FitFile | FitDir | FitBlock;

export interface FitLayout extends Layout {
  root: FitDir;
  files: FitFile[];
  dirs: FitDir[];
  reference?: Reference;
  stats?: LayoutStats;
}

export function statsOf(l: FitLayout): LayoutStats {
  return (l.stats ??= layoutStats(l));
}

export interface Reference {
  stats: LayoutStats;
  files: number;
  lines: number;
  uses: number;
}

function newDir(name: string, path: string, depth: number): FitDir {
  return {
    kind: 'dir', name, path, children: [], depth, area: 0,
    minW: 1, minH: 1, maxAspect: Infinity, plan: null, planBefore: null, x: 0, y: 0, w: 0, h: 0,
  };
}

function smallestPanelCells(): { minW: number; minH: number } {
  return {
    minW: cells(MIN_PANEL_COLS * metrics.charWidth + 2 * metrics.panelPadX) + PANEL_GAP_CELLS,
    minH: cells(metrics.titleHeight + 2 * metrics.panelPadY + metrics.lineHeight) + PANEL_GAP_CELLS,
  };
}

// Why the widest shape is at the column cap: https://github.com/milanofthe/sanity/issues/90
function panelBounds(lineCols: ArrayLike<number>, geom: PanelGeometry): {
  minW: number; minH: number; maxAspect: number;
} {
  const rows = Math.max(1, visualRowsCached(lineCols, geom.cols));
  const widest = MAX_COLUMNS * geom.pitch - COLUMN_GUTTER + 2 * metrics.panelPadX;
  const shortest =
    Math.ceil(rows / MAX_COLUMNS) * metrics.lineHeight
    + metrics.titleHeight + 2 * metrics.panelPadY;
  return { ...smallestPanelCells(), maxAspect: widest / Math.max(1, shortest) };
}

function buildTree(entries: FileEntry[]): FitDir {
  const root = newDir('', '', 0);
  const dirIndex = new Map<string, FitDir>([['', root]]);

  for (const e of entries) {
    const parts = e.path.split('/');
    const fileName = parts.pop()!;
    let parent = root;
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      let d = dirIndex.get(prefix);
      if (!d) {
        d = newDir(part, prefix, parent.depth + 1);
        dirIndex.set(prefix, d);
        parent.children.push(d);
      }
      parent = d;
    }
    const lineCols = e.lineCols ?? new Uint16Array(e.lineCount).fill(e.maxCols);
    const shape = e.media && !e.stub ? mediaContent(e.media) : null;
    const geom = shape
      ? mediaGeometry(shape.w, shape.h)
      : e.stub
        ? stubGeometry()
        : panelGeometry(lineCols, e.maxCols);
    const bounds = shape
      ? {
        ...smallestPanelCells(),
        maxAspect: Math.min(
          MEDIA_ASPECT_CAP,
          Math.max(1.3, (shape.w / shape.h) * 1.2),
        ),
      }
      : e.stub
        ? {
          minW: cells(geom.w) + PANEL_GAP_CELLS,
          minH: cells(geom.h) + PANEL_GAP_CELLS,
          maxAspect: geom.w / Math.max(1, geom.h),
        }
        : panelBounds(lineCols, geom);
    const area = shape
      ? cells(geom.w) * cells(geom.h)
      : e.stub
        ? stubArea()
        : panelArea_(lineCols, e.maxCols);
    parent.children.push({
      kind: 'file',
      name: fileName,
      path: e.path,
      lineCount: e.lineCount,
      maxCols: e.maxCols,
      clipCols: Math.max(e.clipCols ?? e.maxCols, e.maxCols),
      lineCols,
      geom,
      minW: bounds.minW,
      minH: bounds.minH,
      maxAspect: bounds.maxAspect,
      stub: Boolean(e.stub),
      media: e.media,
      fits: true,
      crowded: false,
      narrow: false,
      offered: false,
      fullCols: e.stub || e.media || colBounds.fullWidthShare <= 0
        ? 0
        : Math.min(MAX_PANEL_COLS, widthPercentile(lineCols, colBounds.fullWidthShare)),
      usable: true,
      holdsAll: true,
      area,
      baseArea: area,
      slotW: 0,
      slotH: 0,
      x: 0,
      y: 0,
      w: 0,
      h: 0,
    });
  }
  return root;
}

function collapseChains(dir: FitDir): void {
  while (dir.children.length === 1 && dir.children[0].kind === 'dir') {
    const only = dir.children[0] as FitDir;
    dir.name = dir.name ? `${dir.name}/${only.name}` : only.name;
    dir.path = only.path;
    dir.children = only.children;
  }
  for (const c of dir.children) if (c.kind === 'dir') collapseChains(c);
}

// Why a directory's weight includes its frame, and its bounds: https://github.com/milanofthe/sanity/issues/90
function computeAreas(dir: FitDir): number {
  let inner = 0;
  let minW = 1;
  let minH = 1;
  let sideBySide = 0;
  for (const c of dir.children) {
    inner += c.kind === 'dir' ? computeAreas(c) : c.area;
    if (c.minW > minW) minW = c.minW;
    if (c.minH > minH) minH = c.minH;
    sideBySide += Math.min(DIR_ASPECT_CAP, c.maxAspect);
  }
  const side = Math.sqrt(Math.max(1, inner));
  const pad = 2 * metrics.dirPad;
  dir.area = (side + pad) * (side + pad + metrics.dirLabelHeight);
  dir.minW = minW + 2 * DIR_PAD_CELLS + DIR_GAP_CELLS;
  dir.minH = minH + 2 * DIR_PAD_CELLS + DIR_LABEL_CELLS + DIR_GAP_CELLS;
  dir.maxAspect = Math.min(DIR_ASPECT_CAP, Math.max(1, sideBySide));
  return dir.area;
}

function sortChildren(dir: FitDir): void {
  const files = dir.children.filter((c): c is FitFile => c.kind === 'file');
  const subs = dir.children.filter((c): c is FitDir => c.kind === 'dir');
  const byName = (a: FitFile | FitDir, b: FitFile | FitDir) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  files.sort(byName);
  subs.sort(byName);
  const drawn = files.filter((f) => !f.stub);
  const stubs = files.filter((f) => f.stub);
  dir.children = stubs.length > 0
    ? [...drawn, stubBlock(dir.path, stubs), ...subs]
    : [...drawn, ...subs];
  for (const sub of subs) sortChildren(sub);
}

function chipCells(): { w: number; h: number } {
  const g = stubGeometry();
  return { w: cells(g.w) + PANEL_GAP_CELLS, h: cells(g.h) + PANEL_GAP_CELLS };
}

const UNLIKE_ANY_FILE_PATH = '//stubs';

function stubBlock(dir: string, stubs: FitFile[]): FitBlock {
  const chip = chipCells();
  const n = stubs.length;
  const area = n * chip.w * chip.h * CELL * CELL;
  return {
    kind: 'stubs',
    path: `${dir}${UNLIKE_ANY_FILE_PATH}`,
    children: stubs,
    area,
    baseArea: area,
    minW: chip.w,
    minH: chip.h,
    maxAspect: Math.max(1, (n * chip.w) / chip.h),
    hidden: 0,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
  };
}

// Why the chips take the full width and only whole chips are placed: https://github.com/milanofthe/sanity/issues/90
function placeStubs(block: FitBlock, slot: IntRect): void {
  const r = toWorld(slot);
  block.x = r.x;
  block.y = r.y;
  block.w = r.w;
  block.h = r.h;

  const chip = chipCells();
  const n = block.children.length;
  const fitCols = Math.floor(slot.w / chip.w);
  const fitRows = Math.floor(slot.h / chip.h);
  const geom = stubGeometry();
  block.hidden = 0;

  if (fitCols < 1 || fitRows < 1) {
    for (const f of block.children) {
      f.geom = geom;
      f.slotW = 0;
      f.slotH = 0;
      f.x = r.x;
      f.y = r.y;
      f.w = 0;
      f.h = 0;
      f.fits = true;
      f.holdsAll = true;
      f.usable = false;
      block.hidden++;
    }
    return;
  }

  const cols = Math.max(1, Math.min(fitCols, Math.ceil(n / fitRows)));
  const colW = Math.floor(slot.w / cols);

  for (let i = 0; i < n; i++) {
    const f = block.children[i];
    const cx = i % cols;
    const cy = Math.floor(i / cols);
    const at: IntRect = {
      x: slot.x + cx * colW,
      y: slot.y + cy * chip.h,
      w: cx === cols - 1 ? slot.w - cx * colW : colW,
      h: chip.h,
    };
    const world = toWorld(at);
    f.geom = geom;
    f.slotW = world.w;
    f.slotH = world.h;
    f.x = world.x;
    f.y = world.y;
    f.w = Math.max(0, world.w - PANEL_GAP_CELLS * CELL);
    f.h = Math.max(0, world.h - PANEL_GAP_CELLS * CELL);
    f.fits = true;
    f.usable = true;
    f.holdsAll = true;
    if (cy >= fitRows) {
      f.w = 0;
      f.h = 0;
      f.usable = false;
      block.hidden++;
    }
  }
}

function placeFile(f: FitFile, slot: IntRect): void {
  const own: IntRect = {
    x: slot.x,
    y: slot.y,
    w: Math.max(1, slot.w - PANEL_GAP_CELLS),
    h: Math.max(1, slot.h - PANEL_GAP_CELLS),
  };
  // Why a slot wider than the panel can be is trimmed: https://github.com/milanofthe/sanity/issues/90
  if (own.w > own.h * f.maxAspect) {
    own.w = Math.max(1, Math.min(own.w, Math.floor(own.h * f.maxAspect)));
  }
  const r = toWorld(own);
  const w = r.w;
  const h = r.h;
  f.slotW = w;
  f.slotH = h;
  f.x = r.x;
  f.y = r.y;

  if (f.stub) {
    f.geom = stubGeometry();
    f.w = Math.min(w, f.geom.w);
    f.h = Math.min(h, f.geom.h);
    f.fits = true;
    f.usable = true;
    f.holdsAll = true;
    return;
  }

  if (f.media) {
    // Why a picture keeps its proportion, and when it may grow: https://github.com/milanofthe/sanity/issues/90
    const want = mediaWant(f.media);
    const a = want.w / Math.max(1, want.h);
    const slotAspect = h > 0 ? w / h : a;
    const shaped = Math.abs(Math.log2(slotAspect / a)) < 0.15;
    const cap = shaped ? Infinity : MEDIA_OVERSHOOT;
    const boxW = Math.min(w, h * a, want.w * cap);
    const boxH = Math.min(h, w / a, want.h * cap);
    f.geom = { ...want, w: boxW, h: boxH };
    f.w = boxW;
    f.h = boxH;
    f.fits = boxW * boxH >= want.w * want.h * MEDIA_FIT_SLACK;
    f.usable = boxW > 0 && boxH > 0;
    f.holdsAll = true;
    return;
  }

  const fit = fillSlot(f.lineCols, f.clipCols, w, h, f.fullCols);
  f.geom = fit;
  f.w = w;
  f.h = h;
  f.fits = fit.ok;
  f.crowded = fit.crowded;
  f.narrow = fit.narrow;
  f.usable = fit.usable;
  f.holdsAll = fit.holdsAll;
}


// Why a directory of pictures is laid out in rows: https://github.com/milanofthe/sanity/issues/90
function layoutPictureRows(
  items: FitFile[],
  rect: IntRect,
  assign: (item: FitFile, r: IntRect) => void,
): void {
  const aspects = items.map((f) => {
    const want = mediaWant(f.media!);
    return Math.max(0.1, Math.min(10, want.w / Math.max(1, want.h)));
  });

  const rowsAt = (target: number) => {
    const rows: { from: number; to: number; aspect: number }[] = [];
    let from = 0;
    let aspect = 0;
    for (let i = 0; i < items.length; i++) {
      const next = aspect + aspects[i];
      if (aspect > 0 && next * target > rect.w) {
        rows.push({ from, to: i, aspect });
        from = i;
        aspect = aspects[i];
      } else {
        aspect = next;
      }
    }
    if (from < items.length) rows.push({ from, to: items.length, aspect });
    const heights = rows.map((r, i) =>
      i === rows.length - 1 && rows.length > 1
        ? Math.min(target, rect.w / Math.max(0.01, r.aspect))
        : rect.w / Math.max(0.01, r.aspect),
    );
    return { rows, heights, total: heights.reduce((s, h) => s + h, 0) };
  };

  let lo = 1;
  let hi = Math.max(2, rect.h);
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (rowsAt(mid).total > rect.h) hi = mid;
    else lo = mid;
  }
  const { rows, heights } = rowsAt(lo);

  let y = rect.y;
  rows.forEach((row, ri) => {
    const last = ri === rows.length - 1;
    const h = Math.max(1, last ? rect.y + rect.h - y : Math.round(heights[ri]));
    let x = rect.x;
    for (let i = row.from; i < row.to; i++) {
      const lastInRow = i === row.to - 1;
      const w = Math.max(
        1,
        lastInRow ? rect.x + rect.w - x : Math.round((aspects[i] / row.aspect) * rect.w),
      );
      assign(items[i], { x, y, w: Math.max(1, Math.min(w, rect.x + rect.w - x)), h });
      x += w;
      if (x >= rect.x + rect.w) break;
    }
    y += h;
    if (y >= rect.y + rect.h) return;
  });
}

function placeDir(dir: FitDir, slot: IntRect): void {
  const rootHasNoSibling = dir.depth === 0;
  const gap = rootHasNoSibling ? 0 : DIR_GAP_CELLS;
  const own: IntRect = {
    x: slot.x,
    y: slot.y,
    w: Math.max(1, slot.w - gap),
    h: Math.max(1, slot.h - gap),
  };
  const r = toWorld(own);
  dir.x = r.x;
  dir.y = r.y;
  dir.w = r.w;
  dir.h = r.h;

  const frameFits =
    own.w > 2 * DIR_PAD_CELLS + 2 && own.h > 2 * DIR_PAD_CELLS + DIR_LABEL_CELLS + 2;
  const pad = frameFits ? DIR_PAD_CELLS : 0;
  const label = frameFits ? DIR_LABEL_CELLS : 0;
  const inner: IntRect = {
    x: own.x + pad,
    y: own.y + pad + label,
    w: Math.max(1, own.w - 2 * pad),
    h: Math.max(1, own.h - 2 * pad - label),
  };

  const pictures = dir.children.every((c) => c.kind === 'file' && c.media);
  if (pictures && dir.children.length > 1) {
    layoutPictureRows(dir.children as FitFile[], inner, placeFile);
    return;
  }

  dir.plan = layoutTreemap(
    dir.children,
    inner,
    (child, childSlot) => {
      if (child.kind === 'file') placeFile(child, childSlot);
      else if (child.kind === 'stubs') placeStubs(child, childSlot);
      else placeDir(child, childSlot);
    },
    (child) => child.path,
    dir.planBefore ?? undefined,
  );
}

function collect(
  dir: FitDir, files: FitFile[], dirs: FitDir[], blocks: FitBlock[],
): void {
  dirs.push(dir);
  for (const c of dir.children) {
    if (c.kind === 'file') files.push(c);
    else if (c.kind === 'stubs') {
      blocks.push(c);
      files.push(...c.children);
    } else collect(c, files, dirs, blocks);
  }
}

const ASPECT_TRUST = 3;

// Why the layout is corrected in passes, and what a file asks for: https://github.com/milanofthe/sanity/issues/90
function fitPasses(
  root: FitDir, files: FitFile[], blocks: FitBlock[], aspect: number,
): number {
  let remaining = 0;
  for (let pass = 0; pass < fitting.passes; pass++) {
    const area = computeAreas(root);
    const w = Math.sqrt(area * aspect);
    placeDir(root, { x: 0, y: 0, w: cells(w), h: cells(area / w) });

    remaining = 0;
    for (const b of blocks) {
      if (b.hidden === 0) continue;
      remaining++;
      const chip = chipCells();
      const raw = b.w / Math.max(1, b.h);
      const a = Math.min(ASPECT_TRUST, Math.max(1 / ASPECT_TRUST, raw));
      const minW = chip.w * CELL;
      const minH = chip.h * CELL;
      const grid = b.children.length * minW * minH;
      const need = Math.max(grid, (minW * minW) / a, minH * minH * a);
      b.area = Math.max(b.area, need) * fitting.nudge;
    }
    for (const f of files) {
      if (f.stub || (f.fits && !f.crowded && !f.narrow)) continue;
      const soft = f.fits;
      if (!soft) remaining++;
      if (f.media) {
        const want = mediaWant(f.media);
        const a = want.w / Math.max(1, want.h);
        const slotOrOwnAspect = f.slotH > 0 ? f.slotW / f.slotH : a;
        const efficiency = Math.max(MEDIA_MIN_EFFICIENCY, Math.min(a / slotOrOwnAspect, slotOrOwnAspect / a));
        f.area = Math.max(f.area, (want.w * want.h) / efficiency) * fitting.nudge;
        continue;
      }
      const natural = panelGeometry(f.lineCols, f.maxCols);
      const raw = f.slotW / Math.max(1, f.slotH);
      const aspect = Math.min(ASPECT_TRUST, Math.max(1 / ASPECT_TRUST, raw));
      let need = Infinity;
      const floorCols = soft && f.narrow ? Math.max(MIN_PANEL_COLS, f.fullCols) : MIN_PANEL_COLS;
      for (let c = natural.cols; ; c = Math.max(floorCols, Math.floor(c / 16) * 8)) {
        const rows = visualRowsCached(f.lineCols, c);
        const margin = numberColsFor(f.lineCount, c + 8);
        const pitch = (c + margin) * metrics.charWidth + COLUMN_GUTTER;
        const kMax = soft ? columnsWorth(rows) : MAX_COLUMNS;
        for (let k = 1; k <= kMax; k++) {
          const w = k * pitch - COLUMN_GUTTER + 2 * metrics.panelPadX;
          const h =
            Math.ceil(rows / k) * metrics.lineHeight
            + metrics.titleHeight + 2 * metrics.panelPadY;
          const area = Math.max(w, h * aspect) * Math.max(h, w / aspect);
          if (area < need) need = area;
        }
        if (c <= floorCols) break;
      }
      if (soft) {
        if (need > f.area * 1.01) {
          f.area = need;
          f.offered = true;
          remaining++;
        }
        continue;
      }
      f.area = Math.max(f.area, need) * fitting.nudge;
    }
    if (remaining === 0) {
      passesUsed = pass + 1;
      break;
    }
    passesUsed = pass + 1;
  }
  return remaining;
}

export let passesUsed = 0;

// Why a relayout starts from the layout before, and when it is kept: https://github.com/milanofthe/sanity/issues/90
export function computeLayout(
  entries: FileEntry[],
  viewport?: { w: number; h: number },
  before?: FitLayout,
  filling = false,
): FitLayout {
  if (before && filling) {
    const carried = layoutFrom(entries, viewport, before, true);
    if (drawable(statsOf(carried))) return carried;
  }
  if (!before) return withReference(layoutFrom(entries, viewport, null));
  const carried = layoutFrom(entries, viewport, before);
  const carriedStats = statsOf(carried);
  const ref = before.reference;
  if (ref && stillReference(ref, carried) && asGood(carriedStats, ref.stats)) {
    carried.reference = { ...ref, uses: ref.uses + 1 };
    return carried;
  }
  const fresh = withReference(layoutFrom(entries, viewport, null));
  if (!asGood(carriedStats, fresh.reference!.stats)) return fresh;
  carried.reference = fresh.reference;
  return carried;
}

function stillReference(ref: Reference, l: FitLayout): boolean {
  return ref.uses < carry.referenceUses
    && Math.abs(l.files.length - ref.files) <= Math.max(2, ref.files * carry.referenceDrift)
    && Math.abs(l.totalLines - ref.lines) <= ref.lines * carry.referenceDrift;
}

function withReference(l: FitLayout): FitLayout {
  l.reference = { stats: statsOf(l), files: l.files.length, lines: l.totalLines, uses: 0 };
  return l;
}

function drawable(s: LayoutStats): boolean {
  return s.unusable === 0 && s.overflowing === 0 && s.hiddenStubs === 0
    && s.overlaps === 0 && s.escapes === 0 && s.offGrid === 0;
}

function asGood(carried: LayoutStats, fresh: LayoutStats): boolean {
  return carried.unusable <= fresh.unusable
    && carried.overflowing <= fresh.overflowing
    && carried.hiddenStubs <= fresh.hiddenStubs
    && carried.overlaps <= fresh.overlaps
    && carried.escapes <= fresh.escapes
    && carried.offGrid <= fresh.offGrid
    && carried.fill >= fresh.fill - carry.fillSlack
    && carried.bloatP95 <= fresh.bloatP95 * carry.bloatSlack
    && carried.stretchP95 <= fresh.stretchP95 * carry.stretchSlack;
}

function layoutFrom(
  entries: FileEntry[],
  viewport: { w: number; h: number } | undefined,
  before: FitLayout | null,
  filling = false,
): FitLayout {
  const root = buildTree(entries);
  collapseChains(root);
  sortChildren(root);

  const allFiles: FitFile[] = [];
  const allDirs: FitDir[] = [];
  const allBlocks: FitBlock[] = [];
  collect(root, allFiles, allDirs, allBlocks);
  if (before) carryOver(before, allFiles, allDirs, allBlocks, filling);
  fitPasses(root, allFiles, allBlocks, rootAspect(viewport));

  const files: FitFile[] = [];
  const dirs: FitDir[] = [];
  const blocks: FitBlock[] = [];
  collect(root, files, dirs, blocks);
  const outermostFirst = (a: FitDir, b: FitDir) => a.depth - b.depth;
  dirs.sort(outermostFirst);

  let totalLines = 0;
  for (const f of files) if (!f.stub) totalLines += f.lineCount;

  return {
    root,
    files,
    dirs,
    bounds: [root.x, root.y, root.x + root.w, root.y + root.h],
    totalLines,
    continued: before !== null,
  };
}

function carryOver(
  before: FitLayout, files: FitFile[], dirs: FitDir[], blocks: FitBlock[], filling = false,
): void {
  const plans = new Map(before.dirs.map((d) => [d.path, d.plan]));
  for (const d of dirs) {
    const plan = plans.get(d.path) ?? null;
    d.planBefore = plan && filling ? { ...plan, carriedFromEstimates: true } : plan;
  }
  const was = new Map<string, { area: number; baseArea: number; offered?: boolean }>();
  const beforeBlocks: FitBlock[] = [];
  collect(before.root, [], [], beforeBlocks);
  for (const f of before.files) was.set(f.path, f);
  for (const b of beforeBlocks) was.set(b.path, b);
  for (const n of [...files, ...blocks]) {
    const w = was.get(n.path);
    if (!w || w.baseArea <= 0) continue;
    n.area = Math.max(n.baseArea, n.baseArea * (w.area / w.baseArea));
    if (n.kind === 'file' && w.offered) n.offered = true;
  }
}

// Why escapes, bloat, shortShare and breaks are measured: https://github.com/milanofthe/sanity/issues/90
export interface LayoutStats {
  fill: number;
  aspect: number;
  misfits: number;
  unusable: number;
  overflowing: number;
  hiddenStubs: number;
  escapes: number;
  overlaps: number;
  offGrid: number;
  dirCount: number;
  meanAspect: number;
  stretchP95: number;
  meanCols: number;
  bloatP95: number;
  bloatMax: number;
  shortShare: number;
  inflation: number;
  breaks: number;
  worstOverlap: { path: string; children: number; cellsW: number; cellsH: number };
}

export function layoutStats(l: FitLayout): LayoutStats {
  let panelArea = 0;
  let aspectSum = 0;
  let colsSum = 0;
  let misfits = 0;
  let unusable = 0;
  let overflowing = 0;
  let hiddenStubs = 0;
  const bloat: number[] = [];
  let panelSum = 0;
  let naturalSum = 0;
  let shortArea = 0;
  let textArea = 0;
  let shortLines = 0;
  let textLines = 0;
  let jumps = 0;
  const stretches: number[] = [];
  for (const f of l.files) {
    panelArea += f.w * f.h;
    aspectSum += f.w / Math.max(1, f.h);
    if (!f.stub) stretches.push(Math.max(f.w, f.h) / Math.max(1, Math.min(f.w, f.h)));
    colsSum += f.geom.cols;
    if (!f.fits) misfits++;
    if (!f.usable && !f.stub) unusable++;
    if (!f.holdsAll) overflowing++;
    if (f.stub && !f.usable) hiddenStubs++;
    if (!f.stub) {
      const b = (f.w * f.h) / Math.max(1, panelArea_(f.lineCols, f.maxCols));
      if (f.lineCount > SMALL_FILE_LINES && !f.offered) bloat.push(b);
      if (!f.media) {
        panelSum += f.w * f.h;
        naturalSum += panelArea_(f.lineCols, f.maxCols);
      }
    }
    if (!f.stub && !f.media) {
      const a = f.w * f.h;
      textArea += a;
      textLines += f.lineCount;
      if (f.lineCount <= SMALL_FILE_LINES) {
        shortArea += a;
        shortLines += f.lineCount;
      }
      jumps += f.geom.columns - 1
        + visualRowsCached(f.lineCols, f.geom.cols) - f.lineCount;
    }
  }
  bloat.sort((a, b) => a - b);

  let overlaps = 0;
  let offGrid = 0;
  let escapes = 0;
  const outside = (a: { x: number; y: number; w: number; h: number }, d: FitDir) =>
    a.w > 0 && a.h > 0
    && (a.x < d.x - 0.5 || a.y < d.y - 0.5
      || a.x + a.w > d.x + d.w + 0.5 || a.y + a.h > d.y + d.h + 0.5);
  for (const d of l.dirs) {
    for (const c of d.children) {
      if (c.kind === 'stubs') {
        for (const chip of c.children) if (outside(chip, d)) escapes++;
      } else if (outside(c, d)) escapes++;
    }
  }
  let worst = { path: '', children: 0, cellsW: 0, cellsH: 0 };
  const onGrid = (v: number) => Math.abs(v / CELL - Math.round(v / CELL)) < 1e-6;
  for (const d of l.dirs) {
    const kids = d.children;
    for (let i = 0; i < kids.length; i++) {
      const a = kids[i];
      if (!onGrid(a.x) || !onGrid(a.y)) offGrid++;
      for (let j = i + 1; j < kids.length; j++) {
        const b = kids[j];
        if (a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 &&
            a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5) {
          overlaps++;
          if (kids.length > worst.children) {
            worst = {
              path: d.path || '/',
              children: kids.length,
              cellsW: Math.round(d.w / CELL),
              cellsH: Math.round(d.h / CELL),
            };
          }
        }
      }
    }
  }

  return {
    bloatP95: bloat.length ? bloat[Math.floor(0.95 * (bloat.length - 1))] : 1,
    shortShare: shortLines > 0 && textArea > 0
      ? (shortArea / textArea) / (shortLines / textLines)
      : 1,
    breaks: (100 * jumps) / Math.max(1, textLines),
    inflation: panelSum / Math.max(1, naturalSum),
    bloatMax: bloat.length ? bloat[bloat.length - 1] : 1,
    fill: panelArea / Math.max(1, l.root.w * l.root.h),
    aspect: l.root.w / Math.max(1, l.root.h),
    misfits,
    unusable,
    overflowing,
    hiddenStubs,
    escapes,
    overlaps,
    offGrid,
    dirCount: l.dirs.length,
    meanAspect: aspectSum / Math.max(1, l.files.length),
    stretchP95: stretches.length
      ? stretches.sort((x, y) => x - y)[Math.floor((stretches.length - 1) * 0.95)]
      : 1,
    meanCols: colsSum / Math.max(1, l.files.length),
    worstOverlap: worst,
  };
}

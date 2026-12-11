import type { DirNode, FileEntry, FileNode, FitFile, FitLayout, Layout, LayoutStats, MediaSize } from './tree.ts';

export interface EntryBatch {
  slots: Uint32Array;
  paths: string[];
  nums: Float64Array;
  cols: Uint16Array;
  media: [number, MediaSize][];
}

const ENTRY_STRIDE = 6;
const FILE_STRIDE = 11;
const DIR_STRIDE = 4;

const KID_FILE = 0;
const KID_DIR = 1;
const KID_BLOCK = 2;

export interface Structure {
  version: number;
  root: number;
  fileSlots: Uint32Array;
  dirPaths: string[];
  dirNames: string[];
  dirDepth: Uint32Array;
  kidStart: Uint32Array;
  kidKind: Uint8Array;
  kidRef: Uint32Array;
  blockPaths: string[];
  blockFirst: Uint32Array;
  blockCount: Uint32Array;
}

export interface PackedLayout {
  id: number;
  structure: Structure | null;
  files: Float64Array;
  dirs: Float64Array;
  bounds: [number, number, number, number];
  totalLines: number;
  continued: boolean;
  stats: LayoutStats;
  passes: number;
  ms: number;
}

export function encodeEntries(set: [number, FileEntry][]): { batch: EntryBatch; transfer: Transferable[] } {
  let total = 0;
  for (const [, e] of set) total += e.lineCols?.length ?? 0;
  const slots = new Uint32Array(set.length);
  const nums = new Float64Array(set.length * ENTRY_STRIDE);
  const cols = new Uint16Array(total);
  const paths: string[] = new Array(set.length);
  const media: [number, MediaSize][] = [];
  let at = 0;
  set.forEach(([slot, e], i) => {
    slots[i] = slot;
    paths[i] = e.path;
    const o = i * ENTRY_STRIDE;
    nums[o] = e.lineCount;
    nums[o + 1] = e.maxCols;
    nums[o + 2] = e.clipCols ?? NaN;
    nums[o + 3] = e.stub ? 1 : 0;
    nums[o + 4] = at;
    nums[o + 5] = e.lineCols ? e.lineCols.length : -1;
    if (e.lineCols) {
      cols.set(e.lineCols, at);
      at += e.lineCols.length;
    }
    if (e.media) media.push([i, e.media]);
  });
  return { batch: { slots, paths, nums, cols, media }, transfer: [slots.buffer, nums.buffer, cols.buffer] };
}

export function decodeEntries(b: EntryBatch): [number, FileEntry][] {
  const media = new Map(b.media);
  return b.paths.map((path, i) => {
    const o = i * ENTRY_STRIDE;
    const from = b.nums[o + 4];
    const len = b.nums[o + 5];
    const clip = b.nums[o + 2];
    const e: FileEntry = {
      path,
      lineCount: b.nums[o],
      maxCols: b.nums[o + 1],
      ...(Number.isNaN(clip) ? {} : { clipCols: clip }),
      ...(len < 0 ? {} : { lineCols: b.cols.slice(from, from + len) }),
      ...(b.nums[o + 3] ? { stub: true } : {}),
      ...(media.has(i) ? { media: media.get(i) } : {}),
    };
    return [b.slots[i], e];
  });
}

function packStructure(l: FitLayout, slotOf: (path: string) => number, version: number): Structure {
  const fileIndex = new Map<FitFile, number>();
  l.files.forEach((f, i) => fileIndex.set(f, i));
  const dirIndex = new Map<DirNode, number>();
  l.dirs.forEach((d, i) => dirIndex.set(d, i));
  const kidStart = new Uint32Array(l.dirs.length + 1);
  let kids = 0;
  l.dirs.forEach((d, i) => {
    kidStart[i] = kids;
    kids += d.children.length;
  });
  kidStart[l.dirs.length] = kids;
  const kidKind = new Uint8Array(kids);
  const kidRef = new Uint32Array(kids);
  const blockPaths: string[] = [];
  const blockFirst: number[] = [];
  const blockCount: number[] = [];
  let k = 0;
  for (const d of l.dirs) {
    for (const c of d.children) {
      if (c.kind === 'file') {
        kidKind[k] = KID_FILE;
        kidRef[k] = fileIndex.get(c)!;
      } else if (c.kind === 'dir') {
        kidKind[k] = KID_DIR;
        kidRef[k] = dirIndex.get(c)!;
      } else {
        kidKind[k] = KID_BLOCK;
        kidRef[k] = blockPaths.length;
        blockPaths.push(c.path);
        blockFirst.push(fileIndex.get(c.children[0])!);
        blockCount.push(c.children.length);
      }
      k++;
    }
  }
  return {
    version,
    root: dirIndex.get(l.root)!,
    fileSlots: Uint32Array.from(l.files, (f) => slotOf(f.path)),
    dirPaths: l.dirs.map((d) => d.path),
    dirNames: l.dirs.map((d) => d.name),
    dirDepth: Uint32Array.from(l.dirs, (d) => d.depth),
    kidStart,
    kidKind,
    kidRef,
    blockPaths,
    blockFirst: Uint32Array.from(blockFirst),
    blockCount: Uint32Array.from(blockCount),
  };
}

export function packLayout(
  l: FitLayout,
  extra: { id: number; stats: LayoutStats; passes: number; ms: number },
  structure: { slotOf: (path: string) => number; version: number } | null,
): { packed: PackedLayout; transfer: Transferable[] } {
  const files = new Float64Array(l.files.length * FILE_STRIDE);
  l.files.forEach((f, i) => {
    const o = i * FILE_STRIDE;
    const g = f.geom;
    files[o] = f.x;
    files[o + 1] = f.y;
    files[o + 2] = f.w;
    files[o + 3] = f.h;
    files[o + 4] = g.cols;
    files[o + 5] = g.numberCols;
    files[o + 6] = g.columns;
    files[o + 7] = g.linesPerColumn;
    files[o + 8] = g.pitch;
    files[o + 9] = g.w;
    files[o + 10] = g.h;
  });
  const dirs = new Float64Array(l.dirs.length * DIR_STRIDE);
  l.dirs.forEach((d, i) => dirs.set([d.x, d.y, d.w, d.h], i * DIR_STRIDE));
  const s = structure && packStructure(l, structure.slotOf, structure.version);
  const transfer: Transferable[] = [files.buffer, dirs.buffer];
  if (s) {
    transfer.push(
      s.fileSlots.buffer, s.dirDepth.buffer, s.kidStart.buffer, s.kidKind.buffer,
      s.kidRef.buffer, s.blockFirst.buffer, s.blockCount.buffer,
    );
  }
  return {
    packed: {
      ...extra, structure: s, files, dirs,
      bounds: l.bounds, totalLines: l.totalLines, continued: l.continued,
    },
    transfer,
  };
}

export function unpackLayout(p: PackedLayout, s: Structure, entry: (slot: number) => FileEntry): Layout {
  const f = p.files;
  const files: FileNode[] = Array.from(s.fileSlots, (slot, i) => {
    const e = entry(slot);
    const o = i * FILE_STRIDE;
    return {
      kind: 'file',
      name: e.path.slice(e.path.lastIndexOf('/') + 1),
      path: e.path,
      lineCount: e.lineCount,
      geom: {
        cols: f[o + 4], numberCols: f[o + 5], columns: f[o + 6], linesPerColumn: f[o + 7],
        pitch: f[o + 8], w: f[o + 9], h: f[o + 10],
      },
      stub: Boolean(e.stub),
      media: e.media,
      x: f[o],
      y: f[o + 1],
      w: f[o + 2],
      h: f[o + 3],
    };
  });
  const dirs: DirNode[] = s.dirPaths.map((path, i) => {
    const o = i * DIR_STRIDE;
    return {
      kind: 'dir', name: s.dirNames[i], path, children: [], depth: s.dirDepth[i],
      x: p.dirs[o], y: p.dirs[o + 1], w: p.dirs[o + 2], h: p.dirs[o + 3],
    };
  });
  dirs.forEach((d, i) => {
    for (let k = s.kidStart[i]; k < s.kidStart[i + 1]; k++) {
      const ref = s.kidRef[k];
      if (s.kidKind[k] === KID_FILE) d.children.push(files[ref]);
      else if (s.kidKind[k] === KID_DIR) d.children.push(dirs[ref]);
      else {
        const first = s.blockFirst[ref];
        d.children.push({
          kind: 'stubs', path: s.blockPaths[ref], children: files.slice(first, first + s.blockCount[ref]),
        });
      }
    }
  });
  return {
    root: dirs[s.root], files, dirs, bounds: p.bounds, totalLines: p.totalLines, continued: p.continued,
  };
}

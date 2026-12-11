import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { LayoutClient, type Placed } from './client.ts';
import { computeLayout, type FileEntry, type FitLayout, type Layout, type Node } from './tree.ts';
import { synthRepo } from '../data/synth.ts';
import { decodeFile } from '../data/wire.ts';
import { unpack } from '../../sources/payload.ts';

const view = { w: 1600, h: 1000 };

function shape(l: Layout) {
  const node = (n: Node): unknown =>
    n.kind === 'stubs'
      ? { kind: n.kind, path: n.path, children: n.children.map((c) => c.path) }
      : n.kind === 'dir'
        ? { kind: n.kind, path: n.path, name: n.name, depth: n.depth, rect: [n.x, n.y, n.w, n.h], children: n.children.map((c) => `${c.kind}:${c.path}`) }
        : {
          kind: n.kind, path: n.path, name: n.name, lineCount: n.lineCount, stub: n.stub, media: n.media,
          rect: [n.x, n.y, n.w, n.h],
          geom: [n.geom.cols, n.geom.numberCols, n.geom.columns, n.geom.linesPerColumn, n.geom.pitch, n.geom.w, n.geom.h],
        };
  return {
    root: l.root.path,
    files: l.files.map(node),
    dirs: l.dirs.map(node),
    blocks: l.dirs.flatMap((d) => d.children.filter((c) => c.kind === 'stubs').map(node)),
    bounds: l.bounds,
    totalLines: l.totalLines,
    continued: l.continued,
  };
}

function replay(steps: { entries: FileEntry[]; carry: boolean; filling?: boolean }[]) {
  const placed: Placed[] = [];
  const client = new LayoutClient((_, p) => placed.push(p));
  let sync: FitLayout | undefined;
  for (const [i, s] of steps.entries()) {
    client.request(s.entries, view, s.carry, s.filling ?? false);
    sync = computeLayout(s.entries, view, s.carry ? sync : undefined, s.filling ?? false);
    const got = placed.pop();
    assert.ok(got, `step ${i} placed nothing`);
    assert.deepEqual(shape(got.layout), shape(sync), `step ${i}`);
    assert.equal(got.stats.fill, sync.stats!.fill, `step ${i} fill`);
  }
}

function edits(base: FileEntry[]) {
  const grow = (e: FileEntry): FileEntry => {
    const cols = new Uint16Array(e.lineCount + 200).fill(40);
    if (e.lineCols) cols.set(e.lineCols);
    return { ...e, lineCount: e.lineCount + 200, lineCols: cols };
  };
  const text = base.filter((e) => !e.media && !e.stub);
  const target = text[text.length >> 1].path;
  const grown = base.map((e) => (e.path === target ? grow(e) : e));
  const fewer = grown.filter((_, i) => i % 7 !== 3).concat({ ...text[0], path: `${text[0].path}.new` });
  const stubbed = fewer.map((e, i) => (i % 5 === 0 && !e.media ? { ...e, stub: true } : e));
  return [
    { entries: base, carry: false },
    { entries: grown, carry: true },
    { entries: fewer, carry: true },
    { entries: stubbed, carry: true, filling: true },
    { entries: stubbed, carry: false },
  ];
}

function synthetic(files: number, seed: number, media: boolean): FileEntry[] {
  const repo = synthRepo({ fileCount: files, seed });
  return repo.entries.map((e, i) => {
    if (media && i % 9 === 0) {
      return { ...e, lineCount: 0, maxCols: 0, clipCols: 0, media: { kind: 'image' as const, w: 1600, h: 900, pages: 0 } };
    }
    return { ...e, lineCols: decodeFile(repo.payloads.get(e.path)!).lineCols };
  });
}

test('the layout placed through the host is the layout computed in place', () => {
  for (const [files, seed, media] of [[40, 1, false], [400, 7, true], [2500, 3, false]] as const) {
    replay(edits(synthetic(files, seed, media)));
  }
});

const PATHSIM = new URL('../../../../public/demo/pathsim/', import.meta.url);

test('the pathsim demo placed through the host is the layout computed in place', {
  skip: !existsSync(new URL('scan.json', PATHSIM)) && 'no demo dump; `npm run demo` makes one',
}, () => {
  const scan = JSON.parse(readFileSync(new URL('scan.json', PATHSIM), 'utf8')) as { files: FileEntry[] };
  const blob = readFileSync(new URL('payloads.bin', PATHSIM));
  const payloads = unpack(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
  const entries = scan.files.map((f) => {
    const buf = payloads.get(f.path);
    return buf ? { ...f, lineCols: decodeFile(buf).lineCols } : f;
  });
  replay(edits(entries));
});

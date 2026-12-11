import test from 'node:test';
import assert from 'node:assert/strict';
import { OverviewRaster, type RasterInput } from './raster.ts';
import { Kind, packSpan } from '../data/wire.ts';
import { overview } from '../../metrics.ts';

const KINDS = 16;
const grey = 0.5;

function kindRgb(): Float32Array {
  const rgb = new Float32Array(KINDS * 3).fill(grey);
  rgb.set([1, 0, 0], Kind.Keyword * 3);
  return rgb;
}

function file(lines: number, cols: number, kind: Kind = Kind.Plain): RasterInput {
  const spans = new Uint32Array(lines);
  const spanStart = new Uint32Array(lines + 1);
  const rows = new Uint32Array(lines + 1);
  for (let i = 0; i < lines; i++) {
    spans[i] = packSpan(0, cols, i % 3 === 0 ? Kind.Keyword : kind);
    spanStart[i + 1] = i + 1;
    rows[i + 1] = i + 1;
  }
  return {
    lineCount: lines, spans, spanStart, rows, panelCols: cols,
    texelRows: lines, classRows: 32, level: 0, kindRgb: kindRgb(),
  };
}

function levels(raster: OverviewRaster, input: RasterInput): Map<number, number[]> {
  const out = new Map<number, number[]>();
  raster.run(input, (level, _w, _h, scratch) => out.set(level, [...scratch]));
  return out;
}

test('a coarse layer holds exactly the mips of the full one', () => {
  const input = file(30, 128);
  const full = levels(new OverviewRaster(), input);
  const coarse = levels(new OverviewRaster(), { ...input, level: 2 });
  assert.deepEqual([...coarse.keys()], [...full.keys()].filter((l) => l >= 2));
  for (const [l, data] of coarse) assert.deepEqual(data, full.get(l), `level ${l}`);
});

test('a short file rasterised after a tall one is what it is on its own', () => {
  const short = file(9, 128);
  const fresh = levels(new OverviewRaster(), short);
  const reused = new OverviewRaster();
  reused.run({ ...file(32, 128, Kind.Keyword), classRows: 32 }, () => {});
  assert.deepEqual(levels(reused, short), fresh);
});

test('a saturated texel outweighs grey ones in the mips, and alpha stays the plain average', () => {
  const raster = new OverviewRaster();
  const rgb = kindRgb();
  const spans = new Uint32Array([packSpan(0, 1, Kind.Keyword), packSpan(1, overview.texCols - 1, Kind.Plain)]);
  const input: RasterInput = {
    lineCount: 1, spans, spanStart: new Uint32Array([0, 2]), rows: new Uint32Array([0, 1]),
    panelCols: overview.texCols, texelRows: 1, classRows: 32, level: 0, kindRgb: rgb,
  };
  const mips = levels(raster, input);
  const [r, g, , a] = mips.get(1)!;
  const plainRed = Math.round(255 * (1 + grey) / 2);
  assert.ok(r > plainRed + 20, `red ${r} against ${plainRed} for a plain average`);
  assert.ok(g < 255 * grey / 2 + 10, `green ${g}`);
  assert.equal(a, Math.round(255 / 2));
});

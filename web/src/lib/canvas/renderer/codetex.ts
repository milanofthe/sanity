import { BASE_LEVEL, CHUNK_BUDGET_BYTES, HEIGHT_CLASSES, overview } from '../../metrics.ts';
import { rgb } from '../colour.ts';
import type { FileData } from '../data/wire.ts';
import { OverviewRaster, type RasterInput } from './raster.ts';
import type { RasterLevel, RasterPool } from './rasterpool.ts';
import { textureBytes, type GL } from './gl.ts';

export interface Slot {
  classIdx: number;
  chunkIdx: number;
  layer: number;
  texRows: number;
  level: number;
  gen?: number;
  released?: boolean;
}

function flatColours(colours: number[]): Float32Array {
  const out = new Float32Array(Math.max(1, colours.length) * 3);
  colours.forEach((hex, i) => {
    const [r, g, b] = rgb(hex);
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  });
  return out;
}

interface Chunk {
  tex: WebGLTexture;
  layers: number;
  used: number;
  free: number[];
  live: number;
}

interface TexClass {
  level: number;
  baseRows: number;
  texCols: number;
  texRows: number;
  chunks: (Chunk | null)[];
}

// https://registry.khronos.org/webgl/extensions/EXT_texture_filter_anisotropic/
const TEXTURE_MAX_ANISOTROPY = 0x84fe;
const MAX_TEXTURE_MAX_ANISOTROPY = 0x84ff;

export class OverviewTextures {
  private gl: GL;
  private classes: TexClass[];
  private maxAnisotropy = 1;
  private maxLayers: number;
  private raster = new OverviewRaster();
  private kindRgb: Float32Array;

  constructor(gl: GL, overviewColors: number[]) {
    this.gl = gl;
    this.kindRgb = flatColours(overviewColors);
    this.maxLayers = Math.min(512, gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number);
    this.classes = [];
    for (let level = 0; level <= BASE_LEVEL; level++) {
      for (const baseRows of HEIGHT_CLASSES) {
        this.classes.push({
          level,
          baseRows,
          texCols: Math.max(1, overview.texCols >> level),
          texRows: Math.max(1, baseRows >> level),
          chunks: [],
        });
      }
    }

    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    if (ext) {
      this.maxAnisotropy = Math.min(
        16,
        (gl.getParameter(MAX_TEXTURE_MAX_ANISOTROPY) as number) || 1,
      );
    }
  }

  setColors(overviewColors: number[]): void {
    this.kindRgb = flatColours(overviewColors);
  }

  private classIndex(lineCount: number, level: number): number {
    return level * HEIGHT_CLASSES.length + this.heightFor(lineCount);
  }

  private heightFor(lineCount: number): number {
    for (let i = 0; i < HEIGHT_CLASSES.length; i++) {
      if (lineCount <= HEIGHT_CLASSES[i]) return i;
    }
    return HEIGHT_CLASSES.length - 1;
  }

  private bytesPerLayer(cls: TexClass): number {
    return textureBytes(cls.texCols, cls.texRows);
  }

  private layersFor(cls: TexClass): number {
    return Math.max(
      4,
      Math.min(this.maxLayers, Math.floor(CHUNK_BUDGET_BYTES / this.bytesPerLayer(cls))),
    );
  }

  private newChunk(cls: TexClass): Chunk {
    const { gl } = this;
    const layers = this.layersFor(cls);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    const levels = 1 + Math.floor(Math.log2(Math.max(cls.texCols, cls.texRows)));
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      levels,
      gl.RGBA8,
      cls.texCols,
      cls.texRows,
      layers,
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Why anisotropic filtering: https://github.com/milanofthe/sanity/issues/85
    if (this.maxAnisotropy > 1) {
      gl.texParameterf(gl.TEXTURE_2D_ARRAY, TEXTURE_MAX_ANISOTROPY, this.maxAnisotropy);
    }
    return { tex, layers, used: 0, free: [], live: 0 };
  }

  allocate(lineCount: number, level: number): Slot {
    const classIdx = this.classIndex(lineCount, level);
    const cls = this.classes[classIdx];
    const texRows = Math.min(cls.baseRows, Math.max(1, lineCount));

    let chunkIdx = cls.chunks.findIndex((c) => c !== null && (c.free.length > 0 || c.used < c.layers));
    if (chunkIdx < 0) {
      chunkIdx = cls.chunks.indexOf(null);
      if (chunkIdx < 0) chunkIdx = cls.chunks.push(null) - 1;
      cls.chunks[chunkIdx] = this.newChunk(cls);
    }
    const chunk = cls.chunks[chunkIdx]!;
    chunk.live++;
    return { classIdx, chunkIdx, layer: chunk.free.pop() ?? chunk.used++, texRows, level };
  }

  release(slot: Slot): void {
    const cls = this.classes[slot.classIdx];
    const chunk = cls?.chunks[slot.chunkIdx];
    if (!chunk || slot.released) return;
    slot.released = true;
    chunk.free.push(slot.layer);
    chunk.live--;
    if (chunk.live > 0) return;
    this.gl.deleteTexture(chunk.tex);
    cls.chunks[slot.chunkIdx] = null;
  }

  bytesFor(lineCount: number, level: number): number {
    return this.bytesPerLayer(this.classes[this.classIndex(lineCount, level)]);
  }

  slotBytes(slot: Slot): number {
    return this.bytesPerLayer(this.classes[slot.classIdx]);
  }

  rasterAsync(
    pool: RasterPool, slot: Slot, f: FileData, panelCols: number, rows: Uint32Array,
    done: (levels: RasterLevel[]) => void,
  ): void {
    const gen = (slot.gen = (slot.gen ?? 0) + 1);
    pool.submit(this.rasterInput(slot, f, panelCols, rows), (levels) => {
      if (slot.released || slot.gen !== gen) return;
      done(levels);
    });
  }

  write(slot: Slot, f: FileData, panelCols: number, rows: Uint32Array): void {
    slot.gen = (slot.gen ?? 0) + 1;
    this.raster.run(
      this.rasterInput(slot, f, panelCols, rows),
      (level, w, h, scratch) => this.upload(slot, level, w, h, scratch),
    );
  }

  private rasterInput(slot: Slot, f: FileData, panelCols: number, rows: Uint32Array): RasterInput {
    return {
      lineCount: f.lineCount, spans: f.spans, spanStart: f.spanStart, rows, panelCols,
      texelRows: slot.texRows, classRows: this.classes[slot.classIdx].baseRows, level: slot.level,
      kindRgb: this.kindRgb,
    };
  }

  upload(slot: Slot, level: number, w: number, h: number, data: Uint8Array): void {
    const { gl } = this;
    const chunk = this.classes[slot.classIdx].chunks[slot.chunkIdx]!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, chunk.tex);
    // A 3D upload from an array fails with either flag on: https://registry.khronos.org/webgl/specs/latest/2.0/#PIXEL_STORE_PARAM_CONSTRAINTS
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY, level - slot.level, 0, 0, slot.layer,
      w, h, 1,
      gl.RGBA, gl.UNSIGNED_BYTE,
      data, 0,
    );
  }

  dispose(): void {
    for (const cls of this.classes) {
      for (const c of cls.chunks) if (c) this.gl.deleteTexture(c.tex);
      cls.chunks = [];
    }
  }

  texture(classIdx: number, chunkIdx: number): WebGLTexture {
    return this.classes[classIdx].chunks[chunkIdx]!.tex;
  }

  vExtent(slot: Slot): number {
    return slot.texRows / this.classes[slot.classIdx].baseRows;
  }

  texRowsOf(classIdx: number): number {
    return this.classes[classIdx].texRows;
  }

  stats(): { layers: number; bytes: number; detailBytes: number } {
    let layers = 0;
    let bytes = 0;
    let detailBytes = 0;
    for (const cls of this.classes) {
      for (const c of cls.chunks) {
        if (!c) continue;
        layers += c.live;
        const b = this.bytesPerLayer(cls) * c.layers;
        bytes += b;
        if (cls.level < BASE_LEVEL) detailBytes += b;
      }
    }
    return { layers, bytes: Math.round(bytes), detailBytes: Math.round(detailBytes) };
  }
}

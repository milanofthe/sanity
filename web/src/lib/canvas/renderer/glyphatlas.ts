import { FIXED_GLYPH_SIZES, font, GLYPH_SUBPIXEL_PHASES } from '../../metrics.ts';
import { BASELINE_RATIO, CELL_RATIO, MAX_SIZE, baselineAt, exactSize, oneToOne } from './glyphsize.ts';
import { textureBytes } from './gl.ts';

const ASCII_FIRST = 32;
const ASCII_LAST = 126;
const GRID_COLS = 16;
export const CELL_PAD = 2;

// Why cells are handed out on first use, and the bound: https://github.com/milanofthe/sanity/issues/85
const TEX_ROOM = 8192;

const UNSEEN = -2;
const NO_GLYPH = -1;

const BLANK = /[\p{C}\p{M}\p{Z}]/u;

interface Level {
  size: number;
  phases: number;
  wantPhases: number;
  tex: WebGLTexture;
  cellW: number;
  cellH: number;
  texW: number;
  texH: number;
  rows: number;
  drawn: number;
  next: number;
  batch: number;
}

export { BASELINE_RATIO, CELL_RATIO };

export class GlyphAtlas {
  private gl: WebGL2RenderingContext;
  private levels: Level[] = [];
  advanceRatio = 0.6;
  capRatio = 0.72;
  descenderRatio = 0.21;

  private room: number;

  private codes: number[] = [];
  private cellOf = new Int16Array(0x10000).fill(UNSEEN);
  private maxRows: number;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.room = Math.min(TEX_ROOM, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
    this.maxRows = Math.floor(this.room / Math.ceil(MAX_SIZE * CELL_RATIO));
    for (let c = ASCII_FIRST; c <= ASCII_LAST; c++) this.cellOf[c] = this.codes.push(c) - 1;

    const size = FIXED_GLYPH_SIZES[FIXED_GLYPH_SIZES.length - 1];
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `${size}px ${font.mono}`;
    const caps = ctx.measureText('M');
    this.advanceRatio = caps.width / size;
    this.capRatio = caps.actualBoundingBoxAscent / size;
    this.descenderRatio = ctx.measureText('gyjpq').actualBoundingBoxDescent / size;

    for (const s of FIXED_GLYPH_SIZES) this.levels.push(this.build(s, 1));
  }

  index(code: number): number {
    const cell = this.cellOf[code];
    if (cell !== UNSEEN) return cell;
    const room = this.codes.length < this.maxRows * GRID_COLS;
    const next = room && !BLANK.test(String.fromCharCode(code)) ? this.codes.push(code) - 1 : NO_GLYPH;
    this.cellOf[code] = next;
    return next;
  }

  private get rows(): number {
    return Math.ceil(this.codes.length / GRID_COLS);
  }

  private build(size: number, wantPhases: number, step = false): Level {
    const { gl } = this;
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `${size}px ${font.mono}`;
    const cellW = Math.ceil(ctx.measureText('M').width) + 2 * CELL_PAD;
    const cellH = Math.ceil(size * CELL_RATIO);

    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    return this.fresh(
      { size, phases: 0, wantPhases, tex, cellW, cellH, texW: 0, texH: 0, rows: 0, drawn: 0, next: 0, batch: 0 },
      step,
    );
  }

  private fresh(l: Level, step = false): Level {
    const rows = this.rows;
    if (l.rows !== rows) {
      const { gl } = this;
      l.phases = Math.max(1, Math.min(l.wantPhases, Math.floor(this.room / (l.cellH * rows))));
      l.texW = l.cellW * GRID_COLS;
      l.texH = l.cellH * rows * l.phases;
      l.rows = rows;
      l.drawn = 0;
      l.next = 0;
      gl.bindTexture(gl.TEXTURE_2D, l.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, l.texW, l.texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    if (l.drawn < this.codes.length) this.paint(l, step ? l.next + 1 : l.phases);
    return l;
  }

  private paint(l: Level, until: number): void {
    const { gl } = this;
    if (l.next === 0) l.batch = this.codes.length;
    const first = Math.floor(l.drawn / GRID_COLS);
    const from = first * GRID_COLS;
    const canvas = document.createElement('canvas');
    canvas.width = l.texW;
    canvas.height = (l.rows - first) * l.cellH;
    const ctx = canvas.getContext('2d')!;
    ctx.font = `${l.size}px ${font.mono}`;
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'alphabetic';
    const advance = ctx.measureText('M').width;
    const baseline = GlyphAtlas.baselineAt(l.size);

    // Why a fallback glyph is fitted at every size: https://github.com/milanofthe/sanity/issues/85
    const fit = this.codes.slice(from).map((code) => {
      if (code <= ASCII_LAST) return null;
      const m = ctx.measureText(String.fromCharCode(code));
      const sy = Math.min(
        1,
        (baseline - 1) / Math.max(1e-6, m.actualBoundingBoxAscent),
        (l.cellH - baseline - 1) / Math.max(1e-6, m.actualBoundingBoxDescent),
      );
      const sx = Math.min(sy, m.width > 0 ? advance / m.width : 1);
      return { sx, sy, dx: (advance - m.width * sx) / 2 };
    });

    gl.bindTexture(gl.TEXTURE_2D, l.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    for (let p = l.next; p < until; p++) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (let i = from; i < this.codes.length; i++) {
        const cx = (i % GRID_COLS) * l.cellW;
        const cy = (Math.floor(i / GRID_COLS) - first) * l.cellH;
        const x = cx + CELL_PAD + p / l.phases;
        const ch = String.fromCharCode(this.codes[i]);
        const f = fit[i - from];
        if (!f) {
          ctx.fillText(ch, x, cy + baseline);
          continue;
        }
        ctx.save();
        ctx.beginPath();
        ctx.rect(cx + 1, cy + 1, l.cellW - 2, l.cellH - 2);
        ctx.clip();
        ctx.translate(x + f.dx, cy + baseline);
        ctx.scale(f.sx, f.sy);
        ctx.fillText(ch, 0, 0);
        ctx.restore();
      }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, (p * l.rows + first) * l.cellH, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    }
    l.next = until < l.phases ? until : 0;
    if (l.next === 0) l.drawn = l.batch;
  }

  // Why an exact atlas at rest and a fixed level while moving: https://github.com/milanofthe/sanity/issues/85
  pick(emPixels: number, exact = false): Level {
    const want = GlyphAtlas.exactSize(emPixels);
    if (exact) {
      const held = this.exactOldestFirst.get(want);
      if (held) {
        this.exactOldestFirst.delete(want);
        this.exactOldestFirst.set(want, held);
        return this.fresh(held);
      }
      const built = this.build(want, GLYPH_SUBPIXEL_PHASES);
      this.exactOldestFirst.set(want, built);
      this.trim();
      return built;
    }
    const fixed = this.levels.find((l) => l.size >= emPixels) ?? this.levels[this.levels.length - 1];
    return this.fresh(fixed);
  }

  hasExact(emPixels: number): boolean {
    const held = this.exactOldestFirst.get(GlyphAtlas.exactSize(emPixels));
    return held !== undefined && held.drawn >= this.codes.length;
  }

  stepExact(emPixels: number): void {
    const want = GlyphAtlas.exactSize(emPixels);
    const held = this.exactOldestFirst.get(want);
    if (held) {
      this.fresh(held, true);
      return;
    }
    this.exactOldestFirst.set(want, this.build(want, GLYPH_SUBPIXEL_PHASES, true));
    this.trim();
  }

  // Why the label atlases are kept apart: https://github.com/milanofthe/sanity/issues/85
  label(emPixels: number): Level {
    const want = GlyphAtlas.exactSize(emPixels);
    const held = this.labels.get(want);
    if (held) return this.fresh(held);
    const built = this.build(want, GLYPH_SUBPIXEL_PHASES);
    this.labels.set(want, built);
    if (this.labels.size > GlyphAtlas.LABELS_KEEP) {
      const [size, level] = this.labels.entries().next().value as [number, Level];
      this.gl.deleteTexture(level.tex);
      this.labels.delete(size);
    }
    return built;
  }

  private labels = new Map<number, Level>();
  private static readonly LABELS_KEEP = 10;

  private exactOldestFirst = new Map<number, Level>();
  private static readonly EXACT_KEEP = 4;

  private trim(): void {
    while (this.exactOldestFirst.size > GlyphAtlas.EXACT_KEEP) {
      const [size, level] = this.exactOldestFirst.entries().next().value as [number, Level];
      this.gl.deleteTexture(level.tex);
      this.exactOldestFirst.delete(size);
    }
  }

  bytes(): number {
    let sum = 0;
    for (const l of [...this.levels, ...this.exactOldestFirst.values(), ...this.labels.values()]) sum += textureBytes(l.texW, l.texH, false);
    return sum;
  }

  dispose(): void {
    for (const l of [...this.levels, ...this.exactOldestFirst.values(), ...this.labels.values()]) this.gl.deleteTexture(l.tex);
    this.levels = [];
    this.exactOldestFirst.clear();
    this.labels.clear();
  }

  static readonly exactSize = exactSize;
  static readonly oneToOne = oneToOne;
  static readonly baselineAt = baselineAt;

  static readonly gridCols = GRID_COLS;
}

export type { Level as AtlasLevel };

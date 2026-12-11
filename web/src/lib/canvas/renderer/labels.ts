import { Camera } from '$lib/canvas/camera';
import { applyTo, IDENTITY, transformFor, type PanelAnim } from '$lib/canvas/anim';
import { dirColours, lerp, rgb } from '$lib/canvas/colour';
import {
  labelAt, MIN_LABELLED, PLATE_PAD, placeLabels, type Placement, type ScreenDir,
} from '$lib/canvas/dirlabels';
import type { DirNode } from '$lib/canvas/layout/tree';
import type { SpatialGrid } from '$lib/canvas/spatial';
import type { Palette } from '$lib/theme';
import { BASELINE_RATIO, GlyphAtlas } from './glyphatlas';
import { InstanceBuffer, type GL } from './gl';
import { GLYPH_STRIDE, RECT_STRIDE, writeRect, type Passes } from './passes';

const LabelInk = {
  Text: 0,
  Faint: 1,
} as const;

export interface LabelledDirs {
  dirs: DirNode[];
  grid: SpatialGrid;
  near: number[];
  shown: Set<string>;
  anims: Map<string, PanelAnim>;
  index: Map<string, number>;
  branch: Map<string, number>;
  matched: Set<string> | null;
  matchedDirs: Set<string>;
  dim: number;
}

export class LabelLayer {
  private gl: GL;
  private passes: Passes;
  private atlas: GlyphAtlas;

  private labelRects: InstanceBuffer;
  private glyphsBySize = new Map<number, InstanceBuffer>();

  private labelInk = new Float32Array(16 * 3);

  placement: Placement = { labels: [], crumb: null };
  private screenDirs: ScreenDir[] = [];

  constructor(gl: GL, passes: Passes, atlas: GlyphAtlas) {
    this.gl = gl;
    this.passes = passes;
    this.atlas = atlas;
    this.labelRects = new InstanceBuffer(gl, RECT_STRIDE, 256);
  }

  // Why in screen space on every frame: https://github.com/milanofthe/sanity/issues/85
  draw(cam: Camera, pal: Palette, ld: LabelledDirs): void {
    const zoom = cam.zoom;
    const hw = cam.vw / 2;
    const hh = cam.vh / 2;
    const [vx0, vy0, vx1, vy1] = cam.visibleRect(0);
    const dirs = ld.dirs;
    const list = this.screenDirs;
    list.length = 0;
    for (const i of ld.grid.near(vx0, vy0, vx1, vy1, ld.near)) {
      const d = dirs[i];
      if (d.w * zoom < MIN_LABELLED.w || d.h * zoom < MIN_LABELLED.h) continue;
      if (!ld.shown.has(d.path)) continue;
      const anim = ld.anims.get(d.path);
      const r = anim ? applyTo(transformFor(d, anim), d) : d;
      list.push({
        path: d.path, name: d.name, depth: d.depth,
        x: (r.x - cam.x) * zoom + hw, y: (r.y - cam.y) * zoom + hh,
        w: r.w * zoom, h: r.h * zoom,
      });
    }
    const outerThenLarger = (a: ScreenDir, b: ScreenDir) => a.depth - b.depth || b.w * b.h - a.w * a.h;
    list.sort(outerThenLarger);
    const p = placeLabels(list, {
      vw: cam.vw, vh: cam.vh, advance: this.atlas.advanceRatio,
      dpr: cam.dpr,
    });
    this.placement = p;

    this.labelRects.reset();
    for (const b of this.glyphsBySize.values()) b.reset();
    const dpr = cam.dpr;
    if (p.crumb) {
      const c = p.crumb;
      writeRect(this.labelRects, IDENTITY, pal.surface.bg, c.plate.x, c.plate.y, c.plate.w, c.plate.h, pal.surface.borderStrong, 1, 0, 0);
      for (const sep of c.seps) this.pushLabelText(sep.text, sep.x, c.plate, c.size, dpr, LabelInk.Faint, 1);
      for (const k of c.crumbs) this.pushLabelText(k.text, k.box.x, c.plate, c.size, dpr, LabelInk.Text, 1);
    }
    for (const l of p.labels) {
      const i = ld.index.get(l.path);
      if (i === undefined) continue;
      const { edge } = dirColours(pal, ld.branch.get(dirs[i].path) ?? -1, dirs[i].depth);
      const alpha = l.alpha * (ld.matched && !ld.matchedDirs.has(l.path) ? ld.dim : 1);
      writeRect(this.labelRects, IDENTITY, pal.surface.bg, l.plate.x, l.plate.y, l.plate.w, l.plate.h, edge, alpha, 0, 0);
      this.pushLabelText(l.text, l.plate.x + PLATE_PAD * l.size, l.plate, l.size, dpr, LabelInk.Text, alpha);
    }

    this.passes.toScreen(this.passes.screen(cam));
    this.passes.drawRects(this.labelRects);
    this.writeLabelInk(pal);
    for (const [size, b] of this.glyphsBySize) if (b.count > 0) this.drawLabelGlyphs(size, b, dpr);
  }

  private pushLabelText(
    str: string, x: number, plate: { y: number; h: number }, size: number, dpr: number,
    ink: number, alpha: number,
  ): void {
    const px = size * dpr;
    const one = GlyphAtlas.oneToOne(px);
    const em = one ? GlyphAtlas.exactSize(px) / dpr : size;
    const baseline = one ? GlyphAtlas.baselineAt(GlyphAtlas.exactSize(px)) / dpr : size * BASELINE_RATIO;
    const cap = baseline - em * this.atlas.capRatio;
    const tail = baseline + em * this.atlas.descenderRatio;
    const top = plate.y + (plate.h - (tail - cap)) / 2 - cap;
    let b = this.glyphsBySize.get(size);
    if (!b) {
      b = new InstanceBuffer(this.gl, GLYPH_STRIDE, 512);
      this.glyphsBySize.set(size, b);
    }
    const advance = this.atlas.advanceRatio * size;
    for (let i = 0; i < str.length; i++) {
      const idx = this.atlas.index(str.charCodeAt(i));
      if (idx < 0) continue;
      const o = b.alloc();
      const d = b.data;
      d[o] = x + i * advance;
      d[o + 1] = top;
      d[o + 2] = idx;
      d[o + 3] = ink;
      d[o + 4] = size;
      d[o + 5] = alpha;
    }
  }

  private drawLabelGlyphs(size: number, b: InstanceBuffer, dpr: number): void {
    const px = size * dpr;
    const level = this.atlas.label(px);
    const one = GlyphAtlas.oneToOne(px);
    this.passes.drawGlyphRun(level, this.labelInk, one ? size : level.size / dpr, one, b);
  }

  private writeLabelInk(pal: Palette): void {
    const s = pal.surface;
    const set = (slot: number, c: number) => {
      const [r, g, b] = rgb(c);
      this.labelInk[slot * 3] = r;
      this.labelInk[slot * 3 + 1] = g;
      this.labelInk[slot * 3 + 2] = b;
    };
    const lum = (c: number) => {
      const [r, g, b] = rgb(c);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const tab = lum(s.borderStrong);
    const text = Math.abs(lum(s.ink) - tab) >= Math.abs(lum(s.bg) - tab) ? s.ink : s.bg;
    set(LabelInk.Text, text);
    set(LabelInk.Faint, lerp(text, s.borderStrong, 0.45));
  }

  labelAt(sx: number, sy: number): string | null {
    return labelAt(this.placement, sx, sy);
  }

  dispose(): void {
    this.labelRects.dispose();
    for (const b of this.glyphsBySize.values()) b.dispose();
  }
}

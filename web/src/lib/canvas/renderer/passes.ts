import { Camera } from '$lib/canvas/camera';
import type { Transform } from '$lib/canvas/anim';
import { lerp } from '$lib/canvas/colour';
import type { OverviewTextures } from './codetex';
import type { AtlasLevel } from './glyphatlas';
import { GlyphAtlas } from './glyphatlas';
import {
  createProgram, instanceAttribs, quadAttrib, uniforms, unitQuad, type GL, type InstanceBuffer,
} from './gl';
import {
  glyphFS, glyphVS, overviewFS, overviewVS, rectFS, rectVS, spanFS, spanVS, imageVS, imageFS,
} from './shaders';

export const RECT_STRIDE = 12;
export const OVERVIEW_STRIDE = 11;
export const SPAN_STRIDE = 6;
export const GLYPH_STRIDE = 6;

export interface ImageDraw {
  tex: WebGLTexture; x: number; y: number; w: number; h: number; fade: number;
  /** Texture it is fading from, and how far in it is. */
  prev: WebGLTexture | null; mix: number;
  /** Drawn 1:1 at the texture's own size; see `imageVS`. */
  exact: boolean; tw: number; th: number;
}

export function writeRect(
  b: InstanceBuffer, tf: Transform, bg: number, x: number, y: number, w: number, h: number,
  fill: number, fillA: number, border: number, borderPx: number,
): void {
  // Something faded all the way out is not drawn at all. Its border would
  // otherwise be drawn in the canvas colour below, which is not what is
  // behind a panel inside a directory: every panel waiting to arrive showed
  // as a dark outline on its directory's fill.
  if (tf.alpha < 1 / 255) return;
  const o = b.alloc();
  const d = b.data;
  d[o] = x * tf.scale + tf.bx;
  d[o + 1] = y * tf.scale + tf.by;
  d[o + 2] = w * tf.scale;
  d[o + 3] = h * tf.scale;
  // Unpacked in place. `rgb` returns a tuple, and two of those per
  // rectangle is several thousand arrays a frame for the collector.
  d[o + 4] = ((fill >> 16) & 0xff) / 255;
  d[o + 5] = ((fill >> 8) & 0xff) / 255;
  d[o + 6] = (fill & 0xff) / 255;
  d[o + 7] = fillA * tf.alpha;
  // A border has no alpha of its own in the instance data, so a transform
  // that fades something out has to fade the border by blending it into the
  // background instead. Without this a dimmed panel kept its bright outline,
  // and a search that dimmed nine hundred panels still showed nine hundred
  // frames at full strength: the grid, not the matches, was what you saw.
  const edge = tf.alpha < 1 ? lerp(border, bg, 1 - tf.alpha) : border;
  // The border width is in device pixels, so it is the one thing that must
  // not scale: a hairline is a hairline at every zoom, and that is what
  // keeps it from shimmering.
  d[o + 8] = ((edge >> 16) & 0xff) / 255;
  d[o + 9] = ((edge >> 8) & 0xff) / 255;
  d[o + 10] = (edge & 0xff) / 255;
  d[o + 11] = borderPx;
}

export class Passes {
  private gl: GL;
  private screenCam = new Camera();
  private quad: WebGLBuffer;
  private progRect: WebGLProgram;
  private progOverview: WebGLProgram;
  private progImage: WebGLProgram;
  private progSpan: WebGLProgram;
  private progGlyph: WebGLProgram;
  private uRect: Record<string, WebGLUniformLocation | null>;
  private uOverview: Record<string, WebGLUniformLocation | null>;
  readonly uImage: Record<string, WebGLUniformLocation | null>;
  private uSpan: Record<string, WebGLUniformLocation | null>;
  private uGlyph: Record<string, WebGLUniformLocation | null>;
  private view = new Float32Array(9);

  /** The same camera for the passes that round to the pixel grid; see
   *  `Camera.writePixels`. */
  readonly pixels = new Float32Array(6);

  /** Size of the target being drawn into, in device pixels. */
  viewW = 1;
  viewH = 1;

  constructor(gl: GL) {
    this.gl = gl;
    this.quad = unitQuad(gl);
    this.progRect = createProgram(gl, rectVS, rectFS, 'rect');
    this.progOverview = createProgram(gl, overviewVS, overviewFS, 'overview');
    this.progImage = createProgram(gl, imageVS, imageFS, 'image');
    this.progSpan = createProgram(gl, spanVS, spanFS, 'span');
    this.progGlyph = createProgram(gl, glyphVS, glyphFS, 'glyph');
    this.uRect = uniforms(gl, this.progRect, ['uPxScale', 'uPxOrigin', 'uViewport']);
    this.uOverview = uniforms(gl, this.progOverview, [
      'uView', 'uTex', 'uTexRows', 'uSharp', 'uLangTint', 'uFamily[0]',
    ]);
    this.uImage = uniforms(gl, this.progImage, [
      'uView', 'uPxScale', 'uPxOrigin', 'uTex', 'uRect', 'uFade', 'uViewport', 'uExact', 'uTexPx',
      'uUv',
    ]);
    this.uSpan = uniforms(gl, this.progSpan, ['uView', 'uKind[0]']);
    this.uGlyph = uniforms(gl, this.progGlyph, [
      'uPxScale', 'uPxOrigin', 'uKind[0]', 'uAtlas', 'uCell', 'uGridCols', 'uGridRows',
      'uPhases', 'uViewport', 'uBoxPx', 'uEmWorld',
    ]);
  }

  setView(cam: Camera): void {
    cam.writeMatrix(this.view);
    cam.writePixels(this.pixels);
  }

  private pixelUniforms(u: Record<string, WebGLUniformLocation | null>): void {
    const p = this.pixels;
    this.gl.uniform2f(u.uPxScale, p[0], p[1]);
    this.gl.uniform4f(u.uPxOrigin, p[2], p[3], p[4], p[5]);
  }

  toScreen(cam: Camera): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.viewW = gl.drawingBufferWidth;
    this.viewH = gl.drawingBufferHeight;
    gl.viewport(0, 0, this.viewW, this.viewH);
    this.setView(cam);
  }

  screen(cam: Camera): Camera {
    const sc = this.screenCam;
    sc.vw = cam.vw;
    sc.vh = cam.vh;
    sc.dpr = cam.dpr;
    sc.zoom = 1;
    sc.x = cam.vw / 2;
    sc.y = cam.vh / 2;
    return sc;
  }

  useImage(exact: number): void {
    const { gl } = this;
    gl.useProgram(this.progImage);
    gl.uniformMatrix3fv(this.uImage.uView, false, this.view);
    this.pixelUniforms(this.uImage);
    gl.uniform1i(this.uImage.uTex, 0);
    gl.uniform2f(this.uImage.uViewport, this.viewW, this.viewH);
    gl.uniform1f(this.uImage.uExact, exact);
    gl.uniform1f(this.uImage.uFade, 1);
    gl.uniform4f(this.uImage.uUv, 0, 0, 1, 1);
    gl.activeTexture(gl.TEXTURE0);
    quadAttrib(gl, this.progImage, this.quad);
  }

  bindScreenTexture(
    cam: Camera,
    tex: WebGLTexture,
    texW: number,
    texH: number,
    uv: readonly [number, number, number, number],
    rect: readonly [number, number, number, number],
  ): void {
    const { gl } = this;
    this.toScreen(cam);
    this.useImage(1);
    gl.uniform2f(this.uImage.uTexPx, texW, texH);
    gl.uniform4f(this.uImage.uUv, ...uv);
    gl.uniform4f(this.uImage.uRect, ...rect);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  drawRects(b: InstanceBuffer): void {
    if (b.count === 0) return;
    const { gl } = this;
    gl.useProgram(this.progRect);
    this.pixelUniforms(this.uRect);
    gl.uniform2f(this.uRect.uViewport, this.viewW, this.viewH);
    b.upload();
    quadAttrib(gl, this.progRect, this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
    instanceAttribs(gl, this.progRect, RECT_STRIDE, [
      ['aRect', 4, 0], ['aFill', 4, 4], ['aBorder', 4, 8],
    ]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
  }

  drawOverview(
    byChunk: Map<string, InstanceBuffer>, textures: OverviewTextures, sharpen: boolean, langTint: number,
    family: Float32Array,
  ): void {
    const { gl } = this;
    let any = false;
    for (const b of byChunk.values()) if (b.count > 0) any = true;
    if (!any) return;

    gl.useProgram(this.progOverview);
    gl.uniformMatrix3fv(this.uOverview.uView, false, this.view);
    gl.uniform1i(this.uOverview.uTex, 0);
    gl.uniform1f(this.uOverview.uSharp, sharpen ? 1 : 0);
    gl.uniform1f(this.uOverview.uLangTint, langTint);
    gl.uniform3fv(this.uOverview['uFamily[0]'], family);
    gl.activeTexture(gl.TEXTURE0);

    for (const [key, b] of byChunk) {
      if (b.count === 0) continue;
      const [ci, chi] = key.split(':').map(Number);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, textures.texture(ci, chi));
      gl.uniform1f(this.uOverview.uTexRows, textures.texRowsOf(ci));
      b.upload();
      quadAttrib(gl, this.progOverview, this.quad);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
      instanceAttribs(gl, this.progOverview, OVERVIEW_STRIDE, [
        ['aRect', 4, 0], ['aUv', 4, 4], ['aMeta', 3, 8],
      ]);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
    }
  }

  /** One draw call per picture; see shaders.ts for why it is not instanced. */
  drawImages(draws: ImageDraw[]): void {
    const { gl } = this;
    if (draws.length === 0) return;
    this.useImage(0);
    for (const d of draws) {
      gl.uniform4f(this.uImage.uRect, d.x, d.y, d.w, d.h);
      // What it is fading from, underneath and scaled to the rect, then the
      // new texture over it at the fade's strength.
      if (d.prev && d.mix < 1) {
        gl.bindTexture(gl.TEXTURE_2D, d.prev);
        gl.uniform1f(this.uImage.uExact, 0);
        gl.uniform1f(this.uImage.uFade, d.fade);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      gl.bindTexture(gl.TEXTURE_2D, d.tex);
      gl.uniform1f(this.uImage.uExact, d.exact ? 1 : 0);
      gl.uniform2f(this.uImage.uTexPx, d.tw, d.th);
      // A picture appearing for the first time fades in over its
      // placeholder the same way, with nothing underneath to fade from.
      gl.uniform1f(this.uImage.uFade, d.fade * d.mix);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  drawSpans(b: InstanceBuffer, flat: Float32Array): void {
    if (b.count === 0) return;
    const { gl } = this;
    gl.useProgram(this.progSpan);
    gl.uniformMatrix3fv(this.uSpan.uView, false, this.view);
    gl.uniform3fv(this.uSpan['uKind[0]'], flat);
    b.upload();
    quadAttrib(gl, this.progSpan, this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
    instanceAttribs(gl, this.progSpan, SPAN_STRIDE, [['aRect', 4, 0], ['aKindFade', 2, 4]]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
  }

  drawGlyphRun(
    level: AtlasLevel,
    ink: Float32Array,
    emWorld: number,
    oneToOne: boolean,
    b: InstanceBuffer,
  ): void {
    const { gl } = this;
    gl.useProgram(this.progGlyph);
    this.pixelUniforms(this.uGlyph);
    gl.uniform3fv(this.uGlyph['uKind[0]'], ink);
    gl.uniform1i(this.uGlyph.uAtlas, 0);
    gl.uniform2f(this.uGlyph.uCell, level.cellW / level.texW, level.cellH / level.texH);
    gl.uniform2f(this.uGlyph.uBoxPx, level.cellW, level.cellH);
    gl.uniform1f(this.uGlyph.uEmWorld, emWorld);
    gl.uniform1f(this.uGlyph.uGridCols, GlyphAtlas.gridCols);
    gl.uniform1f(this.uGlyph.uGridRows, level.rows);
    // Only a glyph drawn 1:1 lands where a phase can be chosen for it; a
    // scaled one is resampled anyway and takes the first grid.
    gl.uniform1f(this.uGlyph.uPhases, oneToOne ? level.phases : 1);
    gl.uniform2f(this.uGlyph.uViewport, this.viewW, this.viewH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, level.tex);
    b.upload();
    quadAttrib(gl, this.progGlyph, this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
    instanceAttribs(gl, this.progGlyph, GLYPH_STRIDE, [
      ['aPosGlyph', 4, 0], ['aSizeFade', 2, 4],
    ]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
  }

  dispose(): void {
    const { gl } = this;
    for (const p of [this.progRect, this.progOverview, this.progImage, this.progSpan, this.progGlyph]) gl.deleteProgram(p);
    gl.deleteBuffer(this.quad);
  }
}

import {
  MEDIA_BYTES_PER_PIXEL, MEDIA_CHEAP_LEVEL, MEDIA_FRAME_BUDGET_MS, MEDIA_ROUNDING_PX, MEDIA_URGENT_QUIET_MS,
} from '../../metrics.ts';
import { clock } from '../clock.ts';
import { decodeHere, ImageDecoder, isVector, rasteriseSvg, type Pixels } from './imagedecode.ts';
import { textureBytes } from './gl.ts';

const MIN_BUDGET_BYTES = 64 * 1024 * 1024;

const MIN_LEVEL = 32;
const MAX_LEVEL = 2048;

const MAX_IN_FLIGHT = 4;

const MAX_GAP_MS = 200;

const QUIET_MS = 100;

interface Slot {
  tex: WebGLTexture;
  w: number;
  h: number;
  bytes: number;
  seen: number;
  translucent: boolean;
  exact: boolean;
  native: boolean;
  prev: WebGLTexture | null;
  prevBytes: number;
  since: number;
  fresh: boolean;
}

export interface Drawable {
  tex: WebGLTexture;
  w: number;
  h: number;
  translucent: boolean;
  exact: boolean;
  prev: WebGLTexture | null;
}

export interface Resampling {
  resample(src: WebGLTexture, sw: number, sh: number, dw: number, dh: number): WebGLTexture;
  dispose(): void;
}

const SOURCE_BUDGET_BYTES = 96 * 1024 * 1024;

const MAX_SOURCE = 8192;

const TRANSLUCENT_SHARE = 0.5;

function translucent(bitmap: ImageBitmap): boolean {
  try {
    const probe =
      typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(16, 16)
        : Object.assign(document.createElement('canvas'), { width: 16, height: 16 });
    const ctx = probe.getContext('2d', { willReadFrequently: true }) as
      | CanvasRenderingContext2D
      | null;
    if (!ctx) return false;
    ctx.clearRect(0, 0, 16, 16);
    ctx.drawImage(bitmap, 0, 0, 16, 16);
    const { data } = ctx.getImageData(0, 0, 16, 16);
    let clear = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 128) clear++;
    return clear / 256 > TRANSLUCENT_SHARE;
  } catch {
    return false;
  }
}

export function levelUnder(width: number): number {
  const w = Math.max(MIN_LEVEL, Math.min(MAX_LEVEL, width));
  return Math.max(MIN_LEVEL, 2 ** Math.floor(Math.log2(w)));
}

const DETAIL_SLACK = 1.25;

export function levelAt(width: number): number {
  return levelUnder(width * DETAIL_SLACK);
}

// Why pictures are held at the size they are drawn: https://github.com/milanofthe/sanity/issues/85
export class MediaTextures {
  private slots = new Map<string, Slot>();
  private sources = new Map<string, { tex: WebGLTexture; w: number; h: number; bytes: number }>();
  private sourceBytes = 0;
  private resampler: Resampling | null;
  private fadeMs: number;
  private maxSource: number;
  private loading = new Map<string, number>();
  private queued = new Map<
    string,
    {
      level: number; width: number; urgent: boolean;
      exact: { w: number; h: number; sourceW: number } | null;
    }
  >();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastStart = 0;
  private decodeEma = 40;
  private movedAt = 0;
  private hurry = false;
  private inFlight = 0;
  private held = 0;
  private clock = 0;
  private askedNow = 0;
  private askedBefore = 1;
  private failed = new Set<string>();
  private decodes = 0;
  private fetched = 0;
  private decodeMs = 0;
  private fetchMs = 0;
  private uploadMs = 0;
  private worstUpload = 0;
  private worstDecode = 0;

  private gl: WebGL2RenderingContext;
  private fetchBytes: (path: string, level: number) => Promise<ArrayBuffer | null>;
  private onLoaded: () => void;
  private floor: number;

  constructor(
    gl: WebGL2RenderingContext,
    fetchBytes: (path: string, level: number) => Promise<ArrayBuffer | null>,
    onLoaded: () => void,
    budget = MIN_BUDGET_BYTES,
    resampler: Resampling | null = null,
    fadeMs = 180,
  ) {
    this.gl = gl;
    this.fetchBytes = fetchBytes;
    this.onLoaded = onLoaded;
    this.floor = budget;
    this.resampler = resampler;
    this.fadeMs = fadeMs;
    this.maxSource = Math.min(MAX_SOURCE, (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096);
  }

  tick(moving = false): void {
    this.clock++;
    this.askedBefore = Math.max(1, this.askedNow);
    this.askedNow = 0;
    this.spentThisFrame = 0;
    if (moving) this.movedAt = performance.now();
    const now = clock.now();
    for (const slot of this.slots.values()) {
      if ((slot.prev || slot.fresh) && now - slot.since >= this.fadeMs) this.endFade(slot);
    }
    this.schedule();
  }

  fading(): boolean {
    for (const slot of this.slots.values()) if (slot.prev || slot.fresh) return true;
    return false;
  }

  mix(d: Drawable): number {
    const slot = d as Slot;
    if (!slot.prev && !slot.fresh) return 1;
    return Math.min(1, Math.max(0, (clock.now() - slot.since) / this.fadeMs));
  }

  private endFade(slot: Slot): void {
    slot.fresh = false;
    if (!slot.prev) return;
    this.gl.deleteTexture(slot.prev);
    this.held -= slot.prevBytes;
    slot.prev = null;
    slot.prevBytes = 0;
  }

  wantExact(path: string, pxW: number, pxH: number, sourceW = Infinity): Drawable | null {
    const w = Math.max(1, Math.round(pxW));
    const h = Math.max(1, Math.round(pxH));
    const slot = this.slots.get(path);
    if (slot && ((slot.exact && slot.w === w && slot.h === h) || (slot.native && slot.w <= w))) {
      this.askedNow++;
      slot.seen = this.clock;
      return slot;
    }
    if (!this.resampler || w > this.maxSource || h > this.maxSource || textureBytes(w, h) > this.share()) {
      return this.want(path, pxW, pxW / pxH, sourceW);
    }
    this.askedNow++;
    if (slot) slot.seen = this.clock;
    if (this.failed.has(path)) return slot ?? null;
    if (this.loading.get(path) === w) return slot ?? null;
    const pending = this.queued.get(path);
    if (!(pending?.exact && pending.exact.w === w && pending.exact.h === h)) {
      this.queued.set(path, { level: w, width: pxW, urgent: !slot, exact: { w, h, sourceW } });
    }
    this.schedule();
    return slot ?? null;
  }

  private budget(): number {
    const px = (this.gl.drawingBufferWidth || 0) * (this.gl.drawingBufferHeight || 0);
    return Math.max(this.floor, MEDIA_BYTES_PER_PIXEL * px);
  }

  private share(): number {
    return this.budget() / Math.max(this.askedBefore, this.askedNow, 1);
  }

  private cap(aspect: number): number {
    const a = Math.max(0.1, Math.min(10, aspect));
    return levelUnder(Math.sqrt((this.share() * a) / textureBytes(1, 1)));
  }

  want(path: string, width: number, aspect = 1, sourceW = Infinity): Drawable | null {
    this.askedNow++;
    const level = Math.min(levelAt(width), this.cap(aspect), Math.max(1, sourceW));
    const slot = this.slots.get(path);
    if (slot) {
      slot.seen = this.clock;
      // Why a picture is decoded down only under pressure: https://github.com/milanofthe/sanity/issues/85
      const tooLarge =
        this.held > this.budget() * 0.8 && slot.w > level * 4 && slot.w > MIN_LEVEL;
      if (!tooLarge && (slot.w >= level || slot.w >= MAX_LEVEL)) return slot;
    }
    this.request(path, level, width, !slot || slot.w * 4 <= level);
    return slot ?? null;
  }

  have(path: string): Drawable | null {
    const slot = this.slots.get(path);
    if (!slot) return null;
    slot.seen = this.clock;
    return slot;
  }

  private request(path: string, level: number, width: number, urgent: boolean): void {
    if (this.failed.has(path)) return;
    if (this.loading.get(path) === level) return;
    this.queued.set(path, { level, width, urgent: urgent || level <= MEDIA_CHEAP_LEVEL, exact: null });
    this.schedule();
  }

  private gap(): number {
    if (this.spentThisFrame < MEDIA_FRAME_BUDGET_MS) return 0;
    return Math.min(MAX_GAP_MS, Math.max(16, this.decodeEma));
  }

  private spentThisFrame = 0;

  // Why a timer and not the frame loop: https://github.com/milanofthe/sanity/issues/85
  private schedule(): void {
    if (this.timer !== null) return;
    if (this.queued.size === 0 || this.inFlight >= MAX_IN_FLIGHT) return;
    const now = performance.now();
    const quiet = Math.max(0, this.movedAt + this.quietWait() - now);
    const spaced = this.hurry ? 0 : Math.max(0, this.lastStart + this.gap() - now);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.pump();
      },
      Math.max(quiet, spaced),
    );
  }

  private quietWait(): number {
    return this.hurry || this.anyCheap() ? 0 : this.anyUrgent() ? MEDIA_URGENT_QUIET_MS : QUIET_MS;
  }

  private anyUrgent(): boolean {
    for (const q of this.queued.values()) if (q.urgent) return true;
    return false;
  }

  private anyCheap(): boolean {
    for (const q of this.queued.values()) if (q.level <= MEDIA_CHEAP_LEVEL) return true;
    return false;
  }

  private pump(): void {
    const now = performance.now();
    if (now - this.movedAt < this.quietWait() || (!this.hurry && now - this.lastStart < this.gap())) {
      this.schedule();
      return;
    }
    while (this.inFlight < MAX_IN_FLIGHT && this.queued.size > 0) {
      let path = '';
      let best = -1;
      for (const [p, q] of this.queued) {
        const rank = q.width * (q.urgent ? 1e6 : 1);
        if (rank > best) {
          best = rank;
          path = p;
        }
      }
      const next = this.queued.get(path)!;
      this.queued.delete(path);
      this.loading.set(path, next.level);
      this.inFlight++;
      this.lastStart = performance.now();
      const job = next.exact
        ? this.decodeExact(path, next.exact.w, next.exact.h, next.exact.sourceW)
        : this.decode(path, next.level);
      void job.finally(() => {
        this.inFlight--;
        this.loading.delete(path);
        // Nested timers are clamped to 4 ms: https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers
        this.pump();
      });
      if (!this.hurry && this.spentThisFrame >= MEDIA_FRAME_BUDGET_MS) break;
    }
    this.schedule();
  }

  private async decode(path: string, level: number): Promise<void> {
    if (this.resampler) return this.decodeExact(path, level, 0, Infinity, false);
    const started = performance.now();
    const bytes = await this.fetchBytes(path, level).catch(() => null);
    this.fetchMs += performance.now() - started;
    if (!bytes || bytes.byteLength === 0) {
      this.failed.add(path);
      return;
    }
    this.decodes++;
    this.fetched += bytes.byteLength;
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(new Blob([bytes]), {
        resizeWidth: level,
        resizeQuality: 'high',
        // Why premultiplied and unconverted: https://github.com/milanofthe/sanity/issues/85
        premultiplyAlpha: 'premultiply',
        colorSpaceConversion: 'none',
      });
    } catch {
      this.failed.add(path);
      return;
    }
    if (this.disposed) {
      bitmap.close();
      return;
    }
    const took = performance.now() - started;
    this.decodeMs += took;
    this.decodeEma = this.decodeEma * 0.7 + took * 0.3;
    this.worstDecode = Math.max(this.worstDecode, took);
    const up = performance.now();
    this.upload(path, bitmap);
    this.uploadMs += performance.now() - up;
    this.spentThisFrame += performance.now() - up;
    this.worstUpload = Math.max(this.worstUpload, performance.now() - up);
    bitmap.close();
    this.onLoaded();
  }

  private upload(path: string, bitmap: ImageBitmap): void {
    const { gl } = this;
    const old = this.slots.get(path);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    // Set back at once for the overview uploads: https://registry.khronos.org/webgl/specs/latest/2.0/#PIXEL_STORE_PARAM_CONSTRAINTS
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.install(path, tex, bitmap.width, bitmap.height, false, false,
      old ? old.translucent : translucent(bitmap));
  }

  private install(
    path: string, tex: WebGLTexture, w: number, h: number,
    exact: boolean, native: boolean, isTranslucent: boolean,
  ): void {
    const old = this.slots.get(path);
    const bytes = textureBytes(w, h);
    let prev: WebGLTexture | null = null;
    let prevBytes = 0;
    if (old) {
      this.endFade(old);
      prev = old.tex;
      prevBytes = old.bytes;
      this.slots.delete(path);
    }
    this.slots.set(path, {
      tex, w, h, bytes, seen: this.clock, translucent: isTranslucent,
      exact, native, prev, prevBytes, since: clock.now(), fresh: !old,
    });
    this.held += bytes;
    this.trim();
  }

  private async decodeExact(
    path: string, w: number, h: number, sourceW: number, exact = true,
  ): Promise<void> {
    const vector = isVector(path);
    const enough = (sw: number, sh: number) =>
      (sw >= w && sh >= h - MEDIA_ROUNDING_PX) || (!vector && sw >= sourceW - 1);
    let src = this.sources.get(path) ?? null;
    if (src && !enough(src.w, src.h)) src = null;
    if (!src) {
      let px = await this.fetchPixels(path, w, h, w);
      const toOrder = sourceW === Infinity && !vector;
      if (px && !enough(px.w, px.h)) {
        if (!toOrder) {
          px = await this.fetchPixels(path, w, h, Math.max(w, h, 4096));
        } else if (px.w >= w) {
          px = await this.fetchPixels(path, w, h, Math.ceil((h * px.w) / Math.max(1, px.h)));
        }
      }
      if (!px) return;
      const up = performance.now();
      const tex = this.uploadSource(px);
      if (!this.slots.has(path)) this.probed.set(path, px.transparentShare > TRANSLUCENT_SHARE);
      src = { tex, w: px.w, h: px.h, bytes: textureBytes(px.w, px.h) };
      this.keepSource(path, src);
      const took = performance.now() - up;
      this.uploadMs += took;
      this.spentThisFrame += took;
      this.worstUpload = Math.max(this.worstUpload, took);
    }
    const isTranslucent = this.slots.get(path)?.translucent ?? this.probed.get(path) ?? false;
    const t0 = performance.now();
    if (!exact) h = Math.max(1, Math.round((w * src.h) / src.w));
    if (src.w === w && src.h === h) {
      const tex = this.resampler!.resample(src.tex, src.w, src.h, w, h);
      this.install(path, tex, w, h, exact, false, isTranslucent);
    } else if (src.w <= w && src.h <= h) {
      const tex = this.resampler!.resample(src.tex, src.w, src.h, src.w, src.h);
      this.install(path, tex, src.w, src.h, false, !vector, isTranslucent);
    } else {
      const tex = this.resampler!.resample(src.tex, src.w, src.h, w, h);
      this.install(path, tex, w, h, exact, false, isTranslucent);
    }
    this.spentThisFrame += performance.now() - t0;
    this.onLoaded();
  }

  private async fetchPixels(path: string, w: number, h: number, level: number): Promise<Pixels | null> {
    const started = performance.now();
    const bytes = await this.fetchBytes(path, level).catch(() => null);
    this.fetchMs += performance.now() - started;
    if (!bytes || bytes.byteLength === 0) {
      this.failed.add(path);
      return null;
    }
    this.decodes++;
    this.fetched += bytes.byteLength;
    let px: Pixels | null;
    if (isVector(path)) {
      px = await rasteriseSvg(bytes, w, h);
    } else {
      const r = await this.decoder.decode(bytes, this.maxSource);
      px = r === 'unsupported' ? await decodeHere(bytes, this.maxSource) : r === 'failed' ? null : r;
    }
    const took = performance.now() - started;
    this.decodeMs += took;
    this.decodeEma = this.decodeEma * 0.7 + took * 0.3;
    this.worstDecode = Math.max(this.worstDecode, took);
    if (this.disposed) return null;
    if (!px) this.failed.add(path);
    return px;
  }

  // The resampler reads the mip chain past 16 times smaller: https://github.com/milanofthe/sanity/issues/85
  private uploadSource(px: Pixels): WebGLTexture {
    const { gl } = this;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, px.w, px.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px.data);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private decoder = new ImageDecoder();

  private probed = new Map<string, boolean>();

  private keepSource(path: string, src: { tex: WebGLTexture; w: number; h: number; bytes: number }): void {
    const old = this.sources.get(path);
    if (old) {
      this.gl.deleteTexture(old.tex);
      this.sourceBytes -= old.bytes;
      this.sources.delete(path);
    }
    this.sources.set(path, src);
    this.sourceBytes += src.bytes;
    for (const [p, s] of this.sources) {
      if (this.sourceBytes <= SOURCE_BUDGET_BYTES || p === path) break;
      this.gl.deleteTexture(s.tex);
      this.sourceBytes -= s.bytes;
      this.sources.delete(p);
    }
  }

  private trim(): void {
    const budget = this.budget();
    if (this.held <= budget) return;
    const order = [...this.slots.entries()].sort((a, b) => a[1].seen - b[1].seen);
    for (const [path, slot] of order) {
      if (this.held <= budget) break;
      if (slot.seen >= this.clock) continue;
      this.drop(path, slot);
    }
    // Why on-screen pictures are evicted only past half again: https://github.com/milanofthe/sanity/issues/85
    if (this.held <= budget * 1.5) return;
    for (const [path, slot] of order) {
      if (this.held <= budget) break;
      if (!this.slots.has(path)) continue;
      this.drop(path, slot);
    }
  }

  private drop(path: string, slot: Slot): void {
    this.endFade(slot);
    this.gl.deleteTexture(slot.tex);
    this.slots.delete(path);
    this.held -= slot.bytes;
  }

  stats(): {
    count: number;
    bytes: number;
    loading: number;
    decodes: number;
    fetched: number;
    decodeMs: number;
    fetchMs: number;
    uploadMs: number;
    worstUpload: number;
    worstDecode: number;
  } {
    return {
      count: this.slots.size,
      bytes: this.held,
      loading: this.inFlight + this.queued.size,
      decodes: this.decodes,
      fetched: this.fetched,
      decodeMs: this.decodeMs,
      fetchMs: this.fetchMs,
      uploadMs: this.uploadMs,
      worstUpload: this.worstUpload,
      worstDecode: this.worstDecode,
    };
  }

  async settled(): Promise<void> {
    this.hurry = true;
    try {
      while (this.inFlight > 0 || this.queued.size > 0) {
        this.pump();
        await new Promise((r) => setTimeout(r, 16));
      }
    } finally {
      this.hurry = false;
    }
  }

  private disposed = false;

  dispose(): void {
    this.disposed = true;
    this.decoder.dispose();
    this.resampler?.dispose();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.queued.clear();
    for (const slot of this.slots.values()) {
      this.endFade(slot);
      this.gl.deleteTexture(slot.tex);
    }
    this.slots.clear();
    for (const s of this.sources.values()) this.gl.deleteTexture(s.tex);
    this.sources.clear();
    this.sourceBytes = 0;
    this.held = 0;
  }
}

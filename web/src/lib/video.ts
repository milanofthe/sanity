import {
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  type StreamTargetChunk,
  type VideoCodec,
} from 'mediabunny';
import type { CanvasApp } from '$lib/canvas/app';
import type { Commit } from '$lib/state/history.svelte';
import { timing } from './metrics.ts';

export const VIDEO_SIZES = {
  '1080p': [1920, 1080],
  '4K': [3840, 2160],
} as const satisfies Record<string, readonly [number, number]>;
export type VideoSize = keyof typeof VIDEO_SIZES;

export const VIDEO_FPS = 60;

/* Always a bitrate: WebView2's hardware H.264 encoder takes a quantizer, and a 1080p video came out at
   76 Mbit/s against about 6 by bitrate. https://mediabunny.dev/api/QualityOptions */
const QUALITY = new Quality({ quality: 'high', preferBitrate: true });

export const VIDEO_CODECS = [
  { codec: 'avc', name: 'H.264' },
  { codec: 'vp9', name: 'VP9' },
  { codec: 'av1', name: 'AV1' },
] as const satisfies readonly { codec: VideoCodec; name: string }[];
export type VideoCodecChoice = (typeof VIDEO_CODECS)[number];

const found = new Map<string, Promise<VideoCodecChoice | null>>();

export function videoCodec(size: VideoSize): Promise<VideoCodecChoice | null> {
  let p = found.get(size);
  if (!p) {
    p = (async () => {
      const [w, h] = VIDEO_SIZES[size];
      for (const c of VIDEO_CODECS) {
        if (await encodes(c.codec, w, h)) return c;
      }
      return null;
    })();
    found.set(size, p);
  }
  return p;
}

async function encodes(codec: VideoCodec, width: number, height: number): Promise<boolean> {
  if (typeof VideoEncoder === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext('2d');
    if (!g) return false;
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const source = new CanvasSource(canvas, { codec, quality: QUALITY });
    output.addVideoTrack(source, { frameRate: VIDEO_FPS });
    await output.start();
    for (let i = 0; i < 2; i++) {
      g.fillStyle = i ? '#222' : '#ddd';
      g.fillRect(0, 0, width, height);
      await source.add(i / VIDEO_FPS, 1 / VIDEO_FPS);
    }
    await output.finalize();
    return (target.buffer?.byteLength ?? 0) > 0;
  } catch {
    return false;
  }
}

export const INTRO_S = 1;
export const OUTRO_S = 2;
export const MIN_STEP_S = timing.flash;
export const MAX_STEP_S = 4;

export interface ReplayPlan {
  start: number;
  targets: number[];
  introFrames: number;
  stepFrames: number;
  outroFrames: number;
  frames: number;
  seconds: number;
}

export function planReplay(from: number, to: number, seconds: number, fps = VIDEO_FPS): ReplayPlan {
  const commits = Math.max(0, from - to);
  const body = Math.max(MIN_STEP_S, seconds - INTRO_S - OUTRO_S);
  const steps = Math.max(Math.min(commits, 1), Math.min(commits, Math.floor(body / MIN_STEP_S)));
  const stepS = steps > 0 ? Math.min(MAX_STEP_S, body / steps) : 0;
  const targets: number[] = [];
  for (let k = 1; k <= steps; k++) targets.push(from - Math.round((k * commits) / steps));
  const introFrames = Math.round(INTRO_S * fps);
  const stepFrames = Math.max(1, Math.floor(stepS * fps));
  const outroFrames = Math.round(OUTRO_S * fps);
  const frames = introFrames + steps * stepFrames + outroFrames;
  return { start: from, targets, introFrames, stepFrames, outroFrames, frames, seconds: frames / fps };
}

export interface ReplaySource {
  go(index: number): Promise<void>;
  caption(index: number): { meta: string; subject: string };
}

export function commitLine(commit: Commit | undefined): { meta: string; subject: string } {
  if (!commit) return { meta: '', subject: 'working tree' };
  const day = new Date(commit.time * 1000).toISOString().slice(0, 10);
  return { meta: `${day}  ${commit.sha.slice(0, 7)}`, subject: commit.subject };
}

export interface VideoSink {
  writable: WritableStream<StreamTargetChunk>;
  close(keep: boolean): Promise<string | null>;
}

export interface ReplayOptions {
  size: VideoSize;
  codec?: VideoCodec;
  fps?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export async function renderReplay(
  app: CanvasApp,
  plan: ReplayPlan,
  source: ReplaySource,
  sink: VideoSink,
  opts: ReplayOptions,
): Promise<string | null> {
  const fps = opts.fps ?? VIDEO_FPS;
  const [width, height] = VIDEO_SIZES[opts.size];
  const dt = 1 / fps;
  const frames = copied(width, height);
  let keep = false;
  let output: Output | null = null;
  try {
    output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'reserve' }),
      target: new StreamTarget(sink.writable, { chunked: true, chunkSize: 4 << 20 }),
    });
    const video = new CanvasSource(frames.canvas, {
      codec: opts.codec ?? 'avc',
      quality: QUALITY,
      keyFrameInterval: 2,
    });
    output.addVideoTrack(video, { frameRate: fps, maximumPacketCount: plan.frames });
    await output.start();
    await playReplay(app, plan, source, width, height, fps, async (canvas, frame) => {
      if (opts.signal?.aborted) throw new DOMException('cancelled', 'AbortError');
      frames.copy(canvas);
      await video.add(frame * dt, dt);
      opts.onProgress?.(frame + 1, plan.frames);
    });
    await output.finalize();
    keep = true;
  } catch (e) {
    await output?.cancel().catch(() => {});
    if (!(e instanceof DOMException && e.name === 'AbortError')) {
      await sink.close(false);
      throw e;
    }
  }
  return sink.close(keep);
}

export async function playReplay(
  app: CanvasApp,
  plan: ReplayPlan,
  source: ReplaySource,
  width: number,
  height: number,
  fps: number,
  frame: (canvas: HTMLCanvasElement, index: number) => Promise<void>,
): Promise<void> {
  const dt = 1 / fps;
  const canvas = app.beginCapture(width, height);
  try {
    let index = 0;
    const shoot = async (count: number) => {
      for (let i = 0; i < count; i++) {
        await app.captureFrame(dt);
        await frame(canvas, index++);
      }
    };

    const band = captionHeight(height);
    await source.go(plan.start);
    app.forgetChanges();
    app.setCaption(caption(source.caption(plan.start), width, height));
    app.captureFit(0, band);
    await app.captureSettle();
    await shoot(plan.introFrames);
    for (const target of plan.targets) {
      await source.go(target);
      app.setCaption(caption(source.caption(target), width, height));
      app.captureFit(CAMERA_FIT_S, band);
      await shoot(plan.stepFrames);
    }
    await shoot(plan.outroFrames);
  } finally {
    app.endCapture();
  }
}

/* Encoded from a 2D copy of the WebGL canvas, because Chromium on Windows cannot make a VideoFrame
   from a desynchronized WebGL canvas ("Failed to create video frame") and WebKitGTK hands it over
   mirrored top to bottom. The copy takes about two milliseconds a frame at 4K. */
function copied(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; copy(from: HTMLCanvasElement): void } {
  const flat = document.createElement('canvas');
  flat.width = width;
  flat.height = height;
  const g = flat.getContext('2d');
  if (!g) throw new Error('no 2D canvas to encode from');
  return { canvas: flat, copy: (from) => g.drawImage(from, 0, 0) };
}

const CAMERA_FIT_S = 0.45;

export function memorySink(): VideoSink & { bytes(): Uint8Array | null } {
  let buf = new Uint8Array(1 << 20);
  let size = 0;
  let done: Uint8Array | null = null;
  const writable = new WritableStream<StreamTargetChunk>({
    write(chunk) {
      const end = chunk.position + chunk.data.byteLength;
      if (end > buf.byteLength) {
        const grown = new Uint8Array(Math.max(end, buf.byteLength * 2));
        grown.set(buf.subarray(0, size));
        buf = grown;
      }
      buf.set(chunk.data, chunk.position);
      size = Math.max(size, end);
    },
  });
  return {
    writable,
    async close(keep) {
      done = keep ? buf.slice(0, size) : null;
      return keep ? 'memory' : null;
    },
    bytes: () => done,
  };
}

const captionFont = (height: number) => Math.round(height / 48);
const captionHeight = (height: number) => Math.round(captionFont(height) * 2.2);

export function caption(
  line: { meta: string; subject: string },
  width: number,
  height: number,
): HTMLCanvasElement {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const px = captionFont(height);
  const band = captionHeight(height);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = band;
  const g = c.getContext('2d')!;
  g.fillStyle = v('--bg') || '#1c2126';
  g.globalAlpha = 0.88;
  g.fillRect(0, 0, width, band);
  g.globalAlpha = 1;
  g.fillStyle = v('--border') || '#454f59';
  g.fillRect(0, 0, width, Math.max(1, Math.round(px / 16)));
  g.font = `${px}px ${v('--font-ui') || 'sans-serif'}`;
  g.textBaseline = 'middle';
  const pad = px;
  g.fillStyle = v('--text-dim') || '#9aa0a6';
  g.fillText(line.meta, pad, band / 2);
  const x = pad + g.measureText(line.meta).width + px;
  g.fillStyle = v('--text') || '#dfe3e6';
  let t = line.subject;
  while (t.length > 4 && g.measureText(t).width > width - x - pad) t = `${t.slice(0, -4)}...`;
  g.fillText(t, x, band / 2);
  return c;
}

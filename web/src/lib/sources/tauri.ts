import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import type { CanvasApp } from '$lib/canvas/app';
import type { FileHits } from '$lib/canvas/content';
import { expandLines } from '$lib/canvas/data/tabs';
import { sameMedia, type MediaSize } from '$lib/canvas/layout/tree';
import { decodeFile, type FileData } from '$lib/canvas/data/wire';
import type { TextSource } from '$lib/canvas/renderer/scene';
import { project, type FileGroup } from '$lib/state/project.svelte';
import { history, type Commit } from '$lib/state/history.svelte';
import { ui } from '$lib/state/ui.svelte';
import type { StreamTargetChunk } from 'mediabunny';
import { commitLine, type ReplaySource, type VideoSink } from '$lib/video';
import { mediaKey, parseMediaKey } from '$lib/canvas/mediakey';
import { BACKEND_REPLY_TIMEOUT_MS } from '$lib/metrics';
import { unpack } from './payload.ts';
import { THUMB_MAX, unpackThumbs } from './thumbs.ts';

export const inTauri = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

interface ScanFile {
  path: string;
  ignored?: boolean;
  lineCount: number;
  maxCols: number;
  clipCols?: number;
  media?: MediaSize;
  version?: string;
  sampleCols?: number[];
}

interface ScanResult {
  root: string;
  files: ScanFile[];
  groups: Omit<FileGroup, 'mode'>[];
  binary: number;
  ignoredTotal: number;
  ignoredShown: number;
  elapsedMs: number;
}

interface ChangeBatch {
  changed: string[];
  removed: string[];
}

let scan: ScanResult | null = null;
let payloads = new Map<string, ArrayBuffer>();
let decoded = new Map<string, FileData>();

class BackendText implements TextSource {
  private lines = new Map<string, string[]>();
  at: string | null = null;
  private pending = new Set<string>();
  private inflight = new Set<Promise<unknown>>();
  onLoad: (() => void) | null = null;

  lineText(path: string, line: number): string | null {
    const hit = this.lines.get(path);
    if (hit) return line < hit.length ? hit[line] : '';
    if (!this.pending.has(path)) {
      this.pending.add(path);
      const p = invoke<string>('file_text', { path, at: this.at })
        .then((text) => this.lines.set(path, expandLines(text)))
        .catch(() => this.lines.set(path, []))
        .finally(() => {
          this.pending.delete(path);
          this.inflight.delete(p);
          this.onLoad?.();
        });
      this.inflight.add(p);
    }
    return null;
  }

  ready(): Promise<void> {
    return Promise.all([...this.inflight]).then(() => undefined);
  }

  invalidate(path: string): void {
    this.lines.delete(path);
  }

  clear(): void {
    this.lines.clear();
  }
}

const text = new BackendText();

async function find(query: string, capPerFile: number): Promise<FileHits[]> {
  const res = await invoke<{ files: FileHits[]; shown: number; total: number; elapsedMs: number }>(
    'find_text',
    { query, cap: capPerFile },
  );
  return res.files;
}

export function uiLog(message: string): void {
  console.log(message);
  if (inTauri()) void invoke('log_line', { message }).catch(() => {});
}

export function bridgeErrors(): void {
  if (!inTauri()) return;
  window.addEventListener('error', (e) => uiLog(`error: ${e.message} at ${e.filename}:${e.lineno}`));
  window.addEventListener('unhandledrejection', (e) =>
    uiLog(`unhandled rejection: ${e.reason instanceof Error ? e.reason.stack : e.reason}`),
  );
  const warn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    warn(...args);
    uiLog(`warn: ${args.map(String).join(' ')}`);
  };
  const err = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    err(...args);
    uiLog(`error: ${args.map(String).join(' ')}`);
  };
}

export async function openInEditor(path: string): Promise<string> {
  return invoke<string>('open_in_editor', { path });
}

export async function showInFolder(path: string): Promise<void> {
  await invoke('show_in_folder', { path });
}

export interface Startup {
  repo?: string;
  lod?: string;
}

export async function startup(): Promise<Startup> {
  if (!inTauri()) return {};
  try {
    return await invoke<Startup>('startup');
  } catch {
    return {};
  }
}

export async function pickFolder(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false, title: 'Open a repository' });
  return typeof picked === 'string' ? picked : null;
}

let fillGeneration = 0;

export async function loadRepo(path: string): Promise<void> {
  fillGeneration++;
  scan = await invoke<ScanResult>('scan_start', {
    path,
    includeIgnored: project.includeIgnored,
  });
  payloads = new Map();
  decoded = new Map();
  thumbs = new Map();
  project.reading = { read: 0, total: scan.files.filter((f) => !f.ignored).length };
  project.load(scan.root, scan.groups, false);
  project.setIgnoredCounts(scan.ignoredTotal, scan.ignoredShown);
}

const COLLECT_INTERVAL_MS = 50;
const RELAYOUT_MIN_GAP_MS = 400;
const RELAYOUT_GAP_PER_COST = 6;

/* Payloads travel as one raw blob behind a JSON header, because a serialized reply goes through
   JSON: https://v2.tauri.app/develop/calling-rust/#returning-array-buffers */
function readReply<H>(reply: ArrayBuffer): H & { parts: [string, ArrayBuffer][] } {
  const headerLen = new DataView(reply).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(reply, 4, headerLen))) as H;
  return { ...header, parts: [...unpack(reply.slice(4 + headerLen))] };
}

const resized = (a: ScanFile | undefined, b: ScanFile): boolean =>
  !a || a.lineCount !== b.lineCount || a.maxCols !== b.maxCols || a.clipCols !== b.clipCols
  || !sameMedia(a.media, b.media);

export async function fillRepo(app: CanvasApp): Promise<boolean> {
  await watchFailures();
  project.watchError = null;
  project.watchBehind = false;
  const mine = ++fillGeneration;
  const t0 = performance.now();
  let layouts = 0;
  let batches = 0;
  let lastLayout = -Infinity;
  let cost = 0;
  let relayout = false;
  for (;;) {
    const batch = readReply<{
      rows: ScanFile[]; dropped: string[]; read: number; total: number; done: boolean; watchError?: string;
    }>(await invoke<ArrayBuffer>('scan_next'));
    if (mine !== fillGeneration || !scan) return false;
    const rows = new Map(scan.files.map((f) => [f.path, f]));
    for (const row of batch.rows) {
      if (resized(rows.get(row.path), row)) relayout = true;
      rows.set(row.path, row);
    }
    for (const path of batch.dropped) {
      rows.delete(path);
      relayout = true;
    }
    if (batch.rows.length > 0 || batch.dropped.length > 0) scan = { ...scan, files: [...rows.values()] };
    const arrived: string[] = [];
    for (const [path, buf] of batch.parts) {
      payloads.set(path, buf);
      arrived.push(path);
    }
    project.reading = batch.done ? null : { read: batch.read, total: batch.total };
    const now = performance.now();
    if (relayout && (batch.done || now - lastLayout > Math.max(RELAYOUT_MIN_GAP_MS, RELAYOUT_GAP_PER_COST * cost))) {
      void openLoaded(app, true, !batch.done).then(() => app.followFit());
      layouts++;
      cost = performance.now() - now;
      lastLayout = now;
      relayout = false;
    }
    if (arrived.length > 0) app.fillIn(arrived);
    batches++;
    if (batch.done) {
      if (batch.watchError) {
        project.watching = false;
        project.watchError = batch.watchError;
      }
      uiLog(
        `read ${batch.total} files in ${(performance.now() - t0).toFixed(0)} ms after the layout, ` +
          `${batches} batches, laid out again ${layouts} times`,
      );
      break;
    }
    await new Promise((r) => setTimeout(r, COLLECT_INTERVAL_MS));
  }
  scan = await invoke<ScanResult>('repo_index');
  project.refreshGroups(scan.groups);
  return mine === fillGeneration;
}

let thumbs = new Map<string, ArrayBuffer>();

async function loadThumbs(pictures: { path: string; version?: string }[], onBatch: () => void): Promise<void> {
  const THUMBS_PER_REQUEST = 48;
  const todo = pictures.filter((p) => !thumbs.has(mediaKey(p.path, p.version)));
  for (let i = 0; i < todo.length; i += THUMBS_PER_REQUEST) {
    const slice = todo.slice(i, i + THUMBS_PER_REQUEST);
    try {
      const reply = await invoke<ArrayBuffer>('thumbs', {
        paths: slice.map((p) => p.path),
        versions: slice.map((p) => p.version ?? null),
      });
      const got = unpackThumbs(reply);
      for (const p of slice) {
        const bytes = got.get(p.path);
        if (bytes) thumbs.set(mediaKey(p.path, p.version), bytes);
      }
      onBatch();
    } catch {
      return;
    }
  }
}

function lineColsFrom(sample: number[], lineCount: number): Uint16Array {
  const out = new Uint16Array(Math.max(1, lineCount));
  if (sample.length === 0) return out.fill(1);
  for (let i = 0; i < out.length; i++) out[i] = sample[i % sample.length];
  return out;
}

export function openLoaded(app: CanvasApp, keepView = false, filling = false): Promise<void> {
  if (!scan) return Promise.resolve();
  const files = shownRows ? [...shownRows.values()] : scan.files;
  const entries = files
    .map((f) => ({
      path: f.path,
      lineCount: f.lineCount,
      ...(f.sampleCols ? { lineCols: lineColsFrom(f.sampleCols, f.lineCount) } : {}),
      maxCols: f.maxCols,
      clipCols: f.clipCols,
      media: f.media && {
        ...f.media,
        ...(f.media.kind === 'document' && ui.expandDocuments ? { expanded: true } : {}),
        ...(f.version ? { version: f.version } : {}),
      },
      stub: f.ignored === true || project.modeForPath(f.path) === 'reduced',
    }))
    .filter((e) => project.laysOut(e.path));

  text.onLoad = () => app.invalidate();
  const pictures = entries
    .filter((e) => e.media && e.media.kind === 'image')
    .map((e) => ({ path: e.path, version: e.media?.version }));
  if (pictures.length > 0) void loadThumbs(pictures, () => app.invalidate());
  const documents = new Set(entries.filter((e) => e.media?.kind === 'document').map((e) => e.path));
  return app.open(
    {
      entries,
      projectFiles: files,
      payload: (p) => (shownRows ? shownPayloads.get(p) : undefined) ?? payloads.get(p),
      text,
      find,
      ready: () => text.ready(),
      imageBytes: (key: string, level: number) => {
        const { path, version = null, page } = parseMediaKey(key);
        if (page !== undefined) {
          return invoke<ArrayBuffer>('pdf_page', { path, width: level, page, version })
            .catch(() => null);
        }
        if (level <= THUMB_MAX) {
          const held = thumbs.get(key);
          if (held) return Promise.resolve(held);
        }
        return (
          documents.has(path)
            ? invoke<ArrayBuffer>('pdf_page', { path, width: level, version })
            : invoke<ArrayBuffer>('file_bytes', { path, version })
        ).catch(() => null);
      },
    },
    keepView,
    filling,
  );
}

export function loadedRoot(): string | null {
  return scan?.root ?? null;
}

async function readFresh(paths: string[]): Promise<{
  fresh: Map<string, FileData>; rows: ScanFile[]; groups: ScanResult['groups'];
}> {
  const reply = await answered(invoke<ArrayBuffer>('refresh_files', { paths }), 'refresh_files');
  const { rows, groups, parts } = readReply<{ rows: ScanFile[]; groups: ScanResult['groups'] }>(reply);
  const fresh = new Map<string, FileData>();
  for (const [path, buf] of parts) {
    payloads.set(path, buf);
    const data = decodeFile(buf);
    decoded.set(path, data);
    text.invalidate(path);
    fresh.set(path, data);
  }
  return { fresh, rows, groups };
}

function patchIndex(rows: ScanFile[], removed: string[], groups: ScanResult['groups']): void {
  if (!scan) return;
  if (rows.length > 0 || removed.length > 0) {
    const byPath = new Map(scan.files.map((f) => [f.path, f]));
    for (const path of removed) byPath.delete(path);
    let added = false;
    for (const row of rows) {
      if (!byPath.has(row.path)) added = true;
      byPath.set(row.path, row);
    }
    const files = [...byPath.values()];
    if (added) files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    scan = { ...scan, files };
  }
  project.refreshGroups(groups);
}

function laidOutPart(
  fresh: Map<string, FileData>, removed: string[],
): { fresh: Map<string, FileData>; removed: string[] } {
  return {
    fresh: new Map([...fresh].filter(([path]) => project.laysOut(path))),
    removed: removed.filter((path) => project.laysOut(path)),
  };
}

async function forget(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  for (const path of paths) {
    payloads.delete(path);
    decoded.delete(path);
    text.invalidate(path);
  }
  await answered(invoke('drop_files', { paths }), 'drop_files');
}

async function restructure(app: CanvasApp): Promise<void> {
  await openLoaded(app, true);
}

let failureListener: Promise<UnlistenFn> | null = null;

function watchFailures(): Promise<UnlistenFn> {
  failureListener ??= listen<string>('sanity://watch-failed', (event) => {
    project.watching = false;
    project.watchError = event.payload;
    uiLog(`watch failed: ${event.payload}`);
  });
  return failureListener;
}

export async function watchRepo(app: CanvasApp): Promise<UnlistenFn> {
  watchHealth();
  let busy: Promise<void> = Promise.resolve();
  project.watching = project.watchError === null;

  const unlisten = await listen<ChangeBatch>('sanity://changed', (event) => {
    const batch = event.payload;
    lastSeen = performance.now();
    busy = busy
      .then(async () => {
        await forget(batch.removed);
        const { fresh, rows, groups } = await readFresh(batch.changed);
        patchIndex(rows, batch.removed, groups);
        if (inHistory()) return;
        const shown = laidOutPart(fresh, batch.removed);
        let structural = await app.applyBatch(
          shown.fresh, shown.removed, () => restructure(app), true,
        );
        const pictures = new Set(scan?.files.filter((f) => f.media).map((f) => f.path));
        if (!structural && [...shown.fresh.keys()].some((p) => pictures.has(p))) {
          await restructure(app);
          structural = true;
        }

        project.changed = app.changedCount();
        project.sawChanges(project.changed);
        project.watchBehind = false;
        uiLog(
          `batch: ${batch.changed.length} changed, ${batch.removed.length} removed` +
            `${structural ? ' (relayout)' : ' (in place)'} · ${project.changed} marked, ` +
            `${app.recentCount()} just changed`,
        );
      })
      .catch((e) => {
        uiLog(`batch failed: ${e}`);
        project.watchBehind = true;
        void resyncWatch(false);
      });
  });

  return unlisten;
}

function answered<T>(call: Promise<T>, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not answer`)), BACKEND_REPLY_TIMEOUT_MS);
    call.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

let lastAutoResync = -Infinity;
const AUTO_RESYNC_MIN_GAP_MS = 30_000;

export async function resyncWatch(asked = true): Promise<void> {
  if (!inTauri() || project.catchingUp) return;
  const now = performance.now();
  if (!asked && now - lastAutoResync < AUTO_RESYNC_MIN_GAP_MS) return;
  lastAutoResync = now;
  project.catchingUp = true;
  try {
    await answered(invoke('resync_watch'), 'resync_watch');
    project.watching = true;
    project.watchError = null;
    project.watchBehind = false;
  } catch (e) {
    uiLog(`resync failed: ${e}`);
    project.watchBehind = true;
  } finally {
    project.catchingUp = false;
  }
}

export async function savePng(bytes: Uint8Array, name: string): Promise<string | null> {
  const path = await save({
    defaultPath: name,
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  });
  if (!path) return null;
  /* The bytes go as a raw request body, which carries no arguments and only ASCII headers, so the
     path goes first in a call of its own: https://v2.tauri.app/develop/calling-rust/#accessing-raw-request */
  await invoke('stage_save', { path });
  return invoke<string>('save_png', new Uint8Array(bytes));
}

const RECHECK_AFTER_AWAY_MS = 2 * 60_000;

let lastSeen = performance.now();

let healthWatched = false;
function watchHealth(): void {
  if (healthWatched) return;
  healthWatched = true;
  void listen<number>('sanity://woke', (event) => {
    uiLog(`woke after ${event.payload} s asleep`);
    void checkWatch(true);
  });
  const back = () => {
    if (document.visibilityState === 'visible' && performance.now() - lastSeen > RECHECK_AFTER_AWAY_MS) {
      void checkWatch(false);
    }
  };
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
}

async function checkWatch(restart: boolean): Promise<void> {
  if (!inTauri() || (!project.watching && !project.watchError)) return;
  lastSeen = performance.now();
  try {
    const missed = await answered(invoke<number>('check_watch', { restart }), 'check_watch');
    if (missed > 0) uiLog(`the watch missed ${missed} changes; started again`);
    if (restart || missed > 0) {
      project.watching = true;
      project.watchError = null;
    }
  } catch (e) {
    uiLog(`check failed: ${e}`);
  }
}

export async function stopWatching(): Promise<void> {
  if (!inTauri()) return;
  project.watching = false;
  await invoke('stop_watch').catch(() => {});
}

const HISTORY_COMMITS_LOADED = 1000;

let shownRows: Map<string, ScanFile> | null = null;
const shownPayloads = new Map<string, ArrayBuffer>();
let stepping = false;

const inHistory = (): boolean => history.at >= 0 || history.target >= 0 || stepping;

export async function loadHistory(): Promise<void> {
  history.commits = await invoke<Commit[]>('history_log', { skip: 0, limit: HISTORY_COMMITS_LOADED })
    .catch(() => []);
  history.at = -1;
  history.target = -1;
  shownRows = null;
  shownPayloads.clear();
  text.at = null;
}

export function historyGo(app: CanvasApp, index: number): void {
  history.target = Math.max(-1, Math.min(history.commits.length - 1, index));
  void catchUp(app);
}

async function catchUp(app: CanvasApp): Promise<void> {
  if (stepping) return;
  stepping = true;
  try {
    while (history.target !== history.at) await stepTo(app, history.target);
  } catch (e) {
    uiLog(`history step failed: ${e}`);
    history.target = history.at;
  } finally {
    stepping = false;
  }
}

async function stepTo(app: CanvasApp, index: number, fit = true): Promise<void> {
  if (!scan) return;
  const from = history.at >= 0 ? history.commits[history.at].sha : null;
  const to = index >= 0 ? history.commits[index].sha : null;
  const header = readReply<{ rows: ScanFile[]; removed: string[] }>(await answered(invoke<ArrayBuffer>('history_step', { from, to }), 'history_step'));
  const rows = (shownRows ??= new Map(scan.files.map((f) => [f.path, f])));

  const fresh = new Map<string, FileData>();
  for (const path of header.removed) {
    rows.delete(path);
    shownPayloads.delete(path);
  }
  for (const row of header.rows) rows.set(row.path, row);
  for (const [path, buf] of header.parts) {
    shownPayloads.set(path, buf);
    fresh.set(path, decodeFile(buf));
  }
  history.at = index;
  text.at = to;
  text.clear();
  if (index < 0) {
    shownRows = null;
    shownPayloads.clear();
  }
  const shown = laidOutPart(fresh, header.removed);
  await app.applyBatch(shown.fresh, shown.removed, async () => openLoaded(app, true), true);
  if (fit && ui.historyFollow) app.fit();
  uiLog(
    `history: ${to ? to.slice(0, 8) : 'working tree'}, ` +
      `${header.rows.length} changed, ${header.removed.length} removed`,
  );
}

export function historyReplay(app: CanvasApp): ReplaySource & { release(): void } {
  const was = history.target;
  stepping = true;
  return {
    async go(index) {
      history.target = index;
      await stepTo(app, index, false);
    },
    caption: (index) => commitLine(history.commits[index]),
    release() {
      stepping = false;
      historyGo(app, was);
    },
  };
}

export async function openVideoSink(name: string): Promise<VideoSink | null> {
  const path = await save({
    defaultPath: name,
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (!path) return null;
  await invoke('stage_save', { path });
  await invoke('video_open');
  const writable = new WritableStream<StreamTargetChunk>({
    async write(chunk) {
      const piece = new Uint8Array(8 + chunk.data.byteLength);
      new DataView(piece.buffer).setBigUint64(0, BigInt(chunk.position), true);
      piece.set(chunk.data, 8);
      await invoke('video_write', piece);
    },
  });
  return {
    writable,
    close: (keep) => invoke<string | null>('video_close', { keep }),
  };
}

import type { CanvasApp } from "$lib/canvas/app";
import { findInTexts, type FileHits } from "$lib/canvas/content";
import { expandLines } from "$lib/canvas/data/tabs";
import type { MediaSize } from "$lib/canvas/layout/tree";
import type { TextSource } from "$lib/canvas/renderer/scene";
import { ui } from "$lib/state/ui.svelte";
import { project, type FileGroup } from "$lib/state/project.svelte";
import { unpack } from "./payload.ts";
import { THUMB_MAX } from "./thumbs.ts";
import { parseMediaKey } from '$lib/canvas/mediakey';

interface FixtureScan {
  root: string;
  files: {
    path: string;
    lineCount: number;
    maxCols: number;
    clipCols?: number;
    media?: MediaSize;
  }[];
  groups: Omit<FileGroup, "mode">[];
}

let scan: FixtureScan | null = null;
let loaded = "";
let documents = new Set<string>();
let payloads = new Map<string, ArrayBuffer>();
let texts: Record<string, string[]> = {};
let textsReady: Promise<void> = Promise.resolve();
let thumbs = new Map<string, ArrayBuffer>();
let thumbsReady: Promise<void> = Promise.resolve();
let onTexts: (() => void) | null = null;

class FixtureText implements TextSource {
  lineText(path: string, line: number): string | null {
    const lines = texts[path];
    if (!lines) return null;
    return line < lines.length ? lines[line] : "";
  }
}

const text = new FixtureText();

async function find(query: string, capPerFile: number): Promise<FileHits[]> {
  await textsReady;
  return findInTexts(
    Object.entries(texts).map(
      ([path, lines]) => [path, lines.join("\n")] as [string, string],
    ),
    query,
    capPerFile,
  );
}

export function fixtureName(): string | null {
  return new URLSearchParams(location.search).get("fixture");
}

const base = (name: string) => `/${name}`;

export async function loadFixture(
  name: string,
  as: { root?: string; demo?: boolean } = {},
): Promise<void> {
  loaded = name;
  const base = `/${name}`;
  texts = {};
  const [s, blob] = await Promise.all([
    fetch(`${base}/scan.json`).then((r) => r.json() as Promise<FixtureScan>),
    fetch(`${base}/payloads.bin`).then((r) => r.arrayBuffer()),
  ]);
  scan = s;
  payloads = unpack(blob);
  thumbs = new Map();
  thumbsReady = fetch(`${base}/thumbs.bin`)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .then((bin) => {
      if (bin) thumbs = unpack(bin);
      onTexts?.();
    })
    .catch(() => {});
  documents = new Set(
    s.files.filter((f) => f.media?.kind === "document").map((f) => f.path),
  );
  textsReady = fetch(`${base}/texts.json`)
    .then((r) => r.json() as Promise<Record<string, string>>)
    .then((t) => {
      texts = Object.fromEntries(
        Object.entries(t).map(([k, v]) => [k, expandLines(v)]),
      );
      onTexts?.();
    })
    .catch(() => {
      texts = {};
    });
  project.load(as.root ?? s.root, s.groups, false, as.demo ?? false);
}

export function openFixture(app: CanvasApp, keepView = false): void {
  if (!scan) return;
  onTexts = () => app.invalidate();
  const entries = scan.files
    .map((f) => ({
      path: f.path,
      lineCount: f.lineCount,
      maxCols: f.maxCols,
      clipCols: f.clipCols,
      media: f.media && f.media.kind === 'document' && ui.expandDocuments
        ? { ...f.media, expanded: true }
        : f.media,
      stub: project.modeForPath(f.path) === "reduced",
    }))
    .filter((e) => project.laysOut(e.path));
  const source = {
    entries,
    projectFiles: scan.files,
    payload: (p: string) => payloads.get(p),
    text,
    find,
    ready: () => Promise.all([textsReady, thumbsReady]).then(() => undefined),
    imageBytes: async (key: string, level: number) => {
      const { path, page } = parseMediaKey(key);
      if (page !== undefined) {
        const url = `${base(loaded)}/media/${path}${page === 0 ? '.png' : `.p${page}.png`}`;
        return fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
      }
      const doc = documents.has(path);
      if (!doc && level <= THUMB_MAX) {
        await thumbsReady;
        const held = thumbs.get(path);
        if (held) return held;
      }
      const full = `${base(loaded)}/media/${path}${doc ? '.png' : ''}`;
      return fetch(full)
        .then((r) => (r.ok ? r.arrayBuffer() : null))
        .catch(() => null);
    },
  };
  app.open(source, keepView);
}

export function fixtureLoaded(): boolean {
  return scan !== null;
}

import type { CanvasApp } from '$lib/canvas/app';
import { project } from '$lib/state/project.svelte';
import { folderName } from '$lib/filetree';
import { inTauri, savePng } from '$lib/sources/tauri';

export const IMAGE_WIDTH = 3840;
export const IMAGE_HEIGHT = 2160;

export function imageName(region: 'view' | 'project'): string {
  return exportName(region, 'png');
}

export function exportName(what: string, ext: string): string {
  const root = folderName(project.root) || 'sanity';
  const t = new Date();
  const p = (n: number) => `${n}`.padStart(2, '0');
  const stamp =
    `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}` +
    `-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
  return `${root}-${what}-${stamp}.${ext}`;
}

export async function saveImage(
  app: CanvasApp,
  region: 'view' | 'project',
): Promise<string | null> {
  const blob = await app.renderToBlob({
    width: IMAGE_WIDTH,
    height: IMAGE_HEIGHT,
    region,
  });
  const name = imageName(region);
  if (inTauri()) {
    return savePng(new Uint8Array(await blob.arrayBuffer()), name);
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  // A detached anchor does not download: https://bugzilla.mozilla.org/show_bug.cgi?id=1218456
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  // Revoked later, because revoking at once can cancel the download: https://bugs.webkit.org/show_bug.cgi?id=185531
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return name;
}

// Rendering what is on the canvas to a PNG.
//
// A screenshot of the window is capped at the window, and this app is mostly
// used with a thousand panels in it, where that means a file is a line and a
// line is nothing. So the export renders the scene again into a 4K frame,
// which is a different picture rather than a bigger one: every level of detail
// follows from pixels per line, so a panel that was eight pixels wide on
// screen is twenty here and has its tokens in it.
//
// Two regions, which are the two things anyone wants: the view, for showing
// what you are looking at, and the whole project, which is the one that makes
// a wallpaper.

import type { CanvasApp } from '$lib/canvas/app';
import { project } from '$lib/state/project.svelte';
import { folderName } from '$lib/filetree';
import { inTauri, savePng } from '$lib/sources/tauri';

/**
 * The box an image is rendered into, 4K in 16:9.
 *
 * A bound rather than a size: the image comes out at the aspect of what it
 * frames, filling this box on its longer side, so a project wider than 16:9
 * is 3840 across and shorter than 2160 rather than 3840 by 2160 with the
 * background showing above and below it.
 */
export const IMAGE_WIDTH = 3840;
export const IMAGE_HEIGHT = 2160;

/**
 * The project's name, what was framed, and the second.
 *
 * To the second rather than to the minute: two exports of the same project
 * were coming out with the same name, which means one of them is gone, or
 * silently becomes a copy with a number after it, depending on where it was
 * being written.
 */
export function imageName(region: 'view' | 'project'): string {
  return exportName(region, 'png');
}

/** The project's name, what the file holds, the second, and `ext`. */
export function exportName(what: string, ext: string): string {
  const root = folderName(project.root) || 'sanity';
  const t = new Date();
  const p = (n: number) => `${n}`.padStart(2, '0');
  const stamp =
    `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}` +
    `-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
  return `${root}-${what}-${stamp}.${ext}`;
}

/**
 * Render and save.
 *
 * Returns where it went, or null when the save was cancelled. The browser has
 * no say in where a download lands, so there it returns the file name.
 */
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
  // In the document before it is clicked. A click on a detached anchor does
  // nothing in Firefox and is unreliable in Chromium, which is how an export
  // came to report a file that was never written anywhere.
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  // Held until the download has certainly started, then released: revoking it
  // in the same task cancels the download in Chromium.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return name;
}

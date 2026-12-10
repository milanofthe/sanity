import type { DirNode, FileNode } from '$lib/canvas/layout/tree';

export interface TreeEntry {
  path: string;
  name: string;
  layoutDepth: number;
  stub: boolean;
  dir: DirNode | null;
}

export interface Crumb {
  path: string;
  name: string;
}

export function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function crumbsTo(dir: string, projectName: string): Crumb[] {
  const parts = dir ? dir.split('/') : [];
  return [
    { path: '', name: projectName },
    ...parts.map((name, i) => ({ path: parts.slice(0, i + 1).join('/'), name })),
  ];
}

export function treeChildren(dir: DirNode): TreeEntry[] {
  const file = (f: FileNode): TreeEntry => ({
    path: f.path, name: f.name, layoutDepth: dir.depth + 1, stub: f.stub, dir: null,
  });
  const entries: TreeEntry[] = [];
  for (const c of dir.children) {
    if (c.kind === 'dir') entries.push({ path: c.path, name: c.name, layoutDepth: c.depth, stub: false, dir: c });
  }
  for (const c of dir.children) {
    if (c.kind === 'file') entries.push(file(c));
    else if (c.kind === 'stubs') entries.push(...c.children.map(file));
  }
  return entries;
}

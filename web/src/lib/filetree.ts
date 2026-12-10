import type { DirNode, FileNode } from '$lib/canvas/layout/tree';

export interface TreeRow {
  path: string;
  name: string;
  depth: number;
  layoutDepth: number;
  folder: boolean;
  open: boolean;
  stub: boolean;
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

export function treeRows(root: DirNode, open: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const fileRow = (f: FileNode, depth: number, dir: DirNode): TreeRow => ({
    path: f.path, name: f.name, depth, layoutDepth: dir.depth + 1, folder: false, open: false, stub: f.stub,
  });
  const walk = (dir: DirNode, depth: number) => {
    for (const c of dir.children) {
      if (c.kind !== 'dir') continue;
      const unfolded = open.has(c.path);
      rows.push({
        path: c.path, name: c.name, depth, layoutDepth: c.depth, folder: true, open: unfolded, stub: false,
      });
      if (unfolded) walk(c, depth + 1);
    }
    for (const c of dir.children) {
      if (c.kind === 'file') rows.push(fileRow(c, depth, dir));
      else if (c.kind === 'stubs') for (const f of c.children) rows.push(fileRow(f, depth, dir));
    }
  };
  walk(root, 0);
  return rows;
}

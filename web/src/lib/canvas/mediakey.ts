// A file name cannot contain NUL: https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap03.html#tag_03_170
const NUL = '\u0000';

export interface MediaRef {
  path: string;
  version?: string;
  page?: number;
}

// What the key has to hold, and why: https://github.com/milanofthe/sanity/issues/95
export function mediaKey(path: string, version?: string, page?: number): string {
  if (!version && page === undefined) return path;
  return `${path}${NUL}${version ?? ''}${NUL}${page ?? ''}`;
}

export function parseMediaKey(key: string): MediaRef {
  const parts = key.split(NUL);
  if (parts.length < 3) return { path: key };
  const [path, version, page] = parts;
  return {
    path,
    ...(version ? { version } : {}),
    ...(page !== '' ? { page: Number(page) } : {}),
  };
}

export function mediaPath(key: string): string {
  const i = key.indexOf(NUL);
  return i < 0 ? key : key.slice(0, i);
}

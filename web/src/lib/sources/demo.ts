export interface DemoRepo {
  id: string;
  label: string;
  url: string;
  files: number;
  lines: number;
}

let repos: DemoRepo[] = [];

export async function loadDemoIndex(): Promise<DemoRepo[]> {
  repos = await fetch('/demo/index.json')
    .then((r) => (r.ok ? (r.json() as Promise<DemoRepo[]>) : []))
    .then((list) => (Array.isArray(list) ? list : []))
    .catch(() => []);
  return repos;
}

export function demoName(): string | null {
  const want = new URLSearchParams(location.search).get('demo');
  return want && repos.some((r) => r.id === want) ? want : null;
}

export function rememberDemo(id: string): void {
  const url = new URL(location.href);
  url.searchParams.set('demo', id);
  history.replaceState(null, '', url);
}

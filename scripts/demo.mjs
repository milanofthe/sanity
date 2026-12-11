import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'web', 'public', 'demo');
// Outside target/, which the cleanup of https://github.com/Swatinem/rust-cache walks after the job.
const work = join(root, '.demo-src');

const PUBLIC_REPOS_IN_MENU_ORDER = [
  {
    id: 'pathsim',
    label: 'pathsim',
    repo: 'pathsim/pathsim',
  },
  {
    id: 'rslab',
    label: 'rslab',
    repo: 'milanofthe/rslab',
  },
  {
    id: 'rapidfem',
    label: 'rapidfem',
    repo: 'milanofthe/rapidfem',
  },
  {
    id: 'nanospice',
    label: 'nanospice',
    repo: 'milanofthe/nanospice',
  },
];

const local = process.argv.includes('--local');

function sourceFor(entry) {
  const sibling = join(root, '..', entry.id);
  if (local && existsSync(sibling)) return sibling;
  const dir = join(work, entry.id);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  console.log(`cloning ${entry.repo}`);
  execFileSync(
    'git',
    ['clone', '--depth', '1', '--quiet', `https://github.com/${entry.repo}.git`, dir],
    { stdio: 'inherit' },
  );
  return dir;
}

mkdirSync(out, { recursive: true });
const index = [];

for (const entry of PUBLIC_REPOS_IN_MENU_ORDER) {
  const src = sourceFor(entry);
  const dir = join(out, entry.id);
  const t0 = Date.now();
  execFileSync(
    'cargo',
    ['run', '--release', '-q', '-p', 'sanity-core', '--example', 'dump', '--', src, dir],
    { cwd: root, stdio: 'inherit' },
  );
  const scan = JSON.parse(readFileSync(join(dir, 'scan.json'), 'utf8'));
  const lines = scan.files.reduce((n, f) => n + f.lineCount, 0);
  const documents = scan.files.filter((f) => f.media && f.media.kind === 'document');
  const pictures = scan.files.filter((f) => f.media).length;
  index.push({
    id: entry.id,
    label: entry.label,
    url: `https://github.com/${entry.repo}`,
    files: scan.files.length,
    lines,
  });
  console.log(
    `${entry.id}: ${scan.files.length} files, ${lines.toLocaleString('en-US')} lines, ` +
      `${pictures} pictures (${documents.length} documents), ` +
      `${Math.round((Date.now() - t0) / 1000)} s`,
  );
}

writeFileSync(join(out, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
console.log(`\nwrote ${index.length} repositories to web/public/demo`);

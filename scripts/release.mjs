// The release is made here and not by the workflow, https://github.com/milanofthe/sanity/pull/46

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const [version, notesPath] = args.filter((a) => a !== '--dry-run');

const run = (cmd, ...rest) => execFileSync(cmd, rest, { cwd: root, encoding: 'utf8' }).trim();
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !notesPath) {
  fail('usage: npm run release -- <x.y.z> <notes.md> [--dry-run]');
}
if (!existsSync(notesPath)) fail(`no notes at ${notesPath}`);
const notes = readFileSync(notesPath, 'utf8').trim();
if (!notes) fail(`${notesPath} is empty`);

const file = (name) => join(root, name);
const cargoToml = readFileSync(file('Cargo.toml'), 'utf8');
const current = cargoToml.match(/\[workspace\.package\][^[]*?version = "([^"]+)"/)?.[1];
if (!current) fail('no [workspace.package] version in Cargo.toml');
const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
if (!newer(version, current)) fail(`${version} is not after ${current}`);

const tag = `v${version}`;
const refuse = dry ? (msg) => console.warn(`warning: ${msg}`) : fail;
run('git', 'fetch', '-q', 'origin', 'main');
if (run('git', 'rev-parse', '--abbrev-ref', 'HEAD') !== 'main') refuse('not on main');
if (run('git', 'status', '--porcelain')) refuse('the working tree has changes');
if (run('git', 'rev-parse', 'HEAD') !== run('git', 'rev-parse', 'origin/main')) {
  refuse('HEAD is not where origin/main is');
}
if (run('git', 'ls-remote', '--tags', 'origin', tag)) fail(`${tag} exists already`);

// The builds are unsigned, so every release says how to open them, https://github.com/milanofthe/sanity/issues/22
const install = readFileSync(file('.github/release-install.md'), 'utf8').trim();
const body = `Changes since ${current}:\n\n${notes}\n\n---\n\n${install}\n`;

const workspaceCrates = (cargoToml.match(/members = \[([^\]]*)\]/)?.[1].match(/"/g)?.length ?? 0) / 2;
const edits = [
  ['Cargo.toml', /(\[workspace\.package\][^[]*?version = ")[^"]+(")/, 1],
  ['package.json', /^(\s*"version": ")[^"]+(")/m, 1],
  ['src-tauri/tauri.conf.json', /^(\s*"version": ")[^"]+(")/m, 1],
  ['Cargo.lock', new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "[^"]+"\\r?\\nversion = ")${current.replace(/\./g, '\\.')}("\\r?\\n(?!source))`, 'g'), workspaceCrates],
];
const changed = edits.map(([name, re, expectedMatches]) => {
  const before = readFileSync(file(name), 'utf8');
  const hits = before.match(re.global ? re : new RegExp(re.source, re.flags + 'g'))?.length ?? 0;
  if (hits !== expectedMatches) fail(`${name}: the version matched ${hits} times, expected ${expectedMatches}`);
  return [name, before.replace(re, `$1${version}$2`)];
});

console.log(`${current} -> ${version}, ${changed.map(([n]) => n).join(', ')}\n`);
console.log(body);
if (dry) process.exit(0);

for (const [name, text] of changed) writeFileSync(file(name), text);
execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], { cwd: root, stdio: 'ignore' });
run('git', 'commit', '-q', '-m', tag, '--', ...changed.map(([n]) => n));
run('git', 'push', '-q', 'origin', 'main');

const bodyFile = join(tmpdir(), `sanity-${tag}.md`);
writeFileSync(bodyFile, body);
try {
  const url = run('gh', 'release', 'create', tag, '--target', run('git', 'rev-parse', 'HEAD'),
    '--title', `sanity ${tag}`, '--notes-file', bodyFile);
  console.log(`${url}\nThe installers follow from the Release workflow: gh run list --workflow release.yml`);
} finally {
  rmSync(bodyFile, { force: true });
}

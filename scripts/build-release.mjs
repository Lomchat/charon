#!/usr/bin/env node
// Builds the downloadable releases of install.sh: one self-contained archive
// per system, with its own Node, so nothing has to be installed first.
//
//   node scripts/build-release.mjs [--out release] [--targets linux-x64,macos-arm64]
//
// Needs a finished build (dist/) and `npm ci`. Every target builds on any
// machine: the only native module ships all its binaries (better-sqlite3 ≥ 13).
//
//   charon/node             the official Node binary (nodejs.org, checksum checked)
//   charon/bin/charon       the launcher
//   charon/app/             server, client, migrations, agent, runtime modules
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_VERSION = '24.22.3';
const TARGETS = {
  'linux-x64': { node: 'linux-x64', prebuilds: ['linux-x64.node'] },
  'linux-arm64': { node: 'linux-arm64', prebuilds: ['linux-arm64.node'] },
  'macos-arm64': { node: 'darwin-arm64', prebuilds: ['darwin-arm64.node'] },
  'macos-x64': { node: 'darwin-x64', prebuilds: ['darwin-x64.node'] },
};

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const out = path.resolve(arg('--out', path.join(ROOT, 'release')));
const targets = arg('--targets', Object.keys(TARGETS).join(',')).split(',');
for (const t of targets) if (!TARGETS[t]) throw new Error(`unknown target ${t}`);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/** What the server requires at run time: its bundle's externals, server.js
 *  and the scripts. Read from the files, so a new dependency cannot be missed. */
function runtimePackages() {
  const builtin = new Set(createRequire(import.meta.url)('node:module').builtinModules);
  const found = new Set(['drizzle-orm']);
  const files = ['dist/server/index.cjs', 'dist/server/usageWorker.cjs', 'server.js', 'scripts/migrate.mjs', 'scripts/rotate-master-password.mjs', 'scripts/compact-thinking.mjs'];
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of text.matchAll(/(?:\brequire\(|^import [^'"\n]*?from |^import |\bimport\()\s*["']([^"'./][^"']*)["']/gm)) {
      const name = m[1].split('/').slice(0, m[1].startsWith('@') ? 2 : 1).join('/');
      if (!name.startsWith('node:') && !builtin.has(name) && name !== 'vite') found.add(name);
    }
  }
  return [...found].filter((n) => fs.existsSync(path.join(ROOT, 'node_modules', n, 'package.json')));
}

/** Copies a package and what it depends on, at the place node finds it. */
function copyPackage(name, fromDir, dest, seen) {
  let dir = fromDir;
  let src = null;
  for (; ; dir = path.dirname(dir)) {
    const p = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(p, 'package.json'))) { src = p; break; }
    if (dir === ROOT || dir === path.dirname(dir)) break;
  }
  if (!src) throw new Error(`cannot find ${name} (from ${path.relative(ROOT, fromDir)})`);
  if (seen.has(src)) return;
  seen.add(src);
  fs.cpSync(src, path.join(dest, path.relative(ROOT, src)), {
    recursive: true,
    filter: (p) => path.basename(p) !== 'node_modules' && !/\.(map|d\.[cm]?ts|tsx?)$/.test(p),
  });
  const { dependencies = {}, optionalDependencies = {} } = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  for (const dep of Object.keys(dependencies)) if (!(dep in optionalDependencies)) copyPackage(dep, src, dest, seen);
}

async function cached(url) {
  const dir = path.join(out, '.cache');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(url));
  if (!fs.existsSync(file)) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  return file;
}
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const LAUNCHER = `#!/bin/sh
p="$0"
while [ -L "$p" ]; do
  l=$(readlink "$p")
  case "$l" in /*) p="$l" ;; *) p="$(dirname "$p")/$l" ;; esac
done
d=$(cd "$(dirname "$p")/.." && pwd -P)
exec "$d/node" "$d/app/bin/charon.mjs" "$@"
`;

if (!fs.existsSync(path.join(ROOT, 'dist', 'server', 'index.cjs'))) throw new Error('build first: npm run build');
fs.mkdirSync(out, { recursive: true });
const nodeBase = `https://nodejs.org/dist/v${NODE_VERSION}`;
const nodeSums = fs.readFileSync(await cached(`${nodeBase}/SHASUMS256.txt`), 'utf8');
const packages = runtimePackages();
console.log(`runtime packages: ${packages.join(' ')}`);
const sums = [];

for (const target of targets) {
  const { node, prebuilds } = TARGETS[target];
  const stage = path.join(out, `stage-${target}`);
  fs.rmSync(stage, { recursive: true, force: true });
  const root = path.join(stage, 'charon');
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(app, { recursive: true });

  for (const p of ['server.js', 'LICENSE', 'bin', 'drizzle', 'packaging', 'dist/client', 'dist/server/index.cjs', 'dist/server/usageWorker.cjs', 'agent/dist',
    'scripts/migrate.mjs', 'scripts/rotate-master-password.mjs', 'scripts/compact-thinking.mjs', 'scripts/lib']) {
    fs.cpSync(path.join(ROOT, p), path.join(app, p), { recursive: true });
  }
  // The plain-CJS half of lib/ that server.js and bin/ require unbundled.
  fs.cpSync(path.join(ROOT, 'lib', 'server'), path.join(app, 'lib', 'server'), {
    recursive: true, filter: (p) => fs.statSync(p).isDirectory() || p.endsWith('.js'),
  });
  const seen = new Set();
  for (const name of packages) copyPackage(name, ROOT, app, seen);
  const sqlite = path.join(app, 'node_modules', 'better-sqlite3');
  for (const d of ['deps', 'src', 'build']) fs.rmSync(path.join(sqlite, d), { recursive: true, force: true });
  for (const f of fs.readdirSync(path.join(sqlite, 'prebuilds'))) {
    if (!prebuilds.includes(f)) fs.rmSync(path.join(sqlite, 'prebuilds', f));
  }
  // pdf.js reads these at run time (server/api/pdfjs); the rest is bundled.
  for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    const src = path.join(ROOT, 'node_modules', 'pdfjs-dist', d);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(app, 'node_modules', 'pdfjs-dist', d), { recursive: true });
  }
  fs.writeFileSync(path.join(app, 'package.json'), `${JSON.stringify({ name: pkg.name, version: pkg.version, private: true, license: pkg.license }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'bin', 'charon'), LAUNCHER, { mode: 0o755 });

  const tarball = `node-v${NODE_VERSION}-${node}.tar.gz`;
  const file = await cached(`${nodeBase}/${tarball}`);
  const want = nodeSums.split('\n').find((l) => l.endsWith(`  ${tarball}`))?.split(' ')[0];
  if (!want || sha256(file) !== want) throw new Error(`${tarball}: checksum mismatch`);
  const prefix = `node-v${NODE_VERSION}-${node}`;
  execFileSync('tar', ['-xzf', file, '-C', stage, `${prefix}/bin/node`, `${prefix}/LICENSE`]);
  fs.renameSync(path.join(stage, prefix, 'bin', 'node'), path.join(root, 'node'));
  fs.renameSync(path.join(stage, prefix, 'LICENSE'), path.join(root, 'NODE_LICENSE'));

  const name = `charon-${target}.tar.gz`;
  execFileSync('tar', ['--owner=0', '--group=0', '--numeric-owner', '-czf', path.join(out, name), '-C', stage, 'charon'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  fs.rmSync(stage, { recursive: true, force: true });
  sums.push(`${sha256(path.join(out, name))}  ${name}`);
  console.log(`${name}  ${(fs.statSync(path.join(out, name)).size / 1e6).toFixed(1)} MB`);
}

fs.writeFileSync(path.join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);
fs.writeFileSync(path.join(out, 'VERSION'), `${pkg.version}\n`);
for (const f of ['install.sh', 'install.ps1']) fs.copyFileSync(path.join(ROOT, f), path.join(out, f));
console.log(`release ${pkg.version} → ${out}`);

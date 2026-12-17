#!/usr/bin/env node
// `charon`: the hub on a personal computer (install.sh / install.ps1).
//
//   charon            open it in the browser, signed in (starts it if needed)
//   charon status     is it running, where, which version
//   charon start | stop | restart | logs
//   charon link       print a one-time sign-in link instead of opening it
//   charon password   the password, to sign in from another device
//   charon update     install the latest release (rolls back if it won't start)
//   charon uninstall  remove it; your data stays, unless --purge
//
// Layout (CHARON_HOME, default ~/.local/share/charon):
//   versions/<v>/   one unpacked release each: its own Node, app/, bin/charon
//   current         → the version that runs
//   data/ .env      the database and the generated secrets: never replaced
//
// The hub runs as a service of THIS user (systemd --user, or a macOS
// LaunchAgent), never as root's; without either (a WSL distribution without
// systemd) as a detached process. Node builtins only, plus the app's own files.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const require = createRequire(import.meta.url);
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8')).version;
const HOME = process.env.CHARON_HOME
  ? path.resolve(process.env.CHARON_HOME)
  : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'charon');
const ENV_FILE = path.join(HOME, '.env');
const CURRENT = path.join(HOME, 'current');
const LAUNCHER = path.join(CURRENT, 'bin', 'charon');
const LOG = path.join(HOME, 'hub.log');
const PID = path.join(HOME, 'hub.pid');
const DB = path.join(HOME, 'data', 'charon.db');
const BIN_DIR = process.env.CHARON_BIN_DIR || path.join(os.homedir(), '.local', 'bin');
const RELEASES = process.env.CHARON_RELEASE_URL || 'https://github.com/Lomchat/charon/releases';

const MAC = process.platform === 'darwin';
const WSL = process.platform === 'linux' && /microsoft/i.test(os.release());
const UNIT = 'charon-hub.service';
const UNIT_FILE = path.join(os.homedir(), '.config', 'systemd', 'user', UNIT);
const LABEL = 'io.github.lomchat.charon.hub';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s = '') => console.log(s);
class Fail extends Error {}
const fail = (message) => { throw new Fail(message); };
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};

// ── Configuration ───────────────────────────────────────────────────────────

const readEnv = () => (fs.existsSync(ENV_FILE) ? parseEnv(fs.readFileSync(ENV_FILE, 'utf8')) : {});

async function freePort(from) {
  for (let port = from; port < from + 50; port++) {
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
  return fail(`no free port between ${from} and ${from + 49}`);
}

/** First run: every secret generated, nothing to fill in. Never rewritten. */
async function ensureConfig() {
  fs.mkdirSync(path.join(HOME, 'data'), { recursive: true, mode: 0o700 });
  fs.chmodSync(HOME, 0o700);
  if (fs.existsSync(ENV_FILE)) return;
  const secret = () => crypto.randomBytes(32).toString('hex');
  const port = await freePort(Number(process.env.CHARON_PORT) || 10556);
  // Another Charon already drives this account (over SSH, from a server): its
  // agent lives in ~/.charon. Two hubs on one agent fight over it.
  const shared = fs.existsSync(path.join(os.homedir(), '.charon', 'charon-agent.pyz'));
  fs.writeFileSync(ENV_FILE, [
    '# Written by the installer. The password is for other devices: on this',
    '# computer `charon` signs you in. Losing MASTER_PASSWORD or MASTER_SALT',
    '# loses the stored accounts.',
    `MASTER_PASSWORD=${crypto.randomBytes(18).toString('base64url')}`,
    `MASTER_SALT=${secret()}`,
    `SESSION_SECRET=${secret()}`,
    `SYNC_TOKEN=${secret()}`,
    'HOST=127.0.0.1',
    `PORT=${port}`,
    'VAPID_SUBJECT=https://github.com/Lomchat/charon',
    '# A personal computer: it is the first machine, sessions read your own',
    '# Claude settings, and the browser stays signed in.',
    'CHARON_DESKTOP=1',
    'CHARON_SESSION_DAYS=90',
    'CHARON_CLAUDE_SETTING_SOURCES=user,project,local',
    ...(shared ? ['CHARON_INSTANCE=desktop'] : []),
    '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });
}

const port = () => Number(readEnv().PORT) || 10556;
// Windows forwards `localhost`, not 127.0.0.1, into WSL.
const base = () => `http://${WSL ? 'localhost' : '127.0.0.1'}:${port()}`;

async function healthy() {
  try {
    const r = await fetch(`http://127.0.0.1:${port()}/api/health`, { signal: AbortSignal.timeout(3000) });
    return r.ok && (await r.json()).ok === true;
  } catch { return false; }
}

/** It starts, dies and starts again: waiting longer will not help. */
function crashLooping() {
  if (manager() === 'systemd') return Number(systemctl('show', UNIT, '-p', 'NRestarts', '--value').out) >= 3;
  if (manager() === 'launchd') return Number(/\bruns = (\d+)/.exec(run('launchctl', ['print', `${domain()}/${LABEL}`]).out)?.[1]) >= 4;
  return !livePid();
}

async function waitHealthy(seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    if (await healthy()) return true;
    if (crashLooping()) return false;
  }
  return false;
}

// ── The service ─────────────────────────────────────────────────────────────

const userBus = () => ({ ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` });
const systemctl = (...args) => run('systemctl', ['--user', ...args], { env: userBus() });

let cachedManager = null;
/** systemd | launchd | process: what keeps the hub running here. */
function manager() {
  if (cachedManager) return cachedManager;
  if (MAC) cachedManager = 'launchd';
  else if (process.env.CHARON_NO_SERVICE !== '1' && systemctl('show-environment').ok) cachedManager = 'systemd';
  else cachedManager = 'process';
  return cachedManager;
}

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const domain = () => {
  const gui = `gui/${process.getuid()}`;
  return run('launchctl', ['print', gui]).ok ? gui : `user/${process.getuid()}`;
};

function writeService() {
  const envLine = process.env.CHARON_HOME ? `Environment="CHARON_HOME=${HOME}"\n` : '';
  if (manager() === 'systemd') {
    fs.mkdirSync(path.dirname(UNIT_FILE), { recursive: true });
    // KillMode=process: an update started from the app outlives the restart it
    // causes. 78: a configuration the hub refuses, restarting cannot fix it.
    fs.writeFileSync(UNIT_FILE, `[Unit]
Description=Charon
After=network-online.target

[Service]
${envLine}ExecStart="${LAUNCHER}" run
Restart=always
RestartSec=3
RestartPreventExitStatus=78
KillMode=process

[Install]
WantedBy=default.target
`);
    // Survives the logout, like the agent and its sessions. Not ours to insist.
    run('loginctl', ['enable-linger', os.userInfo().username]);
    systemctl('daemon-reload');
    systemctl('enable', UNIT);
  } else if (manager() === 'launchd') {
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    fs.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(LAUNCHER)}</string><string>run</string></array>
${process.env.CHARON_HOME ? `  <key>EnvironmentVariables</key><dict><key>CHARON_HOME</key><string>${xml(HOME)}</string></dict>\n` : ''}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>3</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>10240</integer></dict>
  <key>StandardOutPath</key><string>${xml(LOG)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG)}</string>
</dict></plist>
`);
  }
}

/** The detached hub's pid, if it is still that process (never a reused pid). */
function livePid() {
  try {
    const pid = Number(fs.readFileSync(PID, 'utf8'));
    if (!pid) return null;
    process.kill(pid, 0);
    return /charon/.test(run('ps', ['-o', 'args=', '-p', String(pid)]).out) ? pid : null;
  } catch { return null; }
}

async function startHub() {
  if (await healthy()) return;
  if (manager() === 'systemd') {
    systemctl('reset-failed', UNIT);
    const r = systemctl('start', UNIT);
    if (!r.ok) fail(`the service did not start: ${r.out}`);
  } else if (manager() === 'launchd') {
    const d = domain();
    run('launchctl', ['enable', `${d}/${LABEL}`]);
    if (!run('launchctl', ['print', `${d}/${LABEL}`]).ok) {
      let r = { ok: false, out: '' };
      for (let i = 0; i < 5 && !r.ok; i++) { r = run('launchctl', ['bootstrap', d, PLIST]); if (!r.ok) await sleep(1000); }
      if (!r.ok) fail(`launchd refused the service: ${r.out}`);
    }
    run('launchctl', ['kickstart', `${d}/${LABEL}`]);
  } else if (!livePid()) {
    const out = fs.openSync(LOG, 'a', 0o600);
    const child = spawn(LAUNCHER, ['run'], { detached: true, stdio: ['ignore', out, out], env: process.env });
    fs.writeFileSync(PID, String(child.pid));
    child.unref();
  }
}

async function stopHub() {
  if (manager() === 'systemd') systemctl('stop', UNIT);
  else if (manager() === 'launchd') {
    const job = `${domain()}/${LABEL}`;
    run('launchctl', ['bootout', job]);
    for (let i = 0; i < 40 && run('launchctl', ['print', job]).ok; i++) await sleep(500);
  } else {
    const pid = livePid();
    if (pid) {
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 40 && livePid(); i++) await sleep(500);
      if (livePid()) process.kill(pid, 'SIGKILL');
    }
    fs.rmSync(PID, { force: true });
  }
}

function logsHint() {
  return manager() === 'systemd' ? `journalctl --user -u ${UNIT} -n 50` : `tail -50 "${LOG}"`;
}

// ── Opening it ──────────────────────────────────────────────────────────────

function signInLink() {
  const { mintLoginLink } = require(path.join(APP, 'lib', 'server', 'loginLink.js'));
  return `${base()}/login/link?t=${mintLoginLink(readEnv().SESSION_SECRET)}`;
}

/** true when a browser was asked to open it. */
function openBrowser(url) {
  if (MAC) return run('open', [url]).ok;
  if (WSL) {
    // From a Windows directory: cmd.exe refuses to start in a Linux path.
    return run('cmd.exe', ['/c', 'start', '""', url], { cwd: '/mnt/c' }).ok;
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  if (!run('sh', ['-c', 'command -v xdg-open']).ok) return false;
  spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  return true;
}

async function openHub({ print = false } = {}) {
  if (!fs.existsSync(ENV_FILE)) fail('Charon is not set up here: run `charon setup`');
  if (!(await healthy())) {
    await startHub();
    if (!(await waitHealthy(60))) fail(`Charon did not start. See: ${logsHint()}`);
  }
  keepWslAwake();
  const url = signInLink();
  if (!print && openBrowser(url)) { say(`Charon is open in your browser: ${base()}`); return; }
  say(`Open this within two minutes, it works once:\n\n  ${url}\n`);
  if (process.env.SSH_CONNECTION) {
    say(`From your own computer, first forward the port:\n\n  ssh -L ${port()}:127.0.0.1:${port()} ${os.userInfo().username}@${os.hostname()}\n`);
  }
}

const KEEP = path.join(HOME, 'keep.pid');

/** Windows stops a WSL distribution nobody holds open, its services included:
 *  one hidden `wsl.exe … charon keep` on the Windows side holds it. */
function keepWslAwake() {
  if (!WSL || !process.env.WSL_DISTRO_NAME) return;
  try {
    process.kill(Number(fs.readFileSync(KEEP, 'utf8')), 0);
    return;
  } catch { /* not held */ }
  spawn('conhost.exe', ['--headless', 'wsl.exe', '-d', process.env.WSL_DISTRO_NAME, '--exec', LAUNCHER, 'keep'],
    { cwd: '/mnt/c', detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

async function keep() {
  fs.writeFileSync(KEEP, String(process.pid));
  await startHub();
  setInterval(() => {}, 2 ** 30);
}

/** An entry in the applications menu. Best effort: `charon` does the same. */
function writeAppEntry() {
  try {
    const icon = path.join(CURRENT, 'app', 'packaging');
    if (MAC) {
      const app = path.join(os.homedir(), 'Applications', 'Charon.app', 'Contents');
      fs.mkdirSync(path.join(app, 'MacOS'), { recursive: true });
      fs.mkdirSync(path.join(app, 'Resources'), { recursive: true });
      fs.writeFileSync(path.join(app, 'MacOS', 'charon'), `#!/bin/sh\nexec "${LAUNCHER}"\n`, { mode: 0o755 });
      if (fs.existsSync(path.join(icon, 'charon.icns'))) fs.copyFileSync(path.join(icon, 'charon.icns'), path.join(app, 'Resources', 'charon.icns'));
      fs.writeFileSync(path.join(app, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Charon</string>
  <key>CFBundleIdentifier</key><string>io.github.lomchat.charon</string>
  <key>CFBundleExecutable</key><string>charon</string>
  <key>CFBundleIconFile</key><string>charon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
    } else if (!WSL && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
      const dir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'charon.desktop'), `[Desktop Entry]
Type=Application
Name=Charon
Comment=Your coding agents in one place
Exec="${LAUNCHER}"
Icon=${path.join(icon, 'charon.png')}
Terminal=false
Categories=Development;
`);
    }
  } catch { /* cosmetic */ }
}

// ── Commands ────────────────────────────────────────────────────────────────

/** The service's command: the hub itself, in this process. */
async function serve() {
  for (const [k, v] of Object.entries(readEnv())) process.env[k] ??= v;
  process.env.NODE_ENV = 'production';
  process.env.DATABASE_URL ??= DB;
  process.env.CHARON_LAUNCHER = LAUNCHER;
  process.env.CHARON_VERSION = VERSION;
  process.chdir(APP);
  if (manager() !== 'systemd') {
    // Nobody rotates this one for us.
    try { if (fs.statSync(LOG).size > 20 * 1024 * 1024) fs.truncateSync(LOG); } catch { /* none yet */ }
  }
  await import(pathToFileURL(path.join(APP, 'scripts', 'migrate.mjs')).href);
  fs.chmodSync(process.env.DATABASE_URL, 0o600);
  require(path.join(APP, 'server.js'));
}

async function setup({ open = true } = {}) {
  if (!fs.existsSync(LAUNCHER)) fail('run the installer: this copy is not in its place');
  await ensureConfig();
  writeService();
  writeAppEntry();
  await stopHub();
  backupDatabase();
  await startHub();
  if (!(await waitHealthy(90))) fail(`Charon did not start. See: ${logsHint()}`);
  say(`Charon ${VERSION} is running.`);
  if (manager() === 'process') say('No service manager here: it stops with this system. `charon` starts it again.');
  if (open) await openHub();
}

async function status() {
  const up = await healthy();
  say(`Charon ${VERSION}  ${up ? 'running' : 'stopped'}`);
  if (up) say(`  ${base()}`);
  say(`  data     ${HOME}`);
  say(`  service  ${{ systemd: 'systemd (this user)', launchd: 'launchd (this user)', process: 'none, plain process' }[manager()]}`);
  if (!up) process.exitCode = 3;
}

export function releaseTarget(platform = process.platform, arch = process.arch) {
  const osName = { linux: 'linux', darwin: 'macos' }[platform];
  const cpu = { x64: 'x64', arm64: 'arm64' }[arch];
  return osName && cpu ? `${osName}-${cpu}` : null;
}

/** 1.10.0 > 1.9.2; a pre-release sorts before its release. */
export function isNewer(a, b) {
  const parse = (v) => { const [core, pre] = v.replace(/^v/, '').split('-'); return [...core.split('.').map(Number), pre ? 0 : 1]; };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

async function download(url, to) {
  if (url.startsWith('file://')) { fs.copyFileSync(fileURLToPath(url), to); return; }
  const r = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!r.ok) fail(`${url}: HTTP ${r.status}`);
  const { Readable } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(to));
}

export async function latestVersion() {
  const tmp = path.join(os.tmpdir(), `charon-version-${process.pid}`);
  try {
    await download(`${RELEASES}/latest/download/VERSION`, tmp);
    const v = fs.readFileSync(tmp, 'utf8').trim();
    return /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(v) ? v : fail('the latest release has no readable version');
  } finally { fs.rmSync(tmp, { force: true }); }
}

function pointCurrentAt(version) {
  const next = `${CURRENT}.new`;
  fs.rmSync(next, { force: true });
  fs.symlinkSync(path.join('versions', version), next);
  fs.renameSync(next, CURRENT);
}

const DB_FILES = ['', '-wal', '-shm'];
const BACKUP = path.join(HOME, 'data', 'before-update');

/** The database as this version leaves it (the hub is stopped). */
function backupDatabase() {
  fs.rmSync(BACKUP, { recursive: true, force: true });
  fs.mkdirSync(BACKUP, { mode: 0o700 });
  for (const s of DB_FILES) if (fs.existsSync(DB + s)) fs.copyFileSync(DB + s, path.join(BACKUP, `charon.db${s}`), fs.constants.COPYFILE_FICLONE);
}

function restoreDatabase() {
  for (const s of DB_FILES) {
    fs.rmSync(DB + s, { force: true });
    if (fs.existsSync(path.join(BACKUP, `charon.db${s}`))) fs.copyFileSync(path.join(BACKUP, `charon.db${s}`), DB + s);
  }
}

/** Download → check → unpack beside → stop → copy the database → switch →
 *  start. A version that does not come up is undone, database included. */
async function update(wanted) {
  const target = releaseTarget() ?? fail(`no release for ${process.platform} ${process.arch}`);
  const next = wanted ?? await latestVersion();
  if (!wanted && !isNewer(next, VERSION)) { say(`Charon ${VERSION} is up to date.`); return; }
  if (next === VERSION) { say(`Charon ${VERSION} is already installed.`); return; }
  const from = wanted ? `${RELEASES}/download/v${next}` : `${RELEASES}/latest/download`;
  const versions = path.join(HOME, 'versions');
  const work = fs.mkdtempSync(path.join(versions, '.update-'));
  try {
    const name = `charon-${target}.tar.gz`;
    say(`Downloading Charon ${next}…`);
    await download(`${from}/SHA256SUMS`, path.join(work, 'SHA256SUMS'));
    await download(`${from}/${name}`, path.join(work, name));
    const expected = fs.readFileSync(path.join(work, 'SHA256SUMS'), 'utf8').split('\n')
      .map((l) => l.trim().split(/\s+\*?/)).find(([, f]) => f === name)?.[0];
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(path.join(work, name))) hash.update(chunk);
    if (!expected || hash.digest('hex') !== expected) fail('the download does not match its checksum');
    const tar = run('tar', ['-xzf', path.join(work, name), '-C', work]);
    if (!tar.ok) fail(`cannot unpack the release: ${tar.out}`);
    const fresh = path.join(work, 'charon');
    const probe = run(path.join(fresh, 'bin', 'charon'), ['check']);
    if (!probe.ok || probe.out !== next) fail(`this release does not run here: ${probe.out}`);
    const dest = path.join(versions, next);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(fresh, dest);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }

  say('Restarting…');
  const previous = path.basename(fs.realpathSync(CURRENT));
  await stopHub();
  backupDatabase();
  pointCurrentAt(next);
  let problem = null;
  try { await startHub(); } catch (e) { problem = e.message; }
  if (problem || !(await waitHealthy(120))) {
    await stopHub();
    restoreDatabase();
    pointCurrentAt(previous);
    fs.rmSync(path.join(versions, next), { recursive: true, force: true });
    await startHub();
    const back = await waitHealthy(60);
    fail(`Charon ${next} did not start${problem ? ` (${problem})` : ''}. ${back ? `Version ${previous} is running again, nothing was lost.` : `See: ${logsHint()}`}`);
  }
  for (const v of fs.readdirSync(versions)) {
    if (v !== next && v !== previous) fs.rmSync(path.join(versions, v), { recursive: true, force: true });
  }
  say(`Charon ${next} is running.`);
}

async function uninstall({ purge }) {
  await stopHub();
  if (manager() === 'systemd') { systemctl('disable', UNIT); fs.rmSync(UNIT_FILE, { force: true }); systemctl('daemon-reload'); }
  fs.rmSync(PLIST, { force: true });
  const link = path.join(BIN_DIR, 'charon');
  try { if (fs.readlinkSync(link).startsWith(HOME)) fs.rmSync(link); } catch { /* not ours */ }
  fs.rmSync(path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications', 'charon.desktop'), { force: true });
  fs.rmSync(path.join(os.homedir(), 'Applications', 'Charon.app'), { recursive: true, force: true });
  if (WSL) {
    run('reg.exe', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'Charon', '/f'], { cwd: '/mnt/c' });
    run('powershell.exe', ['-NoProfile', '-Command',
      "Remove-Item -ErrorAction SilentlyContinue \"$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Charon.lnk\"; Remove-Item -Recurse -ErrorAction SilentlyContinue \"$env:LOCALAPPDATA\\Charon\""], { cwd: '/mnt/c' });
    try { process.kill(Number(fs.readFileSync(KEEP, 'utf8'))); } catch { /* none */ }
  }
  const instance = readEnv().CHARON_INSTANCE || '';
  const agentDir = path.join(os.homedir(), instance ? `.charon-${instance}` : '.charon');
  if (purge) {
    const agentUnit = instance ? `charon-agent-${instance}.service` : 'charon-agent.service';
    const agentLabel = `io.github.lomchat.charon.agent${instance ? `.${instance}` : ''}`;
    if (MAC) {
      run('launchctl', ['bootout', `${domain()}/${agentLabel}`]);
      fs.rmSync(path.join(os.homedir(), 'Library', 'LaunchAgents', `${agentLabel}.plist`), { force: true });
    } else {
      systemctl('disable', '--now', agentUnit);
      fs.rmSync(path.join(os.homedir(), '.config', 'systemd', 'user', agentUnit), { force: true });
    }
    // What the agent left running on purpose: this instance's, by its path.
    // They save their state on the way out: the folder goes after them.
    const theirs = `${agentDir.replace(/[.\\+*?[^\]$(){}|]/g, '\\$&')}/(charon-agent\\.pyz|runtimes/)`;
    run('pkill', ['-f', theirs]);
    for (let i = 0; i < 40 && run('pgrep', ['-f', theirs]).ok; i++) await sleep(250);
    run('pkill', ['-9', '-f', theirs]);
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(HOME, { recursive: true, force: true });
    say('Charon and its data are gone. Your projects and the Claude/Codex histories were not touched.');
    return;
  }
  fs.rmSync(CURRENT, { force: true });
  fs.rmSync(path.join(HOME, 'versions'), { recursive: true, force: true });
  say(`Charon is uninstalled. Your data is still in ${HOME}, and its agent in ${agentDir}:`);
  say('installing again picks them up. To remove them too: charon uninstall --purge, before uninstalling.');
}

const HELP = `charon            open Charon in your browser, signed in
charon status     is it running, and where
charon start | stop | restart | logs
charon link       a one-time sign-in link
charon password   the password, for your other devices
charon update     install the latest release
charon uninstall  remove it (--purge: with its data)`;

async function main([cmd = 'open', ...args]) {
  const flag = (f) => args.includes(f);
  switch (cmd) {
    case 'open': return openHub();
    case 'link': return openHub({ print: true });
    case 'run': return serve();
    case 'keep': return keep();
    case 'setup': return setup({ open: !flag('--no-open') });
    case 'status': return status();
    case 'start': await startHub(); return (await waitHealthy(60)) ? say(base()) : fail(`Charon did not start. See: ${logsHint()}`);
    case 'stop': await stopHub(); return say('Charon is stopped. Your sessions keep running.');
    case 'restart': await stopHub(); await startHub(); return (await waitHealthy(60)) ? say(base()) : fail(`Charon did not start. See: ${logsHint()}`);
    case 'logs': spawnSync('sh', ['-c', `${logsHint()} ${flag('-f') ? '-f' : ''}`], { stdio: 'inherit', env: userBus() }); return undefined;
    case 'password': return say(readEnv().MASTER_PASSWORD ?? fail('not set up'));
    case 'update': return update(args.find((a) => !a.startsWith('-'))?.replace(/^v/, ''));
    case 'uninstall': return uninstall({ purge: flag('--purge') });
    case 'check': require('better-sqlite3')(':memory:').close(); return say(VERSION);
    case 'version': case '--version': case '-v': return say(VERSION);
    case 'help': case '--help': case '-h': return say(HELP);
    default: return fail(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Fail ? e.message : e);
    process.exit(1);
  });
}

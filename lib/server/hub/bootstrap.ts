import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db, vps as vpsTable } from '@/lib/db';
import type { Vps } from '@/lib/db/schema';
import { sshExec, openSshSession, closeSshSession, type SshResult, type SshSession } from './sshExec';
import { parseVerifyOutput, isVenvPython } from './verifyParse';
import { isBackendEnabled } from './settings';
// Live mirror of the vps-row persists below (no cycle: sessionOps imports
// neither bootstrap nor agentUpdate).
import { emitGlobalVpsStatus } from '../agent/sessionOps';
import {
  AGENT_DIR_NAME,
  AGENT_DIR_TILDE,
  AGENT_DIR_HOME,
  AGENT_LOG_TILDE,
  AGENT_LOG_HOME,
  AGENT_LOG_SYSTEMD,
  AGENT_PKILL_PATTERN,
  AGENT_DIR_SYSTEMD,
  INSTANCE,
  MANAGED_PY_HOME,
  REMOTE_AGENT_PATH,
  SHARED_VENV_HOME,
  SHARED_VENV_PY_HOME,
  SHARED_VENV_PY_SYSTEMD,
  UNIT_NAME,
  agentHomeEnvPrefix,
  systemdEnvironmentLine,
} from '@/lib/server/agent/agentPaths.js';
import { isLocalMachine } from '@/lib/server/agent/machineTransport.js';
import { MANAGED_PYTHON_FN } from './managedPython';
import { macEnsureRunningScript, macRestartScript } from './macService';

/** The Mac the hub runs on (§14.139): launchd instead of systemd, and always
 *  Charon's own Python (the system `python3` is 3.9, or opens an Xcode dialog). */
const isMac = (vps: Vps) => isLocalMachine(vps) && process.platform === 'darwin';

// ── Event types (consumed by InstallSessionView via the ring buffer of
// installSession.ts) ────────────────────────────────────────────────────────
export type BootstrapPhase =
  | 'verify'             // python + SDK import
  | 'detect_os'
  | 'install_python'
  | 'install_sdk'        // claude-agent-sdk (Python lib for the agent)
  | 'install_codex'      // openai-codex (2nd backend — installed on EVERY VPS,
                         //   like the SDK; failure is loud but non-blocking)
  | 'install_grok'       // Grok Build CLI, when the backend is on
  | 'install_antigravity' // Google's `agy` binary (when Antigravity is on;
                         //   failure is loud but non-blocking)
  | 'install_claude_cli' // `claude` CLI (curl install.sh — for `claude login`)
  | 'install_agent'      // drops the .pyz
  | 'install_service'    // systemd-user unit (or fallback)
  | 'ping_agent'         // tests that the daemon responds
  | 'done';

export type BootstrapStatus = 'running' | 'ok' | 'error' | 'warn';

export type BootstrapEvent = {
  phase: BootstrapPhase;
  status: BootstrapStatus;
  detail?: string;
};

// ── Helpers OS ──────────────────────────────────────────────────────────────
const PY_CHAIN =
  'command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10';

// systemd's default TimeoutStopSec is 90s. A busy daemon can legitimately
// need most of it to close many provider sessions, so the update SSH command
// must outlive systemd instead of reporting a false failure at 20s while the
// remote restart is still completing.
const AGENT_RESTART_TIMEOUT_MS = 120_000;

// The agent and the SDK always run in a dedicated venv at ~/.charon/venv.
// Benefits: no conflict with system packages, works around PEP 668
// (Debian 12 / Ubuntu 23+ refuse `pip install --user` by default), and
// keeps the same python path across install, verify, ping and systemd.
//
// DELIBERATELY NOT NAMESPACED per instance (§14.70): every hub co-tenanting a
// host shares this venv, so an SDK/codex upgrade from either one benefits
// both — which is the whole point of letting them share a VPS. Only the
// agent's own state (socket, state.json, events/, shells/, the pyz and the
// unit) is per-instance.
const VENV_DIR = SHARED_VENV_HOME;
const VENV_PY = SHARED_VENV_PY_HOME;
// Bash snippet that resolves the right python: venv if it exists, then the one
// Charon had to bring (managedPython.ts), otherwise the best system python.
// Used everywhere we have to invoke python on the VPS.
const PY_LOOKUP_VENV_OR_SYSTEM =
  `if [ -x ${VENV_PY} ]; then echo ${VENV_PY}; ` +
  `elif [ -x ${MANAGED_PY_HOME} ]; then echo ${MANAGED_PY_HOME}; ` +
  `elif [ "$(uname -s)" = Darwin ]; then :; ` +
  `else command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10 || command -v python3; fi`;

type OsInfo = { id: string; versionId: string; pkgMgr: 'apt' | 'dnf' | 'yum' | 'apk' | 'pacman' | 'unknown' };

function parseOsRelease(content: string): OsInfo {
  const map: Record<string, string> = {};
  for (const l of content.split('\n')) {
    const m = l.match(/^([A-Z_]+)=(.*)$/);
    if (m) map[m[1].toLowerCase()] = m[2].replace(/^"(.*)"$/, '$1');
  }
  const id = (map.id ?? 'unknown').toLowerCase();
  const versionId = map.version_id ?? '';
  let pkgMgr: OsInfo['pkgMgr'] = 'unknown';
  if (['ubuntu', 'debian', 'pop', 'linuxmint', 'raspbian'].includes(id)) pkgMgr = 'apt';
  else if (['rhel', 'centos', 'rocky', 'almalinux', 'fedora', 'amzn'].includes(id)) pkgMgr = 'dnf';
  else if (id === 'alpine') pkgMgr = 'apk';
  else if (['arch', 'manjaro', 'endeavouros'].includes(id)) pkgMgr = 'pacman';
  return { id, versionId, pkgMgr };
}

function pythonInstallCmd(os: OsInfo): string | null {
  switch (os.pkgMgr) {
    case 'apt':
      // Ubuntu 22.04+ / Debian 12+ have python3 ≥ 3.10
      return 'export DEBIAN_FRONTEND=noninteractive; apt-get update -y && apt-get install -y python3 python3-pip python3-venv';
    case 'dnf':
    case 'yum': {
      const cmd = os.pkgMgr === 'dnf' ? 'dnf' : 'yum';
      return `${cmd} install -y python3.11 python3.11-pip 2>/dev/null || ${cmd} install -y python3.10 python3.10-pip 2>/dev/null || ${cmd} install -y python3 python3-pip`;
    }
    case 'apk': return 'apk add --no-cache python3 py3-pip';
    case 'pacman': return 'pacman -Sy --noconfirm python python-pip';
    default: return null;
  }
}

// ── SSH error detection helpers ─────────────────────────────────────────────
// An SSH error (connection refused, timeout, auth, unknown host) is fatal
// for the bootstrap: no point continuing to the next phases, they'll all
// fail the same way while eating several minutes of timeout. We detect
// early and abort cleanly with a useful message.
//
// Patterns observed in practice (captured from `ssh` stderr):
//   - "ssh: connect to host X port Y: Connection timed out"
//   - "ssh: connect to host X port Y: Connection refused"
//   - "ssh: connect to host X port Y: No route to host"
//   - "ssh: connect to host X port Y: Network is unreachable"
//   - "Host key verification failed."
//   - "Permission denied (publickey)" / "Permission denied (publickey,password)"
//   - "kex_exchange_identification: read: Connection reset by peer"
//   - "[timeout]" — injected by sshExec when the hard timeout fires
//
// SSH exit code 255 = connection error (different from the exit code of
// the remote program). We use it as an additional signal.
function detectSshFailure(r: SshResult): string | null {
  const blob = (r.stderr + '\n' + r.stdout);
  // Hard timeout of sshExec itself
  if (blob.includes('[timeout]')) return 'timeout: the command did not finish in time';
  // Classic SSH errors (prefix `ssh:` or known patterns)
  const patterns: [RegExp, (m: RegExpMatchArray) => string][] = [
    [/ssh: connect to host \S+ port \d+: (.+)/i, (m) => `SSH: ${m[1]}`],
    [/Host key verification failed/i, () => 'SSH: host key verification failed (host key changed or unknown?)'],
    [/Permission denied \(([^)]+)\)/i, (m) => `SSH: permission denied (${m[1]}) — invalid key or user`],
    [/kex_exchange_identification:.*Connection reset by peer/i, () => 'SSH: connection closed by peer during handshake (rate-limit? firewall?)'],
    [/Could not resolve hostname/i, () => 'SSH: hostname not found (DNS?)'],
  ];
  for (const [re, fmt] of patterns) {
    const m = blob.match(re);
    if (m) return fmt(m);
  }
  // Fallback: exit code 255 with no identified output = SSH crashed somewhere
  if (r.code === 255 && !r.stdout.trim()) {
    return `SSH failed (exit 255)${r.stderr.trim() ? `: ${r.stderr.trim().slice(-160)}` : ''}`;
  }
  return null;
}

// ── Python+SDK verification ─────────────────────────────────────────────────
// The output parsing + the venv-path test live in `verifyParse.ts` (plain,
// db-free module → unit-tested by `tests/bootstrapVerify.test.ts`). Read the
// header there before touching them: a naive marker grep silently reported a
// crashing python as a healthy SDK (§14.67).
async function tryVerify(vps: Vps, session?: SshSession): Promise<{ ok: boolean; sdk?: string; py?: string; reason: 'no_py' | 'no_sdk' | 'ok' | 'other' | 'ssh'; raw: string; sshError?: string }> {
  // Use the venv if it exists, otherwise the system python. If we fall on
  // a system python without the SDK, we signal 'no_sdk' → bootstrap will
  // create the venv + install in it. This way the verify no longer depends
  // on whether pip --user landed in the right spot.
  const cmd =
    `PY=$(${PY_LOOKUP_VENV_OR_SYSTEM}); ` +
    `if [ -z "$PY" ]; then echo "NO_PY"; exit 10; fi; ` +
    `echo "PY=$PY"; ` +
    `"$PY" -c 'import claude_agent_sdk; print("SDK=" + str(claude_agent_sdk.__version__))' 2>&1`;
  const r = await sshExec(vps, cmd, { timeoutMs: 12_000, session });
  // SSH detection BEFORE any other analysis: if the connection failed, we
  // have nothing useful in stdout/stderr, must abort.
  const sshErr = detectSshFailure(r);
  if (sshErr) return { ok: false, reason: 'ssh', raw: (r.stdout + r.stderr).trim(), sshError: sshErr };
  const out = (r.stdout + r.stderr).trim();
  return { ...parseVerifyOutput(out, r.ok), raw: out };
}

// ── Agent: deployment ───────────────────────────────────────────────────────
const AGENT_PYZ_PATH = path.join(process.cwd(), 'agent/dist/charon-agent.pyz');

function readAgentB64(): string {
  const buf = fs.readFileSync(AGENT_PYZ_PATH);
  return buf.toString('base64');
}

export async function installAgentPyz(vps: Vps, session?: SshSession): Promise<{ ok: boolean; detail: string }> {
  let b64: string;
  try {
    b64 = readAgentB64();
  } catch (e: any) {
    return { ok: false, detail: `cannot read local pyz: ${e?.message ?? e}` };
  }
  // Pipe the base64 via stdin to avoid bloating the command line (fails
  // if the command > ARG_MAX, which happens for a multi-MB blob).
  // Every path is instance-scoped (§14.70): a co-tenant hub's pyz lives in its
  // own `~/.charon-<instance>/` and must never be overwritten by ours — the
  // two hubs can legitimately run different Charon commits, and a shared pyz
  // is what turns that into a 30-minute rollback war.
  const remoteCmd =
    `mkdir -p ${AGENT_DIR_TILDE} && ` +
    `base64 -d > ${REMOTE_AGENT_PATH}.new && ` +
    `mv ${REMOTE_AGENT_PATH}.new ${REMOTE_AGENT_PATH} && ` +
    `chmod +x ${REMOTE_AGENT_PATH} && ` +
    'echo OK';
  const r = await sshExec(vps, remoteCmd, { stdin: b64, timeoutMs: 60_000, session });
  if (!r.ok || !r.stdout.includes('OK')) {
    return { ok: false, detail: (r.stderr.slice(-300) || r.stdout.slice(-300) || `exit ${r.code}`) };
  }
  return { ok: true, detail: REMOTE_AGENT_PATH };
}

// ── systemd-user service (with nohup fallback) ──────────────────────────────
// The agent runs via the python from the venv ~/.charon/venv where we
// installed the SDK. Fallback: if for some reason the venv doesn't exist
// (shouldn't happen after bootstrap), we fall back to the best system python.
//
// Instance-aware (§14.70): the unit NAME, the pyz path and the log path are
// namespaced, and a namespaced instance gains an `Environment=` line pointing
// the agent at its own state dir — that single env var is what relocates
// state.json, agent.sock, events/ and shells/ agent-side (no Python change
// needed). The venv path stays `%h/.charon/venv` because it is shared.
//
// For the DEFAULT instance every line below is byte-identical to the
// pre-instance unit (`systemdEnvironmentLine()` returns ''), so redeploying
// this to an existing fleet rewrites the exact same file — pinned by
// tests/agentPaths.test.ts.
//
// `OOMPolicy=continue` (§14.113): everything a session launches lives in this
// unit's cgroup, and systemd's default (`stop`) answers the kernel OOM-killing
// ANY of those processes by stopping the whole unit — one runaway tool job
// killed the daemon once per victim. systemd < 243 ignores the key.
const SYSTEMD_UNIT = `[Unit]
Description=Charon Agent${INSTANCE ? ` (${INSTANCE})` : ''}
After=default.target

[Service]
${systemdEnvironmentLine()}ExecStart=/bin/sh -c 'PY=${SHARED_VENV_PY_SYSTEMD}; [ -x "$PY" ] || PY=$(command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10 || echo python3); exec "$PY" ${AGENT_DIR_SYSTEMD}/charon-agent.pyz'
Restart=always
RestartSec=2
KillMode=process
OOMPolicy=continue
StandardOutput=append:${AGENT_LOG_SYSTEMD}
StandardError=append:${AGENT_LOG_SYSTEMD}

[Install]
WantedBy=default.target
`;

// Since agent 0.72.0 a daemon REFUSES to start while another one still owns
// the socket (§14.97) — the fix for two daemons on one state.json. systemd's
// `restart` is synchronous (old stops, then new starts), but these nohup
// fallback paths have no supervisor to retry for them, so wait for the old
// process to actually be gone instead of guessing a sleep. Bounded at ~5s:
// a daemon that will not die is a problem the next ping must report, not one
// to hang the install on.
const WAIT_FOR_AGENT_EXIT = [
  'for _i in 1 2 3 4 5 6 7 8 9 10; do',
  `  pgrep -f '${AGENT_PKILL_PATTERN}' >/dev/null 2>&1 || break`,
  '  sleep 0.5',
  'done',
].join('\n');

async function installAgentService(vps: Vps, session?: SshSession): Promise<{ ok: boolean; mode: 'systemd' | 'launchd' | 'nohup'; detail: string }> {
  if (isMac(vps)) {
    const r = await sshExec(vps, macRestartScript(), { timeoutMs: AGENT_RESTART_TIMEOUT_MS, session });
    const ok = r.ok && r.stdout.includes('OK_LAUNCHD');
    return { ok, mode: 'launchd', detail: ok ? 'LaunchAgent running' : (r.stderr || r.stdout).slice(-300).trim() };
  }
  // Try systemd-user: drop the unit, enable-linger, daemon-reload, restart.
  // IMPORTANT: on a fresh VPS where the user (often root) has NEVER had
  // an interactive session, the systemd user manager is not started and
  // the user dbus bus (/run/user/$UID/bus) doesn't exist. `systemctl --user`
  // then fails with "Failed to connect to bus: No such file or directory".
  // enable-linger alone is not enough: it takes effect at the next login OR
  // starts the manager if invoked AFTER. We force explicit startup via
  // `systemctl start user@$UID` (as root via sudo if needed).
  const unitB64 = Buffer.from(SYSTEMD_UNIT, 'utf8').toString('base64');
  const systemdScript = [
    // Create the dir
    'mkdir -p ~/.config/systemd/user',
    // Drop the unit (base64 decode from stdin to avoid heredocs)
    `echo '${unitB64}' | base64 -d > ~/.config/systemd/user/${UNIT_NAME}`,
    // Enable linger (survives after logout). Try without sudo first, then with silent sudo.
    'loginctl enable-linger "$(whoami)" 2>/dev/null || sudo -n loginctl enable-linger "$(whoami)" 2>/dev/null || true',
    // EXPLICITLY start the user manager if not already active. This is what
    // creates /run/user/$UID/bus that `systemctl --user` will contact.
    // Without this, "Failed to connect to bus" on any fresh VPS.
    'systemctl start user@$(id -u).service 2>/dev/null || sudo -n systemctl start user@$(id -u).service 2>/dev/null || true',
    // Small delay to let the bus open
    'sleep 0.5',
    // Make sure XDG_RUNTIME_DIR is available (usually created automatically)
    'export XDG_RUNTIME_DIR=/run/user/$(id -u)',
    // Ask systemctl --user
    'systemctl --user daemon-reload',
    `systemctl --user enable ${UNIT_NAME}`,
    `systemctl --user restart ${UNIT_NAME}`,
    'sleep 1',
    `systemctl --user is-active ${UNIT_NAME}`,
  ].join(' && ');
  const r = await sshExec(vps, systemdScript, { timeoutMs: 30_000, session });
  if (r.ok && r.stdout.trim().endsWith('active')) {
    return { ok: true, mode: 'systemd', detail: 'systemd-user active' };
  }

  // Nohup fallback: kill any running instance, relaunch via crontab @reboot.
  // Same as the systemd unit: use the venv if it exists, otherwise the
  // system python 3.10+.
  //
  // CHANGES vs the previous (broken) version:
  //  1. Join with '\n' instead of '; ' — otherwise the final `&` of nohup
  //     followed by the `;` of the join produces `&;` which is a bash
  //     syntax error.
  //  2. The crontab line is base64-encoded then decoded on the VPS side,
  //     rather than attempted with embedded \'...\' — bash does NOT support
  //     escaping a single quote inside a single-quoted string; you have to
  //     either close/reopen ('\''), or (simpler) avoid the question.
  const PY_LOOKUP = `$(if [ -x ${SHARED_VENV_PY_HOME} ]; then echo ${SHARED_VENV_PY_HOME}; else command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10 || echo python3; fi)`;
  const cronLine = `@reboot sh -c 'exec ${agentHomeEnvPrefix('home')}${PY_LOOKUP} ${REMOTE_AGENT_PATH}' >> ${AGENT_LOG_TILDE} 2>&1 &`;
  const cronLineB64 = Buffer.from(cronLine, 'utf8').toString('base64');
  const fallbackScript = [
    // Kill any running DAEMON instance (if we're replacing the binary).
    // TWO anchors, both load-bearing (§14.70, see agentPaths.js):
    //  - the leading `/<dir>/` keeps us off a CO-TENANT hub's daemon; the old
    //    unscoped `charon-agent.pyz$` matched every instance on the host, so
    //    installing one hub's agent tore down the other's live sessions;
    //  - the trailing `$` spares the shell HOLDERS, whose cmdline continues
    //    past the pyz — they are exactly what must survive a restart (§14.44).
    `pkill -f '${AGENT_PKILL_PATTERN}' || true`,
    WAIT_FOR_AGENT_EXIT,
    // Launch the daemon in the background, detached. The final `&` is
    // followed by a newline (join('\n')), so no broken `&;`.
    `nohup setsid sh -c 'exec ${agentHomeEnvPrefix('home')}${PY_LOOKUP} ${REMOTE_AGENT_PATH}' >> ${AGENT_LOG_TILDE} 2>&1 < /dev/null &`,
    "sleep 1",
    // Make sure there's a @reboot in crontab. The cron line is sent as
    // base64 to avoid any quoting hell (the single-quotes of the inner
    // `sh -c '...'` wouldn't survive an echo inside another single-quoted
    // string).
    //
    // The `grep -v` that de-dupes our own line is scoped to THIS instance's
    // pyz path: the old unscoped `grep -v 'charon-agent.pyz'` stripped every
    // charon line from the crontab, so a co-tenant hub lost its @reboot entry
    // (silently — until the VPS rebooted and its agent never came back).
    `(crontab -l 2>/dev/null | grep -v '${AGENT_DIR_NAME}/charon-agent.pyz'; echo '${cronLineB64}' | base64 -d) | crontab -`,
    "echo OK_NOHUP",
  ].join('\n');
  const r2 = await sshExec(vps, fallbackScript, { timeoutMs: 15_000, session });
  if (r2.ok && r2.stdout.includes('OK_NOHUP')) {
    const why = (r.stderr.slice(-200) || r.stdout.slice(-200) || 'systemd-user unavailable').trim();
    return { ok: true, mode: 'nohup', detail: `nohup+crontab fallback (systemd: ${why})` };
  }
  return { ok: false, mode: 'nohup', detail: `systemd: ${r.stderr.slice(-200) || r.stdout.slice(-200)} | nohup: ${r2.stderr.slice(-200)}` };
}

type PingResult = Awaited<ReturnType<typeof pingAgent>>;

/** `--connect`'s own verdicts while a daemon (re)starts: its socket is not
 *  there yet (exit 2), or is there with nobody accepting yet (exit 3). Same
 *  set as AgentClient's `isSocketAbsent`. */
const SOCKET_ABSENT = /daemon not started|socket .*not found|charon-agent: connect failed/i;

/**
 * Ping until the daemon answers, waiting ONLY while its socket is merely
 * absent: a freshly installed or restarted daemon can take seconds to open it
 * (first imports of the provider SDKs), and a one-shot ping reported a working
 * install as failed. Any other failure answers at once; a daemon that never
 * comes up fails when `budgetMs` runs out. `ping`/`sleep` are test seams.
 */
export async function pingUntilUp(
  ping: () => Promise<PingResult>,
  opts: { budgetMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<PingResult> {
  const budgetMs = opts.budgetMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + budgetMs;
  let delay = 1_000;
  for (;;) {
    const r = await ping();
    if (r.ok || !SOCKET_ABSENT.test(r.detail) || now() + delay > deadline) return r;
    await sleep(delay);
    delay = Math.min(delay * 2, 4_000);
  }
}

export async function pingAgentUntilUp(vps: Vps, session?: SshSession): Promise<PingResult> {
  return pingUntilUp(() => pingAgent(vps, session));
}

export async function pingAgent(
  vps: Vps,
  session?: SshSession,
): Promise<{
  ok: boolean;
  version?: string;
  pyzSha?: string;
  // Codex (OpenAI) availability from hello (agent ≥0.15.0; absent on older
  // agents → left undefined so callers never null-clobber, §14.53).
  codexAvailable?: boolean;
  codexSdkVersion?: string;
  codexCliVersion?: string;
  grokAvailable?: boolean;
  grokVersion?: string;
  antigravityAvailable?: boolean;
  antigravityVersion?: string;
  detail: string;
}> {
  // Give the daemon a bit of time to start
  await new Promise((r) => setTimeout(r, 800));
  // Same: venv if it exists, otherwise system python ≥ 3.10
  const PY = `$(${PY_LOOKUP_VENV_OR_SYSTEM})`;
  const r = await sshExec(
    vps,
    `printf '{"id":1,"method":"ping"}\\n{"id":2,"method":"hello"}\\n' | ${agentHomeEnvPrefix('home')}${PY} ${REMOTE_AGENT_PATH} --connect`,
    { timeoutMs: 8_000, session },
  );
  if (!r.ok) {
    return { ok: false, detail: r.stderr.slice(-300) || `exit ${r.code}` };
  }
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  let version: string | undefined;
  let pyzSha: string | undefined;
  let codexAvailable: boolean | undefined;
  let codexSdkVersion: string | undefined;
  let codexCliVersion: string | undefined;
  let grokAvailable: boolean | undefined;
  let grokVersion: string | undefined;
  let antigravityAvailable: boolean | undefined;
  let antigravityVersion: string | undefined;
  let pingOk = false;
  for (const l of lines) {
    try {
      const msg = JSON.parse(l);
      if (msg?.result?.pong) pingOk = true;
      if (typeof msg?.result?.agent_version === 'string') version = msg.result.agent_version;
      if (typeof msg?.result?.agent_pyz_sha === 'string') pyzSha = msg.result.agent_pyz_sha;
      // Codex hello keys (agent ≥0.15.0). Guard on typeof so an old-agent
      // hello (keys absent) leaves them undefined → no null-clobber.
      if (typeof msg?.result?.codex_available === 'boolean') codexAvailable = msg.result.codex_available;
      if (typeof msg?.result?.codex_sdk_version === 'string') codexSdkVersion = msg.result.codex_sdk_version;
      if (typeof msg?.result?.codex_cli_version === 'string') codexCliVersion = msg.result.codex_cli_version;
      // Grok hello keys (§14.103). Same typeof guard, same reason.
      if (typeof msg?.result?.grok_available === 'boolean') grokAvailable = msg.result.grok_available;
      if (typeof msg?.result?.grok_version === 'string') grokVersion = msg.result.grok_version;
      if (typeof msg?.result?.antigravity_available === 'boolean') antigravityAvailable = msg.result.antigravity_available;
      if (typeof msg?.result?.antigravity_version === 'string') antigravityVersion = msg.result.antigravity_version;
    } catch {}
  }
  if (!pingOk) return { ok: false, detail: 'no pong response: ' + r.stdout.slice(-300) };
  const codexNote = codexAvailable ? ` · codex ${codexSdkVersion ?? 'on'}` : '';
  const grokNote = grokAvailable ? ` · grok ${grokVersion ?? 'on'}` : '';
  const agyNote = antigravityAvailable ? ` · agy ${antigravityVersion ?? 'on'}` : '';
  return {
    ok: true,
    version,
    pyzSha,
    codexAvailable,
    codexSdkVersion,
    codexCliVersion,
    grokAvailable,
    grokVersion,
    antigravityAvailable,
    antigravityVersion,
    detail: `agent ${version ?? '?'}${pyzSha ? ` (${pyzSha})` : ''}${codexNote}${grokNote}${agyNote}`,
  };
}

// ── Ensure the latest claude-agent-sdk in the VPS venv ─────────────────────
// The SHARED core of the bootstrap `install_sdk` phase and of the unified
// update flow (updateVpsAgent / auto-update tick). Creates/heals the venv
// (PEP 668, ensurepip retry — full commentary inline below) then
// `pip install --upgrade claude-agent-sdk Pillow` and import-checks both. The command
// is idempotent and safe on a VPS whose agent is RUNNING (pip swaps
// site-packages atomically enough; the process keeps its in-memory copy
// until the restart that follows in every calling flow). On a VPS without a
// venv (legacy install with the SDK in the system python), this
// NORMALIZES it: the venv gets created here and the systemd ExecStart, which
// prefers the venv python, picks it up at the next restart.
//
// Success is measured ONLY by the `[install_sdk] OK version=X.Y.Z` marker
// printed by the post-install import check (the same marker the bootstrap
// phase greps). Never throws; ssh transport failures are reported apart so
// the bootstrap generator can keep its distinct error path.
export type EnsureSdkResult = {
  ok: boolean;
  sdkVersion?: string;
  // Human tail of the failing output (pip/venv error) when ok=false.
  error?: string;
  // Set when the failure is the SSH transport itself (detectSshFailure) —
  // the command may not have run at all.
  sshError?: string | null;
};

/** python -c: exits 0 on a version the SDKs and the agent accept. */
const PY_OK = 'import sys; sys.exit(sys.version_info < (3, 10))';

// NOTE: keep this in sync with the bootstrap phase expectations — the
// `[install_sdk]` log prefix and OK marker are load-bearing (grepped here
// AND surfaced in the install SSE console).
const INSTALL_SDK_CMD = [
  `set -o pipefail`,
  MANAGED_PYTHON_FN,
  `[ "$(uname -s)" != Darwin ] || charon_managed_python || exit 10`,
  `if [ -x ${MANAGED_PY_HOME} ]; then BASE=${MANAGED_PY_HOME}; else BASE=$(${PY_CHAIN} || command -v python3); fi`,
  // None, or one the SDKs refuse (RHEL 9's python3 is 3.9).
  `if [ -z "$BASE" ] || ! "$BASE" -c '${PY_OK}' 2>/dev/null; then`,
  `  if charon_managed_python; then BASE=${MANAGED_PY_HOME}; else echo "NO_PY"; exit 10; fi`,
  `fi`,
  `echo "[install_sdk] base python = $BASE"`,
  // Major.minor of the python in use (e.g. "3.12"). Used to request
  // the right versioned package from apt/dnf.
  `PY_VER=$("$BASE" -c 'import sys; print("{}.{}".format(*sys.version_info[:2]))' 2>/dev/null || echo "")`,
  `echo "[install_sdk] python version = $PY_VER"`,
  // ── venv health check ──────────────────────────────────────────
  // The naive check `[ ! -x ${VENV_PY} ]` is NOT enough: on
  // Debian/Ubuntu when the `python$VER-venv` OS package is missing,
  // `python -m venv` partially creates the directory (the bin/python
  // symlink IS dropped) but `ensurepip` fails, leaving pip
  // uninstalled. So bin/python exists & is executable, but
  // `python -m pip` crashes with "No module named pip". Subsequent
  // runs would skip the auto-install entirely (binary exists → block
  // skipped) and fail straight away on `pip install`.
  //
  // Real test: does `python -m pip --version` work in the venv? If
  // not, the venv is broken — we wipe it, install the OS package,
  // and recreate from scratch.
  `VENV_OK=0`,
  `if [ -x ${VENV_PY} ] && ${VENV_PY} -c '${PY_OK}' && ${VENV_PY} -m pip --version >/dev/null 2>&1; then`,
  `  VENV_OK=1`,
  `  echo "[install_sdk] venv healthy (pip available)"`,
  `fi`,
  `if [ "$VENV_OK" != "1" ]; then`,
  `  if [ -d ${VENV_DIR} ]; then`,
  `    echo "[install_sdk] venv broken or missing pip — wipe and recreate"`,
  `    rm -rf ${VENV_DIR}`,
  `  fi`,
  `  echo "[install_sdk] creating venv ${VENV_DIR}"`,
  // Capture the venv log so we can grep on it if it fails.
  // `|| true` to not kill the script via pipefail/set-e.
  `  VENV_LOG=$("$BASE" -m venv ${VENV_DIR} 2>&1 || true)`,
  `  echo "$VENV_LOG" | tail -20`,
  // Re-check health: pip must work, not just bin/python exist.
  `  VENV_HEALTHY=0`,
  `  if [ -x ${VENV_PY} ] && ${VENV_PY} -m pip --version >/dev/null 2>&1; then VENV_HEALTHY=1; fi`,
  // Auto-install the OS venv package if it's still broken AND the
  // symptom matches ("ensurepip is not available" OR pip missing
  // after bin/python exists — both point to the same root cause).
  `  if [ "$VENV_HEALTHY" != "1" ] && \\`,
  `     ( echo "$VENV_LOG" | grep -qE 'ensurepip is not available|No module named ensurepip' \\`,
  `       || ( [ -x ${VENV_PY} ] && ! ${VENV_PY} -m pip --version >/dev/null 2>&1 ) ); then`,
  `    echo "[install_sdk] venv module missing — auto-install OS package (python$PY_VER-venv or python3-venv)"`,
  `    if command -v apt-get >/dev/null 2>&1; then`,
  `      export DEBIAN_FRONTEND=noninteractive`,
  `      (apt-get update -y >/dev/null 2>&1 || sudo -n apt-get update -y >/dev/null 2>&1 || true)`,
  // Try python$VER-venv first (versioned, more accurate on
  // Ubuntu 24.04 which ships python3.12 separate from the python3
  // meta), then python3-venv (meta). Without/with sudo -n. tail -15
  // per attempt.
  `      (apt-get install -y "python$PY_VER-venv" 2>&1 \\`,
  `        || sudo -n apt-get install -y "python$PY_VER-venv" 2>&1 \\`,
  `        || apt-get install -y python3-venv 2>&1 \\`,
  `        || sudo -n apt-get install -y python3-venv 2>&1) | tail -15`,
  `    elif command -v dnf >/dev/null 2>&1; then`,
  // On Fedora/RHEL the venv module is in the python3 package itself.
  // But we cover the case where a side-by-side version (python3.11)
  // was installed without its sub-package. Best-effort.
  `      (dnf install -y "python$PY_VER" 2>&1 || sudo -n dnf install -y "python$PY_VER" 2>&1) | tail -15`,
  `    else`,
  `      echo "[install_sdk] no apt/dnf package manager detected — manual install required"`,
  `    fi`,
  // After installing the OS package, wipe any broken half-venv and
  // recreate from scratch. A partial venv left over from the
  // ensurepip failure won't self-heal — we need a fresh one.
  `    echo "[install_sdk] wipe partial venv and retry creation"`,
  `    rm -rf ${VENV_DIR}`,
  `    "$BASE" -m venv ${VENV_DIR} 2>&1 | tail -20 || true`,
  `  fi`,
  // Still broken: this python cannot make a venv and we may not install what
  // it lacks (no root, no sudo). Bring our own rather than give up.
  `  if [ ! -x ${VENV_PY} ] || ! ${VENV_PY} -m pip --version >/dev/null 2>&1; then`,
  `    if charon_managed_python; then`,
  `      BASE=${MANAGED_PY_HOME}`,
  `      rm -rf ${VENV_DIR}`,
  `      "$BASE" -m venv ${VENV_DIR} 2>&1 | tail -20 || true`,
  `    fi`,
  `  fi`,
  // Final health gate: bin/python AND pip must both work.
  `  if [ ! -x ${VENV_PY} ] || ! ${VENV_PY} -m pip --version >/dev/null 2>&1; then`,
  `    echo "[install_sdk] venv creation failed — install python$PY_VER-venv (apt) or python3-venv manually"`,
  `    exit 11`,
  `  fi`,
  `fi`,
  // Upgrade pip inside the venv to avoid warnings/edge-cases.
  `${VENV_PY} -m pip install --quiet --upgrade pip wheel setuptools 2>&1`,
  // Install the SDK. ⚠ NOT piped into `tail`: tail holds everything until
  // EOF, which is exactly the minute of silence the install console is
  // trying to fill (the hub tails the buffered result itself for the error
  // detail). Same reason on the line above.
  // ⚠ `|| exit 13`: there is no `set -e` here, so a FAILING pip used to fall
  // through to the import check below — which happily validates the version
  // ALREADY installed and prints the OK marker. Exit 0, marker matched, no
  // warning: a refused upgrade reported as a successful one, and the badge
  // relights next tick with nothing saying why.
  // Pillow is a lazy codec for oversized endpoint image histories. Keep it
  // beside the SDKs; the zipapp and ordinary agent operations stay stdlib-only.
  `${VENV_PY} -m pip install --upgrade claude-agent-sdk Pillow 2>&1 || exit 13`,
  // Post-import check: the ONLY real proof that it works.
  `${VENV_PY} -c 'import claude_agent_sdk; from PIL import Image; print("[install_sdk] OK version=" + str(claude_agent_sdk.__version__))'`,
].join('\n');

// 300s: pip alone is usually <1min, but the command can escalate to an
// apt-get update + install python$VER-venv when the venv module is missing.
const INSTALL_SDK_TIMEOUT_MS = 300_000;

export async function ensureSdkLatest(
  vps: Vps, session?: SshSession, onData?: (chunk: string) => void,
): Promise<EnsureSdkResult> {
  const own = session ?? openSshSession(vps);
  try {
    const r = await sshExec(vps, INSTALL_SDK_CMD, { timeoutMs: INSTALL_SDK_TIMEOUT_MS, session: own, onData });
    const sshErr = detectSshFailure(r);
    if (sshErr) return { ok: false, error: sshErr, sshError: sshErr };
    const out = r.stdout + r.stderr;
    const m = out.match(/\[install_sdk\] OK version=(\S+)/);
    if (!r.ok || !m) return { ok: false, error: (out.slice(-600) || `exit ${r.code}`).trim() };
    return { ok: true, sdkVersion: m[1] };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    if (!session) await closeSshSession(own);
  }
}

// ── Ensure the latest `openai-codex` in the VPS venv (OPTIONAL, warn-only) ──
// Codex is a SECOND agent backend (OpenAI). It installs into the SAME
// ~/.charon/venv as claude-agent-sdk. The Python package's bundled CLI can
// lag the standalone release, so we also install its native npm artifact below
// the shared venv and the agent selects it through CodexConfig.codex_bin. The
// artifact is downloaded with Python so minimal VPSes need neither Node nor
// npm. Because
// PEP 668 is already sidestepped by using the venv (never
// `pip --user`) and the venv is created/healed by ensureSdkLatest — which
// ALWAYS runs first in every calling flow (bootstrap install_sdk phase +
// updateVpsAgent) — this step only needs a healthy venv; it does NOT
// re-implement the ensurepip/venv-heal dance. If the venv is somehow not
// ready we return a clear non-fatal error (callers treat codex as optional:
// a failure NEVER aborts the bootstrap/update — the VPS just reports
// codex_available=false in hello).
//
// Success = the `[install_codex] OK version=` marker printed by the
// post-install `import openai_codex` check (mirrors ensureSdkLatest).
const INSTALL_CODEX_NATIVE_PY = Buffer.from(String.raw`
import json
import os
import platform
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

root = Path(sys.argv[1]).expanduser()
machine = platform.machine().lower()
targets = {
    "x86_64": ("linux-x64", "x86_64-unknown-linux-musl"),
    "amd64": ("linux-x64", "x86_64-unknown-linux-musl"),
    "aarch64": ("linux-arm64", "aarch64-unknown-linux-musl"),
    "arm64": ("linux-arm64", "aarch64-unknown-linux-musl"),
}
if sys.platform == "darwin":
    targets = {
        "arm64": ("darwin-arm64", "aarch64-apple-darwin"),
        "x86_64": ("darwin-x64", "x86_64-apple-darwin"),
    }
if sys.platform not in ("linux", "darwin") or machine not in targets:
    raise RuntimeError("unsupported Codex CLI platform: %s/%s" % (sys.platform, machine))
suffix, triple = targets[machine]

def read_json(url):
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "charon-agent"})
    with urllib.request.urlopen(req, timeout=45) as response:
        return json.load(response)

latest = read_json("https://registry.npmjs.org/@openai%2Fcodex/latest")
version = str(latest.get("version") or "")
if not re.fullmatch(r"[0-9]+(?:\.[0-9A-Za-z]+)*", version):
    raise RuntimeError("invalid Codex CLI version from registry")
release = version + "-" + suffix
meta = read_json("https://registry.npmjs.org/@openai%2Fcodex/" + urllib.parse.quote(release, safe=""))
tarball = str((meta.get("dist") or {}).get("tarball") or "")
parsed = urllib.parse.urlparse(tarball)
if parsed.scheme != "https" or parsed.hostname != "registry.npmjs.org":
    raise RuntimeError("unexpected Codex CLI tarball host")

root.mkdir(parents=True, exist_ok=True)
archive_fd, archive_name = tempfile.mkstemp(prefix="codex-", suffix=".tgz", dir=root)
os.close(archive_fd)
stage = root / (".install-" + str(os.getpid()))
try:
    req = urllib.request.Request(tarball, headers={"User-Agent": "charon-agent"})
    with urllib.request.urlopen(req, timeout=120) as response, open(archive_name, "wb") as output:
        shutil.copyfileobj(response, output, length=1024 * 1024)
    prefix = "package/vendor/%s/" % triple
    stage.mkdir()
    installed = []
    total_size = 0
    with tarfile.open(archive_name, "r:gz") as bundle:
        for member in bundle.getmembers():
            if not member.isfile() or not member.name.startswith(prefix):
                continue
            relative = Path(member.name[len(prefix):])
            # Never trust paths from an archive, even one whose registry host
            # was pinned above. Empty, absolute and parent-traversing members
            # are not part of a valid platform package.
            if not relative.parts or relative.is_absolute() or ".." in relative.parts:
                raise RuntimeError("unsafe path in Codex CLI npm artifact")
            total_size += member.size
            # The native CLI ships optional runtimes alongside the executable;
            # keep a finite unpacked-size bound with room for the full package.
            if member.size < 0 or total_size > 1024 * 1024 * 1024 or len(installed) >= 64:
                raise RuntimeError("invalid Codex CLI platform payload")
            source = bundle.extractfile(member)
            if source is None:
                raise RuntimeError("unreadable Codex CLI platform payload")
            target = stage / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            with source, open(target, "wb") as output:
                shutil.copyfileobj(source, output, length=1024 * 1024)
            os.chmod(target, member.mode & 0o777 or 0o644)
            installed.append(relative)
    required = {Path("bin/codex"), Path("bin/codex-code-mode-host"), Path("codex-path/rg")}
    if not required.issubset(set(installed)):
        raise RuntimeError("incomplete Codex CLI platform payload")
    # Publish each validated file with os.replace. This keeps the previously
    # working payload intact until its replacement is completely written.
    for relative in installed:
        source = stage / relative
        destination = root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        os.replace(source, destination)
finally:
    try:
        os.unlink(archive_name)
    except FileNotFoundError:
        pass
    try:
        shutil.rmtree(stage)
    except FileNotFoundError:
        pass
print("[install_codex] OK cli_version=" + version)
`, 'utf8').toString('base64');

// Grok Build: xAI's ONE native executable, installed from the public feed its
// own installer reads (https://x.ai/cli/unified/install.sh), below the shared
// venv:
//   <venv>/grok/<version>/grok  +  <venv>/grok/current
// The agent reads `current` on every use (grok_runtime), so a running daemon
// picks up a new version without a restart; a running session keeps the binary
// it started with, so the version before stays on disk until the next one.
// The cursor-sdk wheel it replaces leaves the venv (180 MB).
export const GROK_FEED_URL = 'https://x.ai/cli/unified';
const INSTALL_GROK_TIMEOUT_MS = 900_000;
const INSTALL_GROK_PY = Buffer.from(String.raw`
import gzip
import hashlib
import os
import platform
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

root = Path(sys.argv[1]).expanduser()
machine = platform.machine().lower()
cpu = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "aarch64", "arm64": "aarch64"}.get(machine)
system = {"linux": "linux", "darwin": "macos"}.get(sys.platform)
if system is None or cpu is None:
    raise RuntimeError("unsupported Grok Build platform: %s/%s" % (sys.platform, machine))


def fetch(name):
    return urllib.request.urlopen(urllib.request.Request(
        "${GROK_FEED_URL}/" + name, headers={"User-Agent": "charon-agent"}), timeout=300)


with fetch("latest") as response:
    version = response.read(64).decode("ascii", "replace").strip()
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    raise RuntimeError("invalid Grok Build version in the feed")
name = "agent-host-%s-%s-%s" % (version, system, cpu)

root.mkdir(parents=True, exist_ok=True)
binary = root / version / "grok"
current = root / "current"
active = current.read_text().strip() if current.is_file() else ""
if active == version and binary.is_file() and os.access(binary, os.X_OK):
    print("[install_grok] OK version=" + version)
    sys.exit(0)
free = shutil.disk_usage(root).free
if free < 1200 * 1024 * 1024:
    raise RuntimeError("not enough disk space for Grok Build (%d MiB free, 1200 MiB needed)" % (free // 1048576))
with fetch(name + ".sha256") as response:
    wanted = response.read(200).decode("ascii", "replace").split()[0].lower()
if not re.fullmatch(r"[0-9a-f]{64}", wanted):
    raise RuntimeError("invalid Grok Build checksum in the feed")

stage = root / (".install-%d" % os.getpid())
try:
    digest = hashlib.sha256()
    with fetch(name + ".gz") as response, gzip.GzipFile(fileobj=response) as source, open(stage, "wb") as output:
        while True:
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != wanted:
        raise RuntimeError("Grok Build download checksum mismatch")
    os.chmod(stage, 0o755)
    said = subprocess.run([str(stage), "--version"], capture_output=True, text=True, timeout=60,
                          env={**os.environ, "GROK_DISABLE_AUTOUPDATER": "1"}).stdout
    if version not in said:
        raise RuntimeError("this machine cannot run Grok Build %s: %s" % (version, said[:200]))
    (root / version).mkdir(exist_ok=True)
    os.replace(stage, binary)
    tmp = root / (".current-%d" % os.getpid())
    tmp.write_text(version + "\n")
    os.replace(tmp, current)
finally:
    if stage.exists():
        stage.unlink()
for entry in root.iterdir():
    if entry.is_dir() and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", entry.name) and entry.name not in (version, active):
        shutil.rmtree(entry, ignore_errors=True)
print("[install_grok] OK version=" + version)
`, 'utf8').toString('base64');
const INSTALL_GROK_CMD = [
  `set -o pipefail`,
  `if [ ! -x ${VENV_PY} ]; then`,
  `  echo "[install_grok] venv not ready (claude-agent-sdk install must run first)"; exit 12;`,
  `fi`,
  `echo "[install_grok] install the Grok Build CLI in ${VENV_DIR}/grok"`,
  `${VENV_PY} -c "import base64; exec(compile(base64.b64decode('${INSTALL_GROK_PY}'), '<grok-install>', 'exec'))" "${VENV_DIR}/grok" || exit 13`,
  `${VENV_PY} -m pip uninstall -y cursor-sdk >/dev/null 2>&1 || true`,
].join('\n');

export type EnsureGrokResult = {
  ok: boolean; grokVersion?: string; error?: string; sshError?: string;
};

export async function ensureGrokLatest(
  vps: Vps, session?: SshSession, onData?: (chunk: string) => void,
): Promise<EnsureGrokResult> {
  const own = session ?? openSshSession(vps);
  try {
    const r = await sshExec(vps, INSTALL_GROK_CMD,
      { timeoutMs: INSTALL_GROK_TIMEOUT_MS, session: own, onData });
    const sshErr = detectSshFailure(r);
    if (sshErr) return { ok: false, error: sshErr, sshError: sshErr };
    const out = r.stdout + r.stderr;
    const m = out.match(/^\[install_grok\] OK version=(\S+)/m);
    if (!r.ok || !m) return { ok: false, error: (out.slice(-600) || `exit ${r.code}`).trim() };
    return { ok: true, grokVersion: m[1] };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    if (!session) await closeSshSession(own);
  }
}

// Antigravity: Google's ONE native executable (`agy`, file `antigravity`),
// installed from the manifest its own updater reads, below the shared venv:
//   <venv>/antigravity/<version>/antigravity  +  <venv>/antigravity/current
// The agent reads `current` on every use (antigravity_runtime), so a running
// daemon picks up a new version without a restart; a running session keeps the
// binary it started with (the previous version stays on disk).
const INSTALL_ANTIGRAVITY_TIMEOUT_MS = 600_000;
const INSTALL_ANTIGRAVITY_PY = Buffer.from(String.raw`
import hashlib
import json
import os
import platform
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

root = Path(sys.argv[1]).expanduser()
machine = platform.machine().lower()
cpu = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(machine)
if sys.platform not in ("linux", "darwin") or cpu is None:
    raise RuntimeError("unsupported Antigravity platform: %s/%s" % (sys.platform, machine))
if sys.platform == "darwin":
    target = "darwin_" + cpu
else:
    musl = platform.libc_ver()[0] != "glibc"
    target = "linux_%s%s" % (cpu, "_musl" if musl else "")
base = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/"

req = urllib.request.Request(base + target + ".json", headers={"Accept": "application/json", "User-Agent": "charon-agent"})
with urllib.request.urlopen(req, timeout=45) as response:
    manifest = json.load(response)
version = str(manifest.get("version") or "")
url = str(manifest.get("url") or "")
sha512 = str(manifest.get("sha512") or "").lower()
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    raise RuntimeError("invalid Antigravity version in the manifest")
if not re.fullmatch(r"[0-9a-f]{128}", sha512):
    raise RuntimeError("invalid Antigravity checksum in the manifest")
if not url.startswith("https://storage.googleapis.com/antigravity-public/antigravity-cli/%s-" % version) \
        or not url.endswith(".tar.gz"):
    raise RuntimeError("unexpected Antigravity download URL: %s" % url[:200])

root.mkdir(parents=True, exist_ok=True)
binary = root / version / "antigravity"
current = root / "current"
if binary.is_file() and os.access(binary, os.X_OK) and current.is_file() and current.read_text().strip() == version:
    print("[install_antigravity] OK version=" + version)
    sys.exit(0)
free = shutil.disk_usage(root).free
if free < 800 * 1024 * 1024:
    raise RuntimeError("not enough disk space for Antigravity (%d MiB free, 800 MiB needed)" % (free // 1048576))

fd, archive = tempfile.mkstemp(prefix=".agy-", suffix=".tar.gz", dir=root)
os.close(fd)
stage = root / (".install-%d" % os.getpid())
try:
    digest = hashlib.sha512()
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "charon-agent"}), timeout=300) as response, \
            open(archive, "wb") as output:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != sha512:
        raise RuntimeError("Antigravity download checksum mismatch")
    stage.mkdir()
    with tarfile.open(archive, "r:gz") as bundle:
        member = next((m for m in bundle.getmembers() if m.isfile() and m.name.lstrip("./") == "antigravity"), None)
        if member is None or member.size <= 0 or member.size > 2 * 1024 * 1024 * 1024:
            raise RuntimeError("the Antigravity archive holds no valid executable")
        source = bundle.extractfile(member)
        with source, open(stage / "antigravity", "wb") as output:
            shutil.copyfileobj(source, output, length=1024 * 1024)
    os.chmod(stage / "antigravity", 0o755)
    (root / version).mkdir(exist_ok=True)
    os.replace(stage / "antigravity", binary)
    tmp = root / (".current-%d" % os.getpid())
    tmp.write_text(version + "\n")
    os.replace(tmp, current)
    # Keep the active version and the one before it (a running session may
    # still execute it); older ones go.
    versions = sorted((p for p in root.iterdir() if p.is_dir() and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", p.name)),
                      key=lambda p: tuple(int(x) for x in p.name.split(".")), reverse=True)
    for old in [p for p in versions if p.name != version][1:]:
        shutil.rmtree(old, ignore_errors=True)
finally:
    try:
        os.unlink(archive)
    except FileNotFoundError:
        pass
    shutil.rmtree(stage, ignore_errors=True)
print("[install_antigravity] OK version=" + version)
`, 'utf8').toString('base64');

const INSTALL_ANTIGRAVITY_CMD = [
  `set -o pipefail`,
  `if [ ! -x ${VENV_PY} ]; then`,
  `  echo "[install_antigravity] venv not ready (claude-agent-sdk install must run first)"; exit 12;`,
  `fi`,
  `echo "[install_antigravity] install the Antigravity CLI in ${VENV_DIR}/antigravity"`,
  `${VENV_PY} -c "import base64; exec(compile(base64.b64decode('${INSTALL_ANTIGRAVITY_PY}'), '<antigravity-install>', 'exec'))" "${VENV_DIR}/antigravity" || exit 13`,
].join('\n');

export type EnsureAntigravityResult = {
  ok: boolean; antigravityVersion?: string; error?: string; sshError?: string;
};

export async function ensureAntigravityLatest(
  vps: Vps, session?: SshSession, onData?: (chunk: string) => void,
): Promise<EnsureAntigravityResult> {
  const own = session ?? openSshSession(vps);
  try {
    const r = await sshExec(vps, INSTALL_ANTIGRAVITY_CMD,
      { timeoutMs: INSTALL_ANTIGRAVITY_TIMEOUT_MS, session: own, onData });
    const sshErr = detectSshFailure(r);
    if (sshErr) return { ok: false, error: sshErr, sshError: sshErr };
    const out = r.stdout + r.stderr;
    const m = out.match(/^\[install_antigravity\] OK version=(\S+)/m);
    if (!r.ok || !m) return { ok: false, error: (out.slice(-600) || `exit ${r.code}`).trim() };
    return { ok: true, antigravityVersion: m[1] };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    if (!session) await closeSshSession(own);
  }
}

const INSTALL_CODEX_CMD = [
  `set -o pipefail`,
  `set -e`,
  // Venv must exist AND have a working pip (ensureSdkLatest guarantees this
  // in every flow that calls us). If not, bail non-fatally.
  `if [ ! -x ${VENV_PY} ] || ! ${VENV_PY} -m pip --version >/dev/null 2>&1; then`,
  `  echo "[install_codex] venv not ready (claude-agent-sdk install must run first)"; exit 12;`,
  `fi`,
  `echo "[install_codex] pip install --upgrade openai-codex in ${VENV_DIR}"`,
  // openai-codex requires Python ≥3.10 (same floor as claude-agent-sdk, so
  // the existing python already qualifies). Pulls openai-codex-cli-bin (the
  // bundled codex CLI) transitively — no extra step.
  // No `| tail`: it would hold the whole install until EOF and the console
  // could not tail it live (same reason as INSTALL_SDK_CMD).
  // Keep the explicit failure code for pip. `set -e` also covers the native
  // CLI installer and probes below: otherwise they can fail, the old binary
  // passes the final import check, and an outdated CLI looks like a success.
  `${VENV_PY} -m pip install --upgrade openai-codex 2>&1 || exit 13`,
  // The standalone CLI is an independent release line (e.g. CLI 0.147 while
  // the public Python SDK remains 0.144.4). Download the platform's native
  // npm artifact directly so a minimal worker needs no Node/npm installation.
  `CODEX_CLI_DIR=${VENV_DIR}/codex-cli`,
  `echo "[install_codex] install standalone native CLI in $CODEX_CLI_DIR"`,
  `${VENV_PY} -c "import base64; exec(compile(base64.b64decode('${INSTALL_CODEX_NATIVE_PY}'), '<codex-native-install>', 'exec'))" "$CODEX_CLI_DIR"`,
  `CODEX_BIN="$CODEX_CLI_DIR/bin/codex"`,
  `test -x "$CODEX_BIN"`,
  `test -x "$CODEX_CLI_DIR/bin/codex-code-mode-host"`,
  `test -x "$CODEX_CLI_DIR/codex-path/rg"`,
  `"$CODEX_BIN" --version >/dev/null`,
  // Post-import check: the ONLY real proof it works. importlib.metadata is
  // the robust version source (matches codex_session.py's fallback).
  `${VENV_PY} -c 'import openai_codex; from importlib.metadata import version; print("[install_codex] OK version=" + version("openai-codex"))'`,
].join('\n');

// Same envelope as INSTALL_SDK_TIMEOUT_MS: pip is usually <1min but a fresh
// wheel download on a slow VPS can drag.
const INSTALL_CODEX_TIMEOUT_MS = 300_000;

export type EnsureCodexResult = {
  ok: boolean;
  codexVersion?: string;
  codexCliVersion?: string;
  // Human tail of the failing output (pip/import error) when ok=false.
  error?: string;
  // Set when the failure is the SSH transport itself (detectSshFailure).
  sshError?: string | null;
};

export async function ensureCodexLatest(
  vps: Vps, session?: SshSession, onData?: (chunk: string) => void,
): Promise<EnsureCodexResult> {
  const own = session ?? openSshSession(vps);
  try {
    const r = await sshExec(vps, INSTALL_CODEX_CMD, { timeoutMs: INSTALL_CODEX_TIMEOUT_MS, session: own, onData });
    const sshErr = detectSshFailure(r);
    if (sshErr) return { ok: false, error: sshErr, sshError: sshErr };
    const out = r.stdout + r.stderr;
    const m = out.match(/\[install_codex\] OK version=(\S+)/);
    const cli = out.match(/\[install_codex\] OK cli_version=(\S+)/);
    if (!r.ok || !m) return { ok: false, error: (out.slice(-600) || `exit ${r.code}`).trim() };
    return { ok: true, codexVersion: m[1], ...(cli ? { codexCliVersion: cli[1] } : {}) };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    if (!session) await closeSshSession(own);
  }
}

// ── Update agent: deploy the pyz + upgrade the SDK + restart + verify ──────
// Distinct from the full bootstrap: we assume the systemd unit already
// exists. ONE unified flow (the sidebar's single "update" button + the SDK
// auto-update tick): swap the .pyz, `pip install -U claude-agent-sdk` in the
// venv (ensureSdkLatest — also creates the venv on legacy hosts), then
// restart so the daemon loads both. If the systemd restart fails (nohup
// fallback was used at bootstrap), we fall back on pkill+nohup.
export type UpdateAgentResult = {
  ok: boolean;
  oldVersion?: string;
  newVersion?: string;
  newPyzSha?: string;
  // claude-agent-sdk version confirmed in the venv by ensureSdkLatest.
  // Absent when the SDK step failed (see detail) — the update still
  // proceeds (old SDK keeps working; the badge stays lit for a retry).
  sdkVersion?: string;
  // openai-codex version + availability post-update (from hello, falling back
  // to the pip step). Absent when codex is not installed / the step failed —
  // codex is OPTIONAL and NEVER fails the update (no null-clobber, §14.53).
  codexSdkVersion?: string;
  codexCliVersion?: string;
  codexAvailable?: boolean;
  // grok version + availability post-update. Same contract as codex:
  // OPTIONAL, never fails the update, never null-clobbers (§14.53). The field
  // name matches the vps COLUMN so the staleness axis reads its own result
  // back (§14.102, pinned by tests/providerRegistry).
  grokVersion?: string;
  grokAvailable?: boolean;
  // The `agy` binary, same contract (field = the vps column).
  antigravityVersion?: string;
  antigravityAvailable?: boolean;
  detail: string;
  // PARTIAL failures on an ok:true update (the pip sub-steps are non-fatal by
  // design: the pyz deploy succeeded but claude-agent-sdk and/or openai-codex
  // did NOT upgrade). Surfaced as a toast by the UI — without this the
  // "update" badge silently relights and the user has no idea why.
  warnings?: string[];
};

export async function updateVpsAgent(vps: Vps): Promise<UpdateAgentResult> {
  // Multiplex all 3 phases (deploy + restart + ping) over a single SSH
  // master. Saves ~3 handshakes and avoids the post-burst "Connection
  // timed out" trap (cf. bootstrapVps below).
  const session = openSshSession(vps);
  try {
    // Step 1: deploy
    const dep = await installAgentPyz(vps, session);
    if (!dep.ok) return { ok: false, detail: `deploy: ${dep.detail}` };

    // Step 1.5: upgrade the claude-agent-sdk in the venv BEFORE the restart
    // (the restart below is what loads it — one restart covers pyz + SDK).
    // A pure SSH failure aborts (the restart would be doomed anyway); a
    // pip/venv failure does NOT: the old SDK keeps working, we proceed and
    // surface the problem in `detail` (badge stays lit → user can retry).
    const sdk = await ensureSdkLatest(vps, session);
    if (!sdk.ok && sdk.sshError) return { ok: false, detail: `sdk: ${sdk.sshError}` };
    const sdkNote = sdk.ok ? `sdk ${sdk.sdkVersion}` : `sdk upgrade failed: ${(sdk.error ?? '').slice(-200)}`;

    // Step 1.6: upgrade openai-codex too (OPTIONAL, warn-only). Keeps Codex
    // fresh fleet-wide alongside claude-agent-sdk — one flow, one restart.
    // NEVER fatal: a codex failure (not installed, pip error, no venv) must
    // not abort the agent update. The restart below loads whatever the venv
    // now has. We prefer the post-restart hello's codex_sdk_version for the
    // persisted value (parsed by pingAgent), using this as the note/fallback.
    const codex = await ensureCodexLatest(vps, session);
    const codexNote = codex.ok
      ? `codex sdk ${codex.codexVersion}${codex.codexCliVersion ? ` / cli ${codex.codexCliVersion}` : ''}`
      : `codex ${codex.sshError ? 'skipped (ssh)' : 'skipped'}: ${(codex.error ?? '').slice(-160)}`;

    // Step 1.7: the Grok Build CLI. Same contract as codex (OPTIONAL and
    // warn-only) but GATED on the backend being enabled: a 200 MB download
    // nobody asked for while it is off.
    const grok = isBackendEnabled('grok') ? await ensureGrokLatest(vps, session) : null;
    const grokNote = !grok
      ? 'grok off'
      : grok.ok
        ? `grok ${grok.grokVersion}`
        : `grok ${grok.sshError ? 'skipped (ssh)' : 'skipped'}: ${(grok.error ?? '').slice(-160)}`;

    // Step 1.8: the Antigravity CLI (`agy`), same contract and same gate.
    const agy = isBackendEnabled('antigravity') ? await ensureAntigravityLatest(vps, session) : null;
    const agyNote = !agy
      ? 'agy off'
      : agy.ok
        ? `agy ${agy.antigravityVersion}`
        : `agy ${agy.sshError ? 'skipped (ssh)' : 'skipped'}: ${(agy.error ?? '').slice(-160)}`;

    // Step 2: restart. Try systemd-user then nohup fallback.
    // IMPORTANT: join with '\n' to preserve shell syntax (if/then/else/fi).
    // The previous bug joined with a space, producing illegal bash like
    // "export FOO=bar || true if systemctl..." that silently failed.
    //
    // The unit file is REWRITTEN on every update (cheap, idempotent): this
    // is how existing fleets pick up unit-level changes — critically
    // `KillMode=process` (0.10.0), without which systemd's control-group
    // sweep kills the detached shell HOLDERS on restart and shells lose
    // their agent-restart survival.
    // Enabled + linger too (idempotent, same lines as the install): an update
    // is also how a box whose install never finished — unit absent or never
    // enabled — gets repaired (agent/refresh redeploys a daemon that won't
    // stay up), and that agent must survive the next logout and reboot.
    const unitB64ForUpdate = Buffer.from(SYSTEMD_UNIT, 'utf8').toString('base64');
    const restartCmd = [
      'export XDG_RUNTIME_DIR=/run/user/$(id -u) 2>/dev/null || true',
      'loginctl enable-linger "$(whoami)" 2>/dev/null || sudo -n loginctl enable-linger "$(whoami)" 2>/dev/null || true',
      'systemctl start user@$(id -u).service 2>/dev/null || sudo -n systemctl start user@$(id -u).service 2>/dev/null || true',
      'mkdir -p ~/.config/systemd/user 2>/dev/null || true',
      `echo '${unitB64ForUpdate}' | base64 -d > ~/.config/systemd/user/${UNIT_NAME} 2>/dev/null || true`,
      'systemctl --user daemon-reload 2>/dev/null || true',
      `systemctl --user enable ${UNIT_NAME} >/dev/null 2>&1 || true`,
      `if systemctl --user restart ${UNIT_NAME} 2>/dev/null; then`,
      '  sleep 1',
      `  if systemctl --user is-active ${UNIT_NAME} >/dev/null 2>&1; then`,
      '    echo OK_SYSTEMD',
      '    exit 0',
      '  fi',
      'fi',
      '# Nohup fallback: kill the running daemon — ONLY this instance\'s (the',
      '# leading dir anchor keeps a co-tenant hub alive, §14.70) and NOT the',
      '# shell holders (their cmdline continues past .pyz, hence the $ anchor).',
      `pkill -f '${AGENT_PKILL_PATTERN}' 2>/dev/null || true`,
      WAIT_FOR_AGENT_EXIT,
      `if [ -x "${SHARED_VENV_PY_HOME}" ]; then`,
      `  PY="${SHARED_VENV_PY_HOME}"`,
      'else',
      '  PY=$(command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10 || command -v python3)',
      'fi',
      'if [ -z "$PY" ]; then',
      '  echo "NO_PYTHON" >&2',
      '  exit 11',
      'fi',
      `nohup setsid ${agentHomeEnvPrefix('home')}"$PY" "${AGENT_DIR_HOME}/charon-agent.pyz" >> "${AGENT_LOG_HOME}" 2>&1 < /dev/null &`,
      'sleep 1',
      'echo OK_NOHUP',
    ].join('\n');
    const rr = await sshExec(vps, isMac(vps) ? macRestartScript() : restartCmd, { timeoutMs: AGENT_RESTART_TIMEOUT_MS, session });
    if (!rr.ok || !/OK_(SYSTEMD|NOHUP|LAUNCHD)/.test(rr.stdout)) {
      const tail = (rr.stderr.slice(-300) || rr.stdout.slice(-300) || `exit ${rr.code}`).trim();
      return { ok: false, detail: `restart failed: ${tail}` };
    }

    // Step 3: ping to get the new version + sha (hello), waiting while the
    // restarted daemon has not opened its socket yet (`pingUntilUp`).
    const ping = await pingAgentUntilUp(vps, session);
    if (!ping.ok) {
      return { ok: false, detail: `ping after restart: ${ping.detail}` };
    }
    // Codex version: prefer the post-restart hello (authoritative — what the
    // running daemon actually imports), fall back to the pip step's version.
    // Only set when we actually have one (no null-clobber, §14.53).
    const codexSdkVersion = ping.codexSdkVersion ?? (codex.ok ? codex.codexVersion : undefined);
    const codexCliVersion = ping.codexCliVersion ?? (codex.ok ? codex.codexCliVersion : undefined);
    // Partial failures → structured warnings (the UI toasts them; the badge
    // relighting after an "ok" update is otherwise a silent mystery).
    const grokVersion = ping.grokVersion ?? (grok?.ok ? grok.grokVersion : undefined);
    const warnings: string[] = [];
    if (!sdk.ok) warnings.push(sdkNote);
    if (!codex.ok) warnings.push(codexNote);
    // A DISABLED backend is not a partial failure — it is the operator's
    // choice, and toasting it on every update would be noise.
    if (grok && !grok.ok) warnings.push(grokNote);
    if (agy && !agy.ok) warnings.push(agyNote);
    const antigravityVersion = ping.antigravityVersion ?? (agy?.ok ? agy.antigravityVersion : undefined);
    return {
      ok: true,
      newVersion: ping.version,
      newPyzSha: ping.pyzSha,
      ...(sdk.ok && sdk.sdkVersion ? { sdkVersion: sdk.sdkVersion } : {}),
      ...(codexSdkVersion ? { codexSdkVersion } : {}),
      ...(codexCliVersion ? { codexCliVersion } : {}),
      ...(ping.codexAvailable !== undefined ? { codexAvailable: ping.codexAvailable } : {}),
      ...(grokVersion ? { grokVersion } : {}),
      ...(ping.grokAvailable !== undefined ? { grokAvailable: ping.grokAvailable } : {}),
      ...(antigravityVersion ? { antigravityVersion } : {}),
      ...(ping.antigravityAvailable !== undefined ? { antigravityAvailable: ping.antigravityAvailable } : {}),
      detail: `${ping.detail} · ${sdkNote} · ${codexNote} · ${grokNote} · ${agyNote}`,
      ...(warnings.length ? { warnings } : {}),
    };
  } finally {
    await closeSshSession(session);
  }
}

// ── Ensure the agent daemon is running (START-if-not-running) ──────────────
// Used by the manual "refresh agent" endpoint (POST /api/vps/[id]/agent/refresh)
// when a plain reconnect fails: the SSH `--connect` proxy exits 2 when the
// daemon's socket is absent (daemon dead). We then (re)start the daemon —
// but ONLY if it isn't already running, so we NEVER kill a live daemon's
// in-flight SDK turns. (The common "refresh" case is a transient transport
// drop where the daemon is alive; the route tries a bare reconnect FIRST and
// only calls this on failure.) This is `start`, not `restart`. Idempotent.
export type EnsureRunningResult = { ok: boolean; mode: 'already' | 'systemd' | 'launchd' | 'nohup' | 'failed'; detail: string };
export async function ensureAgentRunning(vps: Vps): Promise<EnsureRunningResult> {
  const cmd = [
    'export XDG_RUNTIME_DIR=/run/user/$(id -u) 2>/dev/null || true',
    // Already running? Leave it strictly alone (don't disturb live sessions).
    // The pgrep is instance-scoped: a co-tenant hub's daemon must NOT read as
    // "ours is already running" (§14.70) — that would leave this hub's agent
    // permanently down while "refresh" cheerfully reports ALREADY.
    `if pgrep -f '${AGENT_PKILL_PATTERN}' >/dev/null 2>&1 || systemctl --user is-active ${UNIT_NAME} >/dev/null 2>&1; then echo ALREADY; exit 0; fi`,
    // systemd-user `start` (a no-op if somehow active; never `restart`).
    `if systemctl --user start ${UNIT_NAME} 2>/dev/null; then`,
    '  sleep 1',
    `  if systemctl --user is-active ${UNIT_NAME} >/dev/null 2>&1; then echo OK_SYSTEMD; exit 0; fi`,
    'fi',
    // nohup fallback (same PY resolution as install/update).
    `if [ -x "${SHARED_VENV_PY_HOME}" ]; then PY="${SHARED_VENV_PY_HOME}"; else PY=$(command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10 || command -v python3); fi`,
    '[ -z "$PY" ] && { echo NO_PYTHON >&2; exit 11; }',
    `nohup setsid ${agentHomeEnvPrefix('home')}"$PY" "${AGENT_DIR_HOME}/charon-agent.pyz" >> "${AGENT_LOG_HOME}" 2>&1 < /dev/null &`,
    'sleep 1',
    'echo OK_NOHUP',
  ].join('\n');
  const r = await sshExec(vps, isMac(vps) ? macEnsureRunningScript() : cmd, { timeoutMs: 15_000 });
  const out = r.stdout;
  if (out.includes('ALREADY')) return { ok: true, mode: 'already', detail: 'daemon already running' };
  if (out.includes('OK_SYSTEMD')) return { ok: true, mode: 'systemd', detail: 'started via systemd --user' };
  if (out.includes('OK_LAUNCHD')) return { ok: true, mode: 'launchd', detail: 'started via launchd' };
  if (out.includes('OK_NOHUP')) return { ok: true, mode: 'nohup', detail: 'started via nohup fallback' };
  const tail = (r.stderr.slice(-300) || out.slice(-300) || `exit ${r.code}`).trim();
  return { ok: false, mode: 'failed', detail: tail };
}

// ── Main flow ───────────────────────────────────────────────────────────────
// Live output sink. The generator CANNOT yield while it awaits a phase's
// sshExec, so the raw stdout of the slow steps (apt, pip, curl) is pushed
// SIDEWAYS through this callback instead — installSession forwards it to the
// console's SSE without touching the phase ring (§14.22). A phase without a
// sink behaves exactly as before.
export type BootstrapLogSink = (phase: BootstrapPhase, chunk: string) => void;
export type BootstrapOpts = { onLog?: BootstrapLogSink };

export async function* bootstrapVps(vps: Vps, opts: BootstrapOpts = {}): AsyncIterable<BootstrapEvent> {
  // Multiplex ALL phases over a single SSH master (cf. sshExec.ts §
  // SshSession). Why: every `sshExec` spawns a fresh `ssh` process, so
  // without multiplexing each phase pays a full TCP+SSH handshake. After
  // a long phase like `install_sdk` (apt-get + pip, 60-180s), the next
  // handshake can hit transient `Connection timed out` (sshd MaxStartups,
  // conntrack saturation, fail2ban, swap, etc.). With ControlMaster=auto,
  // the first call opens the master; the rest piggyback on the same TCP.
  // Closed in `finally` so the socket file doesn't leak.
  const session = openSshSession(vps);
  try {
    yield* bootstrapVpsInner(vps, session, opts);
  } finally {
    await closeSshSession(session);
  }
}

async function* bootstrapVpsInner(
  vps: Vps, session: SshSession, opts: BootstrapOpts = {},
): AsyncIterable<BootstrapEvent> {
  /** stdout/stderr streamer for one phase (undefined when nobody listens). */
  const tail = (phase: BootstrapPhase) =>
    opts.onLog ? (chunk: string) => opts.onLog!(phase, chunk) : undefined;
  // Phase 1: direct verify (fast path)
  yield { phase: 'verify', status: 'running', detail: 'test: python + import claude_agent_sdk' };
  let v = await tryVerify(vps, session);
  if (v.ok) {
    yield { phase: 'verify', status: 'ok', detail: `${v.py} · claude sdk ${v.sdk}` };
  } else {
    // Broken SSH = fatal. No point trying the next phases, they'll all
    // fail the same way and eat the timeout. Yield an explicit done
    // error with the diagnostic message.
    if (v.reason === 'ssh') {
      yield { phase: 'verify', status: 'error', detail: v.sshError ?? 'SSH unreachable' };
      yield {
        phase: 'done', status: 'error',
        detail: isLocalMachine(vps)
          ? 'this computer did not answer in time — try again'
          : `cannot SSH to ${vps.sshUser}@${vps.ip}:${vps.sshPort} — check the machine, the key, the firewall`,
      };
      return;
    }
    yield { phase: 'verify', status: 'warn', detail: v.reason === 'no_py' ? 'python3.10+ missing' : v.reason === 'no_sdk' ? 'claude sdk missing' : v.raw.slice(-160) };

    // Install Python if missing
    if (v.reason === 'no_py') {
      // The system's own first; Charon's (managedPython.ts) on a Mac, and where
      // the system's cannot be installed (no root, unknown distribution).
      let systemPython = false;
      if (!isMac(vps)) {
        yield { phase: 'detect_os', status: 'running' };
        const osR = await sshExec(vps, 'cat /etc/os-release 2>/dev/null', { timeoutMs: 6_000, session });
        // SSH detection in case the connection broke between verify and here
        // (transient, firewall dropping, etc.) — same, abort cleanly.
        const osSsh = detectSshFailure(osR);
        if (osSsh) {
          yield { phase: 'detect_os', status: 'error', detail: osSsh };
          yield { phase: 'done', status: 'error', detail: `SSH dropped during detect_os: ${osSsh}` };
          return;
        }
        const os = parseOsRelease(osR.stdout);
        yield { phase: 'detect_os', status: 'ok', detail: `${os.id} ${os.versionId} (pkg: ${os.pkgMgr})` };

        const cmd = pythonInstallCmd(os);
        if (cmd) {
          yield { phase: 'install_python', status: 'running', detail: `${os.pkgMgr} install python3.10+ — may take 1 to 3 min` };
          const piR = await sshExec(vps, cmd, { timeoutMs: 300_000, session, onData: tail('install_python') });
          const piSsh = detectSshFailure(piR);
          if (piSsh) {
            yield { phase: 'install_python', status: 'error', detail: piSsh };
            yield { phase: 'done', status: 'error', detail: `SSH dropped during install_python: ${piSsh}` };
            return;
          }
          systemPython = piR.ok;
        }
      }
      if (!systemPython) {
        yield { phase: 'install_python', status: 'running', detail: 'downloading Python into ~/.charon/python' };
        const mpR = await sshExec(vps, `${MANAGED_PYTHON_FN}\ncharon_managed_python`,
          { timeoutMs: 300_000, session, onData: tail('install_python') });
        const why = detectSshFailure(mpR)
          ?? (mpR.ok ? null : (mpR.stdout + mpR.stderr).trim().slice(-300) || `exit ${mpR.code}`);
        if (why) {
          yield { phase: 'install_python', status: 'error', detail: `${why} — install python3.10+ manually, then retry` };
          yield { phase: 'done', status: 'error', detail: 'python install failed' };
          return;
        }
      }
      yield { phase: 'install_python', status: 'ok' };

      v = await tryVerify(vps, session);
      if (v.reason === 'ssh') {
        yield { phase: 'verify', status: 'error', detail: v.sshError ?? 'SSH unreachable' };
        yield { phase: 'done', status: 'error', detail: `SSH unreachable after install_python: ${v.sshError ?? ''}` };
        return;
      }
      if (!v.ok && v.reason === 'no_py') {
        yield { phase: 'install_python', status: 'error', detail: 'python not found even after install — path missing in PATH?' };
        yield { phase: 'done', status: 'error', detail: 'python still not found' };
        return;
      }
    }

    // Install SDK if missing — in a dedicated venv at ~/.charon/venv.
    // The venv works around PEP 668 (Debian 12 / Ubuntu 23+ refuse `pip --user`)
    // and guarantees a consistent python across install / verify / ping / systemd.
    if (!v.ok) {
      yield { phase: 'install_sdk', status: 'running', detail: `venv ${VENV_DIR} + pip install claude-agent-sdk` };
      // The heavy lifting (venv create/heal incl. the PEP 668 / ensurepip
      // auto-recovery, `pip install --upgrade claude-agent-sdk`, post-import
      // check) lives in ensureSdkLatest / INSTALL_SDK_CMD above — SHARED
      // with the unified agent-update flow (updateVpsAgent + the SDK
      // auto-update tick). Success = its `[install_sdk] OK version=` marker.
      const sdkRes = await ensureSdkLatest(vps, session, tail('install_sdk'));
      if (sdkRes.sshError) {
        yield { phase: 'install_sdk', status: 'error', detail: sdkRes.sshError };
        yield { phase: 'done', status: 'error', detail: `SSH dropped during install_sdk: ${sdkRes.sshError}` };
        return;
      }
      if (!sdkRes.ok) {
        yield { phase: 'install_sdk', status: 'error', detail: sdkRes.error ?? 'claude-agent-sdk install failed' };
        yield { phase: 'done', status: 'error', detail: 'claude-agent-sdk install failed' };
        return;
      }
      yield { phase: 'install_sdk', status: 'ok', detail: sdkRes.sdkVersion ? `claude-agent-sdk ${sdkRes.sdkVersion} in ${VENV_DIR}` : `installed in ${VENV_DIR}` };

      v = await tryVerify(vps, session);
      if (v.reason === 'ssh') {
        yield { phase: 'verify', status: 'error', detail: v.sshError ?? 'SSH unreachable' };
        yield { phase: 'done', status: 'error', detail: `SSH unreachable after install_sdk: ${v.sshError ?? ''}` };
        return;
      }
      if (!v.ok) {
        yield { phase: 'verify', status: 'error', detail: v.raw.slice(-200) };
        yield { phase: 'done', status: 'error', detail: 'post-install verify fails' };
        return;
      }
      yield { phase: 'verify', status: 'ok', detail: `${v.py} · claude sdk ${v.sdk}` };
    }
  }

  // Phase 1.3: NORMALIZE a legacy system-python host into the venv (§14.67).
  // The fast-path verify above is happy as soon as `import claude_agent_sdk`
  // works in ANY python — including a legacy host where the SDK sits in the
  // system python and ~/.charon/venv does not exist. Every pip step targets
  // the venv, so on such a host install_codex could only ever bail with
  // "venv not ready": Codex was unreachable BY CONSTRUCTION, not by choice.
  // ensureSdkLatest is idempotent and creates/heals the venv, so we run it
  // to converge on the one python the systemd unit prefers.
  // Non-fatal on purpose: Claude already works here via the system python, so
  // a pip/apt hiccup must not turn a WORKING VPS into a failed bootstrap — it
  // degrades into a visible install_codex error two lines below.
  if (v.ok && !isVenvPython(v.py)) {
    yield { phase: 'install_sdk', status: 'running', detail: `SDK found outside the venv (${v.py}) — normalizing into ${VENV_DIR}` };
    const normRes = await ensureSdkLatest(vps, session, tail('install_sdk'));
    if (normRes.ok) {
      yield { phase: 'install_sdk', status: 'ok', detail: `claude-agent-sdk ${normRes.sdkVersion ?? ''} in ${VENV_DIR}`.replace(/\s+/g, ' ') };
    } else {
      yield { phase: 'install_sdk', status: 'warn', detail: `venv normalization failed (the system-python SDK keeps working): ${(normRes.sshError ?? normRes.error ?? 'install failed').slice(-200)}` };
    }
  }

  // Phase 1.4: install openai-codex into the venv — MANDATORY, non-blocking.
  // Codex is a first-class second backend (OpenAI), installed on every VPS
  // exactly like claude-agent-sdk: it lives next to it in ~/.charon/venv and
  // ships its own codex CLI binary (dep openai-codex-cli-bin), so there is no
  // separate npm install. The venv is guaranteed by install_sdk (fresh host)
  // or by the normalization step just above (legacy host).
  // A failure is reported as an ERROR (it is a real defect to fix, not a
  // shrug) but never aborts the run: the agent still gets deployed and Claude
  // stays usable — the VPS just reports codex_available=false in hello and the
  // sidebar greys out the Codex button. (A genuine SSH outage is caught &
  // aborted by the next mandatory phase's own detectSshFailure.)
  yield { phase: 'install_codex', status: 'running', detail: `pip install openai-codex in ${VENV_DIR}` };
  const codexRes = await ensureCodexLatest(vps, session, tail('install_codex'));
  let codexError: string | null = null;
  if (codexRes.ok) {
    yield { phase: 'install_codex', status: 'ok', detail: codexRes.codexVersion ? `openai-codex ${codexRes.codexVersion} in ${VENV_DIR}` : `installed in ${VENV_DIR}` };
  } else {
    codexError = (codexRes.sshError ?? codexRes.error ?? 'install failed').slice(-200);
    yield { phase: 'install_codex', status: 'error', detail: `openai-codex NOT installed — Codex sessions unavailable on this machine: ${codexError}` };
  }

  // Phase 1.6: the Grok Build CLI, ONLY when the backend is enabled (it is off
  // by default and weighs 350 MB). A failure is reported as an ERROR phase but
  // never aborts: the box simply reports grok_available=false.
  if (!isBackendEnabled('grok')) {
    yield { phase: 'install_grok', status: 'warn', detail: 'Grok Build is off in Settings — skipped (enable it, then update the agent)' };
  } else {
    yield { phase: 'install_grok', status: 'running', detail: `download the Grok Build CLI into ${VENV_DIR}/grok` };
    const grokRes = await ensureGrokLatest(vps, session, tail('install_grok'));
    if (grokRes.ok) {
      yield { phase: 'install_grok', status: 'ok', detail: `grok ${grokRes.grokVersion ?? ''} in ${VENV_DIR}/grok`.replace(/\s+/g, ' ') };
    } else {
      const grokError = (grokRes.sshError ?? grokRes.error ?? 'install failed').slice(-300);
      yield { phase: 'install_grok', status: 'error', detail: `Grok Build NOT installed — its sessions are unavailable on this machine: ${grokError}` };
    }
  }

  // Phase 1.4c: Google's `agy` binary — same contract (gated on the
  // backend being on, loud but non-blocking).
  if (!isBackendEnabled('antigravity')) {
    yield { phase: 'install_antigravity', status: 'warn', detail: 'Antigravity is off in Settings — skipped (enable it, then update the agent)' };
  } else {
    yield { phase: 'install_antigravity', status: 'running', detail: `download the Antigravity CLI into ${VENV_DIR}/antigravity` };
    const agyRes = await ensureAntigravityLatest(vps, session, tail('install_antigravity'));
    if (agyRes.ok) {
      yield { phase: 'install_antigravity', status: 'ok', detail: `agy ${agyRes.antigravityVersion ?? ''} in ${VENV_DIR}/antigravity`.replace(/\s+/g, ' ') };
    } else {
      const agyError = (agyRes.sshError ?? agyRes.error ?? 'install failed').slice(-300);
      yield { phase: 'install_antigravity', status: 'error', detail: `Antigravity NOT installed — its sessions are unavailable on this machine: ${agyError}` };
    }
  }

  // Phase 1.5: install Claude CLI (`claude`) if missing.
  // This is the shell CLI distinct from the Python SDK: required for
  // `claude login` (OAuth). The agent can run without it (it uses the
  // Python SDK), but the user won't be able to run `claude login` later
  // if the CLI is missing. So we install it systematically at bootstrap,
  // failure = warn not fatal.
  yield { phase: 'install_claude_cli', status: 'running', detail: 'checking for the claude CLI' };
  const ccCheck = await sshExec(
    vps,
    // Extended PATH: the non-interactive SSH shell has no .bashrc, so we
    // manually extend with the standard paths where install.sh might drop
    // the binary (~/.local/bin, ~/.claude/bin, /usr/local/bin).
    'PATH="$HOME/.local/bin:$HOME/.claude/bin:/usr/local/bin:$PATH"; ' +
    'if command -v claude >/dev/null 2>&1; then ' +
    '  echo "FOUND=$(command -v claude)"; ' +
    '  claude --version 2>&1 | head -1; ' +
    'else echo NOT_FOUND; fi',
    { timeoutMs: 8_000, session },
  );
  const ccSsh = detectSshFailure(ccCheck);
  if (ccSsh) {
    yield { phase: 'install_claude_cli', status: 'error', detail: ccSsh };
    yield { phase: 'done', status: 'error', detail: `SSH dropped during install_claude_cli: ${ccSsh}` };
    return;
  }
  const ccOut = (ccCheck.stdout + ccCheck.stderr).trim();
  if (!ccOut.includes('NOT_FOUND')) {
    // Already installed: extract the path + version for the detail
    const found = ccOut.match(/FOUND=(\S+)/);
    const version = ccOut.split('\n').find((l) => /\d+\.\d+/.test(l));
    yield {
      phase: 'install_claude_cli',
      status: 'ok',
      detail: `${version ?? 'claude'} (${found?.[1] ?? 'already installed'})`,
    };
  } else {
    yield {
      phase: 'install_claude_cli',
      status: 'running',
      detail: 'curl install.sh | bash — may take 30s',
    };
    // Anthropic's official installer. -fsSL = silent + fail-on-http-error +
    // follow-redirects. We capture the last 40 lines for debug if it fails.
    // 180s timeout for VPS with a slow connection.
    const installCcR = await sshExec(
      vps,
      // Not piped into `tail`: the console tails it live instead (§14.22).
      'curl -fsSL https://claude.ai/install.sh | bash 2>&1',
      { timeoutMs: 180_000, session, onData: tail('install_claude_cli') },
    );
    const installCcSsh = detectSshFailure(installCcR);
    if (installCcSsh) {
      yield { phase: 'install_claude_cli', status: 'error', detail: installCcSsh };
      yield { phase: 'done', status: 'error', detail: `SSH dropped during install_claude_cli: ${installCcSsh}` };
      return;
    }
    // Re-check with the same extended PATH: if the binary is in
    // ~/.local/bin (typical for install.sh), the non-interactive SSH shell
    // without the PATH extension wouldn't see it and we'd warn for nothing.
    const recheck = await sshExec(
      vps,
      'PATH="$HOME/.local/bin:$HOME/.claude/bin:/usr/local/bin:$PATH"; ' +
      'if command -v claude >/dev/null 2>&1; then ' +
      '  echo "FOUND=$(command -v claude)"; ' +
      '  claude --version 2>&1 | head -1; ' +
      'else echo NOT_FOUND; fi',
      { timeoutMs: 8_000, session },
    );
    const recheckOut = (recheck.stdout + recheck.stderr).trim();
    if (recheckOut.includes('NOT_FOUND')) {
      // Not fatal: the agent can run without the claude CLI. We warn and
      // continue the rest of the bootstrap. The user can install manually
      // if `claude login` is needed later.
      const tail = (installCcR.stderr.slice(-300) || installCcR.stdout.slice(-300) || `exit ${installCcR.code}`).trim();
      yield {
        phase: 'install_claude_cli',
        status: 'warn',
        detail: `install failed, continuing anyway (the agent works without it). Detail: ${tail.slice(0, 200)}`,
      };
    } else {
      const found = recheckOut.match(/FOUND=(\S+)/);
      const version = recheckOut.split('\n').find((l) => /\d+\.\d+/.test(l));
      yield {
        phase: 'install_claude_cli',
        status: 'ok',
        detail: `${version ?? 'claude'} (${found?.[1] ?? 'installed'})`,
      };
    }
  }

  // Phase 2: install agent (drop .pyz)
  yield { phase: 'install_agent', status: 'running', detail: `dropping ${REMOTE_AGENT_PATH}` };
  const installR = await installAgentPyz(vps, session);
  if (!installR.ok) {
    yield { phase: 'install_agent', status: 'error', detail: installR.detail };
    yield { phase: 'done', status: 'error', detail: '.pyz drop failed' };
    return;
  }
  yield { phase: 'install_agent', status: 'ok', detail: installR.detail };

  // Phase 3: install service (systemd-user then nohup fallback)
  yield { phase: 'install_service', status: 'running', detail: 'systemd-user unit + start' };
  const svcR = await installAgentService(vps, session);
  if (!svcR.ok) {
    yield { phase: 'install_service', status: 'error', detail: svcR.detail };
    yield { phase: 'done', status: 'error', detail: 'systemd/nohup service install failed' };
    return;
  }
  yield { phase: 'install_service', status: svcR.mode === 'systemd' ? 'ok' : 'warn', detail: svcR.detail };

  // Phase 4: ping_agent (a first boot can take seconds to open the socket)
  yield { phase: 'ping_agent', status: 'running' };
  const pingR = await pingAgentUntilUp(vps, session);
  if (!pingR.ok) {
    yield { phase: 'ping_agent', status: 'error', detail: pingR.detail };
    yield { phase: 'done', status: 'error', detail: 'the daemon is not responding to ping' };
    return;
  }
  yield { phase: 'ping_agent', status: 'ok', detail: pingR.detail };

  // Persist the version + sha to DB immediately. Otherwise the UI keeps
  // showing "agent outdated" until `AgentClient` connects (lazy, on 1st
  // access — typically at the 1st Claude session creation), and the user
  // clicks "update agent" for nothing. Cf. AgentClient.ts § hello which
  // does the same update: we deliberately duplicate here to have a
  // consistent DB state from the end of the bootstrap.
  try {
    // Backend availability/versions from hello — ONLY the keys the agent
    // actually reported (an old one omits them; never null-clobber, §14.53).
    // EVERY backend: listed by hand, the third one's columns stayed NULL after
    // a fresh bootstrap, so its health chip read "not installed" on a box that
    // had just installed it.
    const backends = {
      ...(pingR.codexAvailable !== undefined ? { codexAvailable: pingR.codexAvailable ? 1 : 0 } : {}),
      ...(pingR.codexSdkVersion !== undefined ? { codexSdkVersion: pingR.codexSdkVersion } : {}),
      ...(pingR.codexCliVersion !== undefined ? { codexCliVersion: pingR.codexCliVersion } : {}),
      ...(pingR.grokAvailable !== undefined ? { grokAvailable: pingR.grokAvailable ? 1 : 0 } : {}),
      ...(pingR.grokVersion !== undefined ? { grokVersion: pingR.grokVersion } : {}),
      ...(pingR.antigravityAvailable !== undefined ? { antigravityAvailable: pingR.antigravityAvailable ? 1 : 0 } : {}),
      ...(pingR.antigravityVersion !== undefined ? { antigravityVersion: pingR.antigravityVersion } : {}),
    };
    db.update(vpsTable).set({
      agentStatus: 'ok',
      agentVersion: pingR.version ?? null,
      agentPyzSha: pingR.pyzSha ?? null,
      agentLastSeenAt: Math.floor(Date.now() / 1000),
      ...backends,
    }).where(eq(vpsTable.id, vps.id)).run();
    // Mirror onto the live bus: the install SSE only reaches the tab that
    // launched it, so without this every OTHER tab/device keeps "not
    // installed" over a freshly bootstrapped VPS until F5.
    emitGlobalVpsStatus(vps.id, 'ok', {
      agentVersion: pingR.version ?? null,
      agentPyzSha: pingR.pyzSha ?? null,
      agentLastError: null,
      ...backends,
    });
  } catch {}

  // The launchers read the hub's accounts, never a login of the machine
  // (§14.115): this new row gets what the others have.
  await import('@/lib/server/accounts/engine').then((e) => e.syncVpsLoginColumns()).catch(() => {});

  // `done` stays 'ok' even when codex failed: `installSession.ts` maps any
  // non-ok done to a RED "install failed", which would be a lie — the agent is
  // deployed and Claude works. The failure is already a red install_codex
  // phase; we only echo it in the summary so it can't be scrolled past.
  yield {
    phase: 'done',
    status: 'ok',
    ...(codexError ? { detail: `agent ready — but openai-codex failed to install (Codex sessions unavailable): ${codexError}` } : {}),
  };
}

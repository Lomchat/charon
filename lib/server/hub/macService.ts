import os from 'node:os';
import path from 'node:path';
import {
  AGENT_DIR_HOME, AGENT_DIR_NAME, INSTANCE, MANAGED_PY_HOME, SHARED_VENV_PY_HOME, agentHomeEnvPrefix,
} from '@/lib/server/agent/agentPaths.js';

// The agent as a macOS LaunchAgent: what the systemd user unit is on Linux
// (bootstrap.ts § SYSTEMD_UNIT), with the same guarantees.
//   AbandonProcessGroup  = KillMode=process: shells and session runtimes
//                          outlive the daemon (§14.44/117)
//   ExitTimeOut          = TimeoutStopSec: a busy daemon gets time to save
//   NumberOfFiles        launchd's default is 256 open files per process
// Only for the Mac the hub runs on (§14.139): a Mac over SSH stays unsupported.

export const MAC_LABEL = `io.github.lomchat.charon.agent${INSTANCE ? `.${INSTANCE}` : ''}`;

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function launchdPlist(home = os.homedir()): string {
  const log = path.join(home, AGENT_DIR_NAME, 'agent.log');
  // PATH: launchd gives a LaunchAgent /usr/bin:/bin:/usr/sbin:/sbin, so the
  // user's own one is read from the file the install wrote (WRITE_LOGIN_PATH).
  const run = `P="${AGENT_DIR_HOME}/login-path"; [ -s "$P" ] && PATH=$(cat "$P") && export PATH; `
    + `PY="${SHARED_VENV_PY_HOME}"; [ -x "$PY" ] || PY="${MANAGED_PY_HOME}"; `
    + `exec ${agentHomeEnvPrefix('home')}"$PY" "${AGENT_DIR_HOME}/charon-agent.pyz"`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>-c</string><string>${xml(run)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>10240</integer></dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** launchd has no linger: the GUI session's domain, else the user's own. */
const DOMAIN = [
  'D="gui/$(id -u)"; launchctl print "$D" >/dev/null 2>&1 || D="user/$(id -u)"',
  `L="${MAC_LABEL}"; PL="$HOME/Library/LaunchAgents/$L.plist"`,
  'running() { launchctl print "$D/$L" 2>/dev/null | grep -q "state = running"; }',
].join('\n');

// What a terminal would find (Homebrew, ~/.local/bin, nvm…): the sessions and
// the explorer's git start from the daemon's PATH. Markers, because a chatty
// login shell prints its own lines around the value.
const WRITE_LOGIN_PATH = [
  `LP=$("\${SHELL:-/bin/zsh}" -lc 'printf "@@%s@@" "$PATH"' 2>/dev/null </dev/null | tr -d "\\n" | sed -n 's/.*@@\\(.*\\)@@.*/\\1/p')`,
  'for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" /usr/bin /bin /usr/sbin /sbin; do',
  '  case ":$LP:" in *":$d:"*) ;; *) LP="${LP:+$LP:}$d" ;; esac',
  'done',
  `printf '%s' "$LP" > "${AGENT_DIR_HOME}/login-path"`,
].join('\n');

/** (Re)writes the LaunchAgent and (re)starts the daemon. Prints OK_LAUNCHD. */
export function macRestartScript(): string {
  const b64 = Buffer.from(launchdPlist(), 'utf8').toString('base64');
  return [
    DOMAIN,
    `mkdir -p "$HOME/Library/LaunchAgents" "${AGENT_DIR_HOME}"`,
    WRITE_LOGIN_PATH,
    `echo '${b64}' | base64 -d > "$PL.new" && mv "$PL.new" "$PL" || { echo "cannot write $PL" >&2; exit 11; }`,
    'launchctl bootout "$D/$L" >/dev/null 2>&1 || true',
    // `bootout` can answer before the daemon has finished saving: bootstrapping
    // over it fails ("Operation already in progress").
    'i=0; while launchctl print "$D/$L" >/dev/null 2>&1 && [ $i -lt 100 ]; do sleep 1; i=$((i+1)); done',
    'launchctl enable "$D/$L" >/dev/null 2>&1 || true',
    'E=""; for n in 1 2 3 4 5; do E=$(launchctl bootstrap "$D" "$PL" 2>&1) && break; sleep 1; done',
    'i=0; while ! running && [ $i -lt 10 ]; do sleep 1; i=$((i+1)); done',
    'if running; then echo OK_LAUNCHD; exit 0; fi',
    'echo "launchd did not start the agent: $E" >&2; exit 12',
  ].join('\n');
}

/** Start it only if it is not running: never restarts a live daemon (§14.34). */
export function macEnsureRunningScript(): string {
  return [
    DOMAIN,
    'if running; then echo ALREADY; exit 0; fi',
    'launchctl print "$D/$L" >/dev/null 2>&1 || launchctl bootstrap "$D" "$PL" 2>&1',
    'launchctl kickstart "$D/$L" 2>&1',
    'i=0; while ! running && [ $i -lt 10 ]; do sleep 1; i=$((i+1)); done',
    'if running; then echo OK_LAUNCHD; exit 0; fi',
    'echo "launchd did not start the agent" >&2; exit 12',
  ].join('\n');
}

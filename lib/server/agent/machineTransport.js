/**
 * How the hub runs a command on a machine: over SSH, or right here.
 *
 * A machine row with `transport = 'local'` is the computer the hub itself runs
 * on. Everything above this module (agent link, installer, explorer streams,
 * shells) builds the SAME argv and remote command for both: the last ssh
 * argument IS the command, and a local machine runs that string in a shell
 * instead of handing it to `ssh`. So the two paths cannot drift, and a machine
 * on SSH gets byte-identical commands.
 *
 * ⚠ The local shell never inherits the hub's environment (`localEnv`): it
 * holds MASTER_PASSWORD, SESSION_SECRET… and whatever this shell starts (the
 * agent, hence every session and every tool it runs) would carry them.
 *
 * Plain CommonJS, like sshShared.js: the root server.js requires it.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');

const LOCAL_TRANSPORT = 'local';

/** @param {{transport?: string|null} | null | undefined} vps */
function isLocalMachine(vps) {
  return vps?.transport === LOCAL_TRANSPORT;
}

// What a login gives a user, and nothing the hub was configured with.
const ENV_KEEP = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR',
  'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'WSL_DISTRO_NAME', 'WSL_INTEROP', 'WSLENV', '__CF_USER_TEXT_ENCODING',
]);
const ENV_KEEP_PREFIX = /^(LC_|XDG_)|^(https?|no|all|ftp)_proxy$/i;

/** @param {Record<string, string|undefined>} [env] */
function localEnv(env = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (ENV_KEEP.has(k) || ENV_KEEP_PREFIX.test(k))) out[k] = v;
  }
  out.HOME = os.homedir();
  out.PATH = out.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  return out;
}

// The installer's scripts need `pipefail`: bash first (macOS ships 3.2), the
// system sh only where there is no bash (busybox has pipefail).
function localShell() {
  return ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].find((p) => fs.existsSync(p)) ?? '/bin/sh';
}

/**
 * @param {{transport?: string|null}} vps
 * @param {string[]} sshArgs  the full ssh argv, the remote command LAST
 * @param {import('node:child_process').SpawnOptions} options
 * @returns {{file: string, args: string[], options: any}} what to spawn
 */
function machineCommand(vps, sshArgs, options) {
  if (!isLocalMachine(vps)) return { file: 'ssh', args: sshArgs, options };
  const shell = localShell();
  return {
    file: shell,
    // --norc: node's pipes are sockets, so bash takes itself for an sshd child
    // and would run the user's ~/.bashrc (slow, chatty, or exec'ing another shell).
    args: [...(shell.endsWith('/bash') ? ['--norc'] : []), '-c', sshArgs[sshArgs.length - 1]],
    options: { ...options, cwd: os.homedir(), env: localEnv() },
  };
}

module.exports = { LOCAL_TRANSPORT, isLocalMachine, localEnv, localShell, machineCommand };

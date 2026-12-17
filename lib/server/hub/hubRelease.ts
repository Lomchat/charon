import 'server-only';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isVersionOutdated } from '@/lib/version';
import type { HubRelease } from '@/lib/types/api';

// The hub's own version, when the installer put it here (bin/charon.mjs sets
// CHARON_LAUNCHER and CHARON_VERSION): is there a newer release, and install
// it. A hub run from the sources has neither and answers null: git is its
// update.

const RELEASES = process.env.CHARON_RELEASE_URL || 'https://github.com/Lomchat/charon/releases';
const CHECK_EVERY_MS = 12 * 3600_000;

type State = { latest: string | null; checkedAt: number; updatingSince: number };
const g = globalThis as unknown as { __charonHubRelease?: State };
const state = (g.__charonHubRelease ??= { latest: null, checkedAt: 0, updatingSince: 0 });

async function refreshLatest(): Promise<void> {
  if (Date.now() - state.checkedAt < CHECK_EVERY_MS) return;
  state.checkedAt = Date.now();
  try {
    const url = `${RELEASES}/latest/download/VERSION`;
    const text = url.startsWith('file://')
      ? fs.readFileSync(new URL(url), 'utf8')
      : await fetch(url, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.text() : ''));
    if (/^\d+\.\d+\.\d+\s*$/.test(text)) state.latest = text.trim();
  } catch { /* offline: next time */ }
}

export async function hubRelease(): Promise<HubRelease | null> {
  const version = process.env.CHARON_VERSION;
  if (!version || !process.env.CHARON_LAUNCHER) return null;
  await refreshLatest();
  return {
    version,
    latest: state.latest && isVersionOutdated(version, state.latest) ? state.latest : null,
    // A failed update leaves this very process running: offer it again.
    updating: Date.now() - state.updatingSince < 5 * 60_000,
  };
}

/** `charon update`, outliving the restart it causes (KillMode=process). */
export function startHubUpdate(): boolean {
  const launcher = process.env.CHARON_LAUNCHER;
  if (!launcher) return false;
  if (Date.now() - state.updatingSince < 5 * 60_000) return true;
  state.updatingSince = Date.now();
  const log = fs.openSync(path.join(path.dirname(launcher), '..', '..', 'update.log'), 'a', 0o600);
  // Only what a terminal of this user would have: not this process's secrets.
  const env: Record<string, string> = {};
  for (const k of ['HOME', 'USER', 'PATH', 'SHELL', 'LANG', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'CHARON_HOME',
    'CHARON_RELEASE_URL', 'CHARON_NO_SERVICE', 'HTTPS_PROXY', 'https_proxy']) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  const child = spawn(launcher, ['update'], { detached: true, stdio: ['ignore', log, log], env: env as NodeJS.ProcessEnv });
  child.on('error', (e) => { console.error('[hub] update did not start:', e); state.updatingSince = 0; });
  child.on('exit', (code) => { if (code) { console.error(`[hub] update failed (exit ${code}), see update.log`); state.updatingSince = 0; } });
  child.unref();
  return true;
}

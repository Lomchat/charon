import 'server-only';
import fs from 'node:fs';
import os from 'node:os';
import { version } from '@/package.json';
import { inContainer } from '@/lib/server/agent/localMachine';
import { isVersionOutdated } from '@/lib/version';
import type { HubRelease } from '@/lib/types/api';

// Is there a newer Charon than the one running? `version` is bundled at build
// time: a `git pull` not yet built changes nothing. Charon only says so and
// gives the command; when to restart the hub is the owner's call.

const RELEASES = process.env.CHARON_RELEASE_URL || 'https://github.com/Lomchat/charon/releases';
const CHECK_EVERY_MS = 3600_000;
const RETRY_MS = 5 * 60_000;

type State = { latest: string | null; nextCheckAt: number };
const g = globalThis as unknown as { __charonHubRelease?: State };
const state = (g.__charonHubRelease ??= { latest: null, nextCheckAt: 0 });

async function refreshLatest(): Promise<void> {
  if (Date.now() < state.nextCheckAt) return;
  state.nextCheckAt = Date.now() + RETRY_MS;   // till this one answers
  try {
    // A release's own file, not GitHub's API: no rate limit, no token.
    const url = `${RELEASES}/latest/download/VERSION`;
    const text = url.startsWith('file://')
      ? fs.readFileSync(new URL(url), 'utf8')
      : await fetch(url, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.text() : ''));
    if (!/^\d+\.\d+\.\d+\s*$/.test(text)) return;
    state.latest = text.trim();
    state.nextCheckAt = Date.now() + CHECK_EVERY_MS;
  } catch { /* offline: soon again */ }
}

/** How THIS hub is updated, by how it was installed (docs/server.md). */
function updateCommand(): Pick<HubRelease, 'command' | 'thenRestart'> {
  const launcher = process.env.CHARON_LAUNCHER;   // set by bin/charon.mjs
  if (launcher) {
    // Typed on Windows, where the `charon` command is not.
    const wsl = process.platform === 'linux' && /microsoft/i.test(os.release());
    return { command: wsl ? `wsl.exe --exec ${launcher} update` : 'charon update', thenRestart: false };
  }
  if (inContainer()) return { command: 'git pull && docker compose up -d --build', thenRestart: false };
  return { command: 'git pull && npm ci && npm run build', thenRestart: true };
}

/** The newer release, or null when this hub runs the latest. */
export async function newerHubRelease(): Promise<HubRelease | null> {
  await refreshLatest();
  const { latest } = state;
  if (!latest || !isVersionOutdated(version, latest)) return null;
  return { version, latest, notesUrl: `${RELEASES}/tag/v${latest}`, ...updateCommand() };
}

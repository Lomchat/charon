import 'server-only';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, vps as vpsTable } from '@/lib/db';
import type { Vps } from '@/lib/db/schema';
import { AGENT_DIR_NAME } from './agentPaths.js';
import { LOCAL_TRANSPORT, isLocalMachine } from './machineTransport.js';
import { sshExec, shQuote } from '@/lib/server/hub/sshExec';

// The computer the hub runs on, as a machine of the fleet (§14.139). A row is
// local by its `transport`, never by its address: another hub's account or a
// container can answer on the same IP without being this user on this disk.

export function inContainer(): boolean {
  return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
}

/** Why this hub cannot offer its own computer, or null when it can. */
export function localUnavailableReason(): string | null {
  const forced = (process.env.CHARON_LOCAL_MACHINE ?? '').trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(forced)) return 'turned off on this hub (CHARON_LOCAL_MACHINE)';
  if (['1', 'true', 'yes', 'on'].includes(forced)) return null;
  // A container is thrown away with everything an agent would put in it.
  if (inContainer()) return 'this hub runs in a container';
  if (process.platform !== 'linux' && process.platform !== 'darwin') return `${process.platform} needs WSL2`;
  // A service sandbox (systemd ProtectHome=read-only): a local shell would live
  // in it too, and could neither install nor update the agent. SSH leaves it.
  try { fs.accessSync(os.homedir(), fs.constants.W_OK); } catch { return 'this hub runs in a sandbox that cannot write to its home'; }
  return null;
}

export function getLocalMachine(): Vps | null {
  return db.select().from(vpsTable).where(eq(vpsTable.transport, LOCAL_TRANSPORT)).get() ?? null;
}

/** The login the hub itself runs under: what a local session runs as. */
export function localUser(): string {
  try { return os.userInfo().username; } catch { return process.env.USER || 'user'; }
}

/** The addresses that mean "this computer". */
function ownAddresses(): Set<string> {
  return new Set(['127.0.0.1', 'localhost', '::1', os.hostname(), ...Object.values(os.networkInterfaces())
    .flatMap((list) => (list ?? []).map((a) => a.address))]);
}

/** SSH rows that LOOK like this computer (same address, same user): the ones
 *  worth offering the switch for. `provesSameMachine` decides. */
export function localCandidates(): string[] {
  if (localUnavailableReason() || getLocalMachine()) return [];
  const own = ownAddresses();
  const user = localUser();
  return db.select().from(vpsTable).all()
    .filter((v) => !isLocalMachine(v) && v.sshUser === user && own.has(v.ip))
    .map((v) => v.id);
}

/**
 * Does this SSH row end in the hub's own home directory? A random file written
 * here must be readable through SSH, under the same uid: an address proves
 * nothing (NAT, a container, another user), and a wrong yes would point a
 * machine's whole history at someone else's disk.
 */
export async function provesSameMachine(v: Vps): Promise<{ ok: true } | { ok: false; error: string }> {
  const dir = path.join(os.homedir(), AGENT_DIR_NAME);
  const token = randomBytes(16).toString('hex');
  const name = `.same-machine-${token}`;
  const file = path.join(dir, name);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, token, { mode: 0o600, flag: 'wx' });
    const r = await sshExec(v, `cat "$HOME"/${shQuote(`${AGENT_DIR_NAME}/${name}`)} && echo && id -u`, { timeoutMs: 15_000 });
    const [seen, uid] = r.stdout.trim().split('\n');
    if (!r.ok || seen !== token) {
      return { ok: false, error: 'this machine is not the computer Charon runs on, or runs under another user' };
    }
    if (Number(uid) !== os.userInfo().uid) return { ok: false, error: 'this machine signs in as another user than Charon' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

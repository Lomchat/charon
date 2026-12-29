// Sub-sessions: an agent's charon_peer `start_sub_session` reaches the hub as the
// transient `peer_spawn_request` event; the hub creates the child and answers
// the daemon with `peer_spawn_resolve`, which then delivers the task over the
// peer ledger. Limits and the mode ceiling are enforced on BOTH sides.
// `kill_sub_session` comes the same way (`peer_kill_request` → delete →
// `peer_kill_resolve`): a parent deletes only its OWN children, with their subtree.
import { posix } from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { db, agentSessions, vps as vpsTable } from '@/lib/db';
import type { AgentEvent, SessionMode } from '@/lib/server/agent/types';
import type { AgentKind, AntigravitySessionConfig, ClaudeSessionConfig, CodexSessionConfig, CursorSessionConfig, ProviderSessionConfig } from '@/lib/types/api';
import {
  PROVIDERS, asSessionProvider, isSessionMode, providerBackendState, sessionModes,
} from '@/lib/sessionCapabilities';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { publicAccounts } from '@/lib/server/accounts/store';
import type { ProviderAccount } from '@/lib/providerAccounts';
import { accountProfileId } from '@/lib/accountProfiles';
import { noteSessionViewed, settleAutoSleep } from './autoSleepState';
import { childUsageWarning } from './peerUsage';
import { isBackendEnabled } from './settings';

export const MAX_SUBSESSION_DEPTH = 3;
export const MAX_LIVE_SUBSESSIONS = 15;
/** Child statuses that still count against the parent's budget. */
export const LIVE_CHILD_STATUSES = ['starting', 'active', 'thinking', 'background', 'failed'] as const;

const REQUEST_TTL_MS = 5 * 60_000;
const MAX_ANCESTOR_WALK = 16;

// Process-wide (§14.106): module copies may load it more than once.
const g = globalThis as unknown as { __charonSpawnSeen?: Map<string, number> };
// Sessions being woken for a peer answer (`peer_wake`), one wake at a time.
const gw = globalThis as unknown as { __charonPeerWakes?: Set<string> };
const waking = (gw.__charonPeerWakes ??= new Set<string>());
const seen = (g.__charonSpawnSeen ??= new Map<string, number>());
// Spawns past their limit check but without a child row yet: counted with the
// live children so parallel requests cannot all pass before any row exists.
const gp = globalThis as unknown as { __charonSpawnPending?: Map<string, number> };
const pending = (gp.__charonSpawnPending ??= new Map<string, number>());
// Sessions a `kill_sub_session` is deleting: nothing is born under them, and a
// child a spawn past its check creates anyway is removed (no orphan).
const gd = globalThis as unknown as { __charonSubDying?: Set<string> };
const dying = (gd.__charonSubDying ??= new Set<string>());

function normalizedRank(modes: readonly string[], mode: string): number {
  const i = modes.indexOf(mode);
  return modes.length > 1 ? i / (modes.length - 1) : 0;
}

/**
 * The child's mode under its parent's ceiling. Each list runs least -> most
 * permissive; ranks are normalized to index/(len-1) so providers compare.
 * Requested + valid + within the ceiling => as asked; requested but higher =>
 * the highest allowed (clamped); not requested => the parent's mode (same
 * provider) or the highest child mode within the ceiling.
 */
export function childSpawnMode(opts: {
  parentKind: AgentKind; parentMode: string; childKind: AgentKind; requested?: string | null;
}): { mode: SessionMode; clamped: boolean } {
  const parentModes = sessionModes(opts.parentKind) as readonly string[];
  const childModes = sessionModes(opts.childKind) as readonly string[];
  // An unknown parent mode is treated as the least permissive.
  const ceiling = parentModes.includes(opts.parentMode)
    ? normalizedRank(parentModes, opts.parentMode) : 0;
  const highestAllowed = (): SessionMode => {
    let best = childModes[0];
    for (const m of childModes) if (normalizedRank(childModes, m) <= ceiling + 1e-9) best = m;
    return best as SessionMode;
  };
  const requested = opts.requested;
  if (requested && isSessionMode(opts.childKind, requested)) {
    if (normalizedRank(childModes, requested) <= ceiling + 1e-9) {
      return { mode: requested as SessionMode, clamped: false };
    }
    return { mode: highestAllowed(), clamped: true };
  }
  if (opts.childKind === opts.parentKind && childModes.includes(opts.parentMode)) {
    return { mode: opts.parentMode as SessionMode, clamped: false };
  }
  return { mode: highestAllowed(), clamped: false };
}

/** Number of ancestors above `parentId`'s chain plus the parent itself = the
 *  depth the NEW child would have (a root parent => 1). Bounded walk; a cycle
 *  or an over-long chain reads as too deep. */
export function newChildDepth(
  parentId: string, parentOf: (id: string) => string | null | undefined,
): number {
  let depth = 1;
  let cur: string | null | undefined = parentOf(parentId);
  const visited = new Set<string>([parentId]);
  while (cur) {
    if (visited.has(cur) || depth >= MAX_ANCESTOR_WALK) return MAX_ANCESTOR_WALK;
    visited.add(cur);
    depth++;
    cur = parentOf(cur);
  }
  return depth;
}

export function liveChildCount(parentId: string): number {
  return db.select({ id: agentSessions.id }).from(agentSessions)
    .where(and(
      eq(agentSessions.parentSessionId, parentId),
      eq(agentSessions.archived, 0),
      inArray(agentSessions.status, [...LIVE_CHILD_STATUSES]),
    )).all().length;
}

/** null = allowed, else the refusal. */
export function spawnLimitError(parentId: string): string | null {
  const depth = newChildDepth(parentId, (id) =>
    db.select({ p: agentSessions.parentSessionId }).from(agentSessions)
      .where(eq(agentSessions.id, id)).get()?.p);
  if (depth > MAX_SUBSESSION_DEPTH) {
    return `sub-session depth limit reached (max ${MAX_SUBSESSION_DEPTH} levels)`;
  }
  if (liveChildCount(parentId) + (pending.get(parentId) ?? 0) >= MAX_LIVE_SUBSESSIONS) {
    return `too many live sub-sessions for this session (max ${MAX_LIVE_SUBSESSIONS}): delete the finished ones with kill_sub_session first`;
  }
  return null;
}

/** Re-root the children of a deleted session; returns their ids. */
export function reparentChildren(parentId: string): string[] {
  const ids = db.select({ id: agentSessions.id }).from(agentSessions)
    .where(eq(agentSessions.parentSessionId, parentId)).all().map((r) => r.id);
  if (ids.length) {
    db.update(agentSessions).set({ parentSessionId: null })
      .where(eq(agentSessions.parentSessionId, parentId)).run();
  }
  return ids;
}

/** The parent's USER-CHOSEN construction keys only: never runtime/boot state
 *  (Cursor's persisted keys, remembered rules, account numbers). */
export function inheritableConfig(kind: AgentKind, raw: ProviderSessionConfig | null): ProviderSessionConfig | null {
  if (!raw) return null;
  const pick = <T extends object>(src: T, keys: readonly (keyof T)[]): Partial<T> => {
    const out: Partial<T> = {};
    for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
    return out;
  };
  const shared = ['accountProfile', 'customEndpoint', 'baseInstructions', 'developerInstructions'] as const;
  switch (kind) {
    case 'claude':
      return pick(raw as ClaudeSessionConfig, [...shared, 'skills', 'settingSources']);
    case 'codex':
      return pick(raw as CodexSessionConfig, [
        ...shared, 'configOverrides', 'summary', 'personality', 'serviceTier',
        'modelProvider', 'approvalsReviewer', 'permissionProfile',
      ]);
    case 'cursor':
      return pick(raw as CursorSessionConfig, [
        ...shared, 'settingSources', 'autoReview', 'tools', 'disallowedTools',
      ]);
    case 'antigravity':
      return pick(raw as AntigravitySessionConfig, ['accountProfile']);
    default:
      return null;
  }
}

/** The provider's account a spawn names, by its number (the logo badge) or the
 *  user's name for it. Unknown, ambiguous or signed out: refused with the
 *  choices, never another account instead. */
export function spawnAccount(
  kind: AgentKind, wanted: string, accounts: readonly ProviderAccount[] = publicAccounts(),
): ProviderAccount {
  const mine = accounts.filter((a) => a.provider === kind);
  const label = PROVIDERS[kind].label;
  const text = wanted.trim().toLowerCase();
  // "2", "#2", or the label it is shown under: "Claude 2".
  const number = /^#?(\d+)$/.exec(text.startsWith(`${label.toLowerCase()} `) ? text.slice(label.length + 1).trim() : text)?.[1];
  const named = mine.filter((a) => a.name.trim() && a.name.trim().toLowerCase() === text);
  const found = named.length === 1 ? named[0] : number ? mine.find((a) => a.number === Number(number)) : undefined;
  if (found && found.status !== 'expired') return found;
  const choices = mine.map((a) => `${a.number}${a.name.trim() ? ` (${a.name.trim()})` : ''}${a.status === 'expired' ? ' [signed out]' : ''}`);
  const why = found ? `${label} account ${found.number} is signed out: the user must sign in again in Charon`
    : named.length > 1 ? `several ${label} accounts are named "${wanted.trim()}": give its number`
      : `no ${label} account "${wanted.trim()}"`;
  throw new Error(`${why}. Accounts: ${choices.join(', ') || 'none'}`);
}

function pruneSeen(now: number) {
  for (const [k, t] of seen) if (now - t > REQUEST_TTL_MS) seen.delete(k);
}

function nameFromTask(task: string): string {
  const line = task.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

type SpawnRequest = Extract<AgentEvent, { event: 'peer_spawn_request' }>;

async function resolveRequest(parentId: string, ev: SpawnRequest) {
  const parent = db.select().from(agentSessions).where(eq(agentSessions.id, parentId)).get();
  if (!parent) throw new Error('parent session not found');
  if (parent.archived) throw new Error('parent session is archived');
  if (dying.has(parent.id)) throw new Error('parent session is being deleted');
  const client = getAgentClientForVpsId(parent.vpsId);
  if (client.status !== 'connected') throw new Error("the machine's agent is not connected");
  if (typeof ev.task !== 'string' || !ev.task.trim()) throw new Error('empty task');
  const limit = spawnLimitError(parent.id);
  if (limit) throw new Error(limit);
  pending.set(parent.id, (pending.get(parent.id) ?? 0) + 1);
  try {
    return await createChild(parent, ev, client);
  } finally {
    const left = (pending.get(parent.id) ?? 1) - 1;
    if (left > 0) pending.set(parent.id, left); else pending.delete(parent.id);
  }
}

async function createChild(
  parent: typeof agentSessions.$inferSelect, ev: SpawnRequest, client: ReturnType<typeof getAgentClientForVpsId>,
) {
  const kind: AgentKind = ev.provider ? asSessionProvider(ev.provider) : asSessionProvider(parent.kind);
  const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, parent.vpsId)).all();
  if (!v) throw new Error('vps not found');
  const backend = PROVIDERS[kind].backend;
  if (!isBackendEnabled(kind)) throw new Error(`${PROVIDERS[kind].label} is disabled`);
  if (backend.availability.blocksLaunch && providerBackendState(v as any, kind).available !== 1) {
    throw new Error(`${PROVIDERS[kind].label} is not available on this machine`);
  }

  // A child stays inside the parent's workspace: a mode's scope is relative to cwd.
  const parentCwd = posix.normalize(parent.cwd);
  const cwd = ev.cwd ? posix.resolve('/', ev.cwd) : parentCwd;
  if (!cwd.startsWith('/') || cwd.length > 4096 || cwd.includes('\0')) throw new Error('invalid cwd');
  if (cwd !== parentCwd && !cwd.startsWith(parentCwd.replace(/\/+$/, '') + '/')) {
    throw new Error("cwd must be the parent's directory or inside it");
  }

  const same = kind === parent.kind;
  const { mode, clamped } = childSpawnMode({
    parentKind: asSessionProvider(parent.kind), parentMode: parent.permissionMode,
    childKind: kind, requested: ev.mode,
  });
  const account = ev.account ? spawnAccount(kind, ev.account) : null;
  let config = same ? inheritableConfig(kind, JSON.parse(parent.providerConfig || 'null')) : null;
  // A named account leaves the parent's custom endpoint, whose model and effort
  // mean nothing there.
  const leavesEndpoint = !!account && !!(config as { customEndpoint?: unknown } | null)?.customEndpoint;
  if (account) {
    const { customEndpoint: _left, ...rest } = (config ?? {}) as Record<string, unknown>;
    config = { ...rest, accountProfile: account.id } as ProviderSessionConfig;
  }
  const inherits = same && !leavesEndpoint;
  const model = ev.model || (inherits ? parent.model : null) || null;
  const effort = ev.effort || (inherits ? parent.effort : null) || null;

  const { startNewSession } = await import('@/lib/server/agent/sessionOps');
  const stream = await startNewSession({
    vpsId: parent.vpsId, cwd, name: ev.name?.trim() || nameFromTask(ev.task), kind,
    permissionMode: mode, model, effort, sessionConfig: config,
    parentSessionId: parent.id,
    // A hidden session's children are born hidden (§14.118).
    hidden: parent.hidden === 1,
    // Asked for, or inherited: an unattended parent's children are too (§14.119).
    unattended: ev.unattended === true || parent.unattended === 1,
  });
  // Its parent went while it was being created: it goes too.
  if (dying.has(parent.id) || !db.select({ id: agentSessions.id }).from(agentSessions)
    .where(eq(agentSessions.id, parent.id)).get()) {
    const { deleteSession } = await import('@/lib/server/agent/sessionOps');
    await deleteSession(stream.id).catch(() => {});
    throw new Error('parent session was deleted');
  }
  const child = db.select({ handle: agentSessions.handle, providerConfig: agentSessions.providerConfig })
    .from(agentSessions).where(eq(agentSessions.id, stream.id)).get();
  // The account it really runs on; none on a custom endpoint.
  const on = publicAccounts().find((a) => a.id === accountProfileId(child?.providerConfig));
  return {
    session_id: stream.id, handle: child?.handle ?? null, provider: kind, mode, mode_clamped: clamped,
    ...(on ? { account: on.number } : {}), client,
  };
}

export async function handlePeerSpawnRequest(parentId: string, ev: SpawnRequest): Promise<void> {
  const now = Date.now();
  pruneSeen(now);
  if (!ev.request_id || seen.has(ev.request_id)) return;
  seen.set(ev.request_id, now);
  const client = (() => {
    try {
      const p = db.select({ vpsId: agentSessions.vpsId }).from(agentSessions)
        .where(eq(agentSessions.id, parentId)).get();
      return p ? getAgentClientForVpsId(p.vpsId) : null;
    } catch { return null; }
  })();
  let params: Record<string, unknown>;
  let createdId: string | null = null;
  try {
    const r = await resolveRequest(parentId, ev);
    const { client: _c, ...rest } = r;
    createdId = r.session_id;
    const warning = await childUsageWarning(r.session_id).catch(() => null);
    params = { request_id: ev.request_id, ok: true, ...rest, ...(warning ? { usage_warning: warning } : {}) };
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    console.warn(`[sub-sessions] spawn from ${parentId} refused: ${msg}`);
    params = { request_id: ev.request_id, ok: false, error: msg.slice(0, 300) };
  }
  // A created child nobody will task (daemon gave up, resolve failed) is removed.
  let delivered = false;
  try {
    if (client) {
      const r = await client.call<{ known?: boolean }>('peer_spawn_resolve', params);
      delivered = r?.known !== false;
    }
  } catch (e) {
    console.warn(`[sub-sessions] peer_spawn_resolve failed: ${(e as Error)?.message ?? e}`);
  }
  if (createdId && !delivered) {
    try {
      const { deleteSession } = await import('@/lib/server/agent/sessionOps');
      await deleteSession(createdId);
    } catch (e) {
      console.warn(`[sub-sessions] orphan child ${createdId} cleanup failed: ${(e as Error)?.message ?? e}`);
    }
  }
}

/** A peer answer (reply or failure) waits for this SLEEPING session, which
 *  ended its turn to wait for it (§14.93): resume it — the daemon injects the
 *  answer at its `ready`. An archived session stays asleep. */
export async function wakeForPeerAnswer(sessionId: string): Promise<void> {
  if (waking.has(sessionId)) return;
  const row = db.select({ status: agentSessions.status, archived: agentSessions.archived })
    .from(agentSessions).where(eq(agentSessions.id, sessionId)).get();
  if (!row || row.archived || row.status !== 'sleeping') return;
  waking.add(sessionId);
  try {
    const { resumeSession } = await import('@/lib/server/agent/sessionOps');
    await resumeSession(sessionId);
    console.log(`[sub-sessions] ${sessionId} woken for a peer answer`);
  } catch (e) {
    console.warn(`[sub-sessions] waking ${sessionId} for a peer answer failed: ${(e as Error)?.message ?? e}`);
  } finally {
    waking.delete(sessionId);
  }
}

/** A parent wrote to its own sub-session asleep: resume it, the daemon then
 *  delivers (§14.137). Only one the HUB put to sleep: a pause by hand holds. */
export async function wakeForParentMessage(parentId: string, childId: string): Promise<void> {
  const parentOf = (id: string) => db.select({ p: agentSessions.parentSessionId }).from(agentSessions)
    .where(eq(agentSessions.id, id)).get()?.p;
  let up = parentOf(childId);
  for (let hops = 0; up && up !== parentId && hops < MAX_ANCESTOR_WALK; hops++) up = parentOf(up);
  if (up !== parentId || !(await settleAutoSleep(childId))) return;
  // Its idle clock restarts: the next sweep must not beat the message.
  noteSessionViewed(childId, true);
  await wakeForPeerAnswer(childId);
}

/** `rootId` and every descendant, deepest first (a child goes before its
 *  parent, so no delete re-roots a row about to go). Bounded; a cycle stops. */
export function subtreeDeepestFirst(rootId: string, childrenOf: (id: string) => string[]): string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const walk = (id: string, depth: number) => {
    if (visited.has(id) || depth > MAX_ANCESTOR_WALK) return;
    visited.add(id);
    for (const c of childrenOf(id)) walk(c, depth + 1);
    order.push(id);
  };
  walk(rootId, 0);
  return order;
}

type KillRequest = Extract<AgentEvent, { event: 'peer_kill_request' }>;

/** Deletes the parent's sub-session `handle` and its own sub-sessions;
 *  returns the deleted handles. Ownership is the DB's `parentSessionId`. */
export async function killSubSession(parentId: string, rawHandle: unknown): Promise<string[]> {
  const parent = db.select({ vpsId: agentSessions.vpsId }).from(agentSessions)
    .where(eq(agentSessions.id, parentId)).get();
  if (!parent) throw new Error('parent session not found');
  const handle = typeof rawHandle === 'string' ? rawHandle.trim().replace(/^@/, '').toLowerCase() : '';
  if (!handle) throw new Error('missing handle');
  const child = db.select({ id: agentSessions.id, parentSessionId: agentSessions.parentSessionId })
    .from(agentSessions)
    .where(and(eq(agentSessions.vpsId, parent.vpsId), eq(agentSessions.handle, handle))).get();
  if (!child) throw new Error(`@${handle} not found`);
  if (child.parentSessionId !== parentId) throw new Error(`@${handle} is not one of your sub-sessions`);
  const { deleteSession } = await import('@/lib/server/agent/sessionOps');
  return deleteSubtree(child.id, async (id) => {
    const h = db.select({ h: agentSessions.handle }).from(agentSessions)
      .where(eq(agentSessions.id, id)).get()?.h;
    return (await deleteSession(id)).deleted ? h ?? id : null;
  });
}

const childIds = (id: string) => db.select({ id: agentSessions.id }).from(agentSessions)
  .where(eq(agentSessions.parentSessionId, id)).all().map((r) => r.id);

/** Deletes `rootId` and every descendant, deepest first (no delete re-roots a
 *  row about to go). The whole subtree is `dying` first: no spawn under it
 *  passes, and a child born meanwhile is found by the re-read before its
 *  parent goes. Returns what `deleteOne` named. */
export async function deleteSubtree(rootId: string, deleteOne: (id: string) => Promise<string | null>): Promise<string[]> {
  const marked = new Set(subtreeDeepestFirst(rootId, childIds));
  for (const id of marked) dying.add(id);
  const deleted: string[] = [];
  const visited = new Set<string>();
  const drop = async (id: string, depth: number): Promise<void> => {
    if (visited.has(id) || depth > MAX_ANCESTOR_WALK) return;
    visited.add(id);
    for (let kids = childIds(id).filter((k) => !visited.has(k)); kids.length > 0;
      kids = childIds(id).filter((k) => !visited.has(k))) {
      for (const k of kids) { marked.add(k); dying.add(k); await drop(k, depth + 1); }
    }
    const name = await deleteOne(id);
    if (name) deleted.push(name);
  };
  try {
    await drop(rootId, 0);
  } finally {
    for (const id of marked) dying.delete(id);
  }
  return deleted;
}

export async function handlePeerKillRequest(parentId: string, ev: KillRequest): Promise<void> {
  const now = Date.now();
  pruneSeen(now);
  if (!ev.request_id || seen.has(ev.request_id)) return;
  seen.set(ev.request_id, now);
  let params: Record<string, unknown>;
  try {
    const deleted = await killSubSession(parentId, ev.handle);
    console.log(`[sub-sessions] ${parentId} deleted ${deleted.join(', ')}`);
    params = { request_id: ev.request_id, ok: true, deleted };
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    console.warn(`[sub-sessions] delete from ${parentId} refused: ${msg}`);
    params = { request_id: ev.request_id, ok: false, error: msg.slice(0, 300) };
  }
  const vpsId = db.select({ vpsId: agentSessions.vpsId }).from(agentSessions)
    .where(eq(agentSessions.id, parentId)).get()?.vpsId;
  if (!vpsId) return;
  try {
    await getAgentClientForVpsId(vpsId).call('peer_kill_resolve', params);
  } catch (e) {
    console.warn(`[sub-sessions] peer_kill_resolve failed: ${(e as Error)?.message ?? e}`);
  }
}

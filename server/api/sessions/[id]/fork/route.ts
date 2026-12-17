import { randomBytes } from 'crypto';
import { and, asc, eq, max } from 'drizzle-orm';
import { accountProfileId, accountProfileNumber } from '@/lib/accountProfiles';
import { forkPending, parseForkJob, publicFork, type ForkJob } from '@/lib/forkJob';
import { db, agentSessions, sessionMessages, vps as vpsTable } from '@/lib/db';
import { isGlobalAccountId } from '@/lib/server/accounts/store';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { requireAccountProfile, readProfileStatus } from '@/lib/server/agent/accountProfiles';
import { allocateSessionHandle } from '@/lib/server/agent/sessionHandles';
import {
  deleteSession, emitGlobalSessionListChanged, emitGlobalSettingsChanged, getOrCreateStream,
  nextSessionPosition, parseProviderConfig, startNewSession,
} from '@/lib/server/agent/sessionOps';
import { completeFork, isForkCopying, startForkCopy } from '@/lib/server/hub/forkJobs';
import { anchorBefore, hasModelHistory, opensOnHandoff } from '@/lib/server/hub/forkTransports';
import { copySessionNotificationSettings } from '@/lib/server/hub/sessionNotifications';
import { requireApiSession } from '@/lib/server/session';
import {
  PROVIDERS, SESSION_PROVIDERS, asSessionProvider, isSessionEffort, isSessionProvider,
  type SessionMode, type SessionProvider,
} from '@/lib/sessionCapabilities';
import type { ProviderSessionConfig, SharedSessionConfig } from '@/lib/types/api';

/**
 * POST /api/sessions/[id]/fork
 * Checks, creates the branch and answers: its native conversation and the rest
 * of its rows follow in the background (forkJobs.ts, §14.94), what is sent
 * meanwhile is held. The source is never changed.
 */
type SourceSession = typeof agentSessions.$inferSelect;

/** The answer waits this long for the rows the first window shows. */
const TAIL_WAIT_MS = 1_500;

const refuse = (error: string, status = 400) => Response.json({ error }, { status });

function forkCutoff(sourceId: string, upToMessageId?: string): number | null {
  if (!upToMessageId) return null;
  const [anchor] = db.select({ rid: sessionMessages.id })
    .from(sessionMessages)
    .where(and(
      eq(sessionMessages.sessionId, sourceId),
      eq(sessionMessages.cliUuid, upToMessageId),
    )).all();
  return anchor?.rid ?? null;
}

/** A legacy `cutoffMessageId` (tabs from before `beforeMessageId`). Row ids are
 *  global, so a cut BETWEEN this session's rows names another session's row:
 *  any integer is a valid `id <= cutoff` bound. */
function numericCutoff(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id >= 0 ? id : null;
}

/** A fork point = BEFORE one of the source's own user rows (§14.94). */
function userRowBefore(sourceId: string, value: unknown): { id: number; createdAt: number } | null {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.select({ id: sessionMessages.id, createdAt: sessionMessages.createdAt }).from(sessionMessages)
    .where(and(eq(sessionMessages.sessionId, sourceId), eq(sessionMessages.id, id),
      eq(sessionMessages.role, 'user'))).get() ?? null;
}

/** The branch as the browser may see it (no raw provider config). */
function forkResponse(newId: string, sourceId: string): Response {
  const [row] = db.select().from(agentSessions).where(eq(agentSessions.id, newId)).all();
  return Response.json({
    ok: true, forkedFrom: sourceId,
    session: { ...row, providerConfig: undefined, forkJobJson: undefined, fork: publicFork(row?.forkJobJson),
      accountProfile: accountProfileId(row?.providerConfig),
      accountProfileNumber: accountProfileNumber(row?.providerConfig) },
  });
}

/**
 * The per-session notification override travels with the branch. Only the
 * TELEGRAM half is here — the browser half is localStorage on one device and
 * is copied client-side, next to where the branch is opened.
 */
function inheritNotifications(sourceId: string, newId: string): void {
  if (copySessionNotificationSettings(sourceId, newId)) emitGlobalSettingsChanged();
}

/** Same-provider branches keep runtime settings with every transport; cross-
 *  provider ones keep shared instructions/env and a compatible effort only:
 *  model ids, modes and provider-specific config do not cross (§14.94). */
function forkInheritance(source: SourceSession, targetKind: SessionProvider): {
  model?: string | null;
  fallbackModel?: string | null;
  effort: string | null;
  permissionMode?: SessionMode;
  sessionConfig: ProviderSessionConfig | null;
} {
  if (asSessionProvider(source.kind) === targetKind) {
    return {
      model: source.model,
      fallbackModel: source.fallbackModel,
      effort: source.effort,
      permissionMode: (source.permissionMode as SessionMode | null) ?? undefined,
      sessionConfig: parseProviderConfig(source.providerConfig),
    };
  }
  const config = parseProviderConfig(source.providerConfig) as SharedSessionConfig | null;
  const shared: SharedSessionConfig = {
    accountProfile: config?.accountProfile, accountProfileNumber: config?.accountProfileNumber,
    ...(config?.outputSchema != null ? { outputSchema: config.outputSchema } : {}),
    ...(config?.baseInstructions != null ? { baseInstructions: config.baseInstructions } : {}),
    ...(config?.developerInstructions != null ? { developerInstructions: config.developerInstructions } : {}),
    ...(config?.env ? { env: config.env } : {}),
  };
  return {
    effort: isSessionEffort(targetKind, source.effort) ? source.effort : null,
    sessionConfig: Object.keys(shared).length ? shared : null,
  };
}

/** Fork BEFORE the first message: nothing to inherit, so a fresh session with
 *  the branch's settings (and its prompt, if any). */
async function forkFresh(source: SourceSession, name: string, targetKind: SessionProvider, prompt?: string) {
  const newId = randomBytes(8).toString('hex');
  try {
    const stream = await startNewSession({
      sessionId: newId, vpsId: source.vpsId, cwd: source.cwd, name, kind: targetKind,
      ...forkInheritance(source, targetKind),
    });
    db.insert(sessionMessages).values({
      sessionId: newId, role: 'event', tsMs: Date.now(),
      content: JSON.stringify({ type: 'fork_point', fromId: source.id, fromName: source.name || null, targetKind, partial: true }),
    }).run();
    inheritNotifications(source.id, newId);
    if (prompt) await stream.sendUserMessage(prompt);
    emitGlobalSessionListChanged(newId);
    return forkResponse(newId, source.id);
  } catch (e: any) {
    try { await deleteSession(newId); } catch {}
    return refuse(String(e?.message || e));
  }
}

/** The branch's row, `starting`, its job written with it. A same-provider
 *  branch is the source's own configuration as stored; another provider's goes
 *  through the resolution every new session gets. */
async function createBranch(source: SourceSession, name: string, targetKind: SessionProvider, job: ForkJob): Promise<string> {
  const id = randomBytes(8).toString('hex');
  const forkJobJson = JSON.stringify(job);
  if (asSessionProvider(source.kind) !== targetKind) {
    await startNewSession({ sessionId: id, vpsId: source.vpsId, cwd: source.cwd, name, kind: targetKind,
      ...forkInheritance(source, targetKind), forkJob: forkJobJson });
    return id;
  }
  db.insert(agentSessions).values({
    id, vpsId: source.vpsId, cwd: source.cwd, name, kind: targetKind, status: 'starting', forkJobJson,
    handle: allocateSessionHandle(source.vpsId, { id, name, cwd: source.cwd }),
    permissionMode: source.permissionMode, model: source.model, fallbackModel: source.fallbackModel,
    effort: source.effort, providerConfig: source.providerConfig,
    lastUsedAt: Math.floor(Date.now() / 1000), position: nextSessionPosition(source.vpsId),
  }).run();
  return id;
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession();
  if (auth instanceof Response) return auth;
  const { id } = await params;
  const [source] = db.select({ id: agentSessions.id }).from(agentSessions).where(eq(agentSessions.id, id)).all();
  if (!source) return Response.json({ error: 'session not found' }, { status: 404 });
  // Every point is "before this user message", read from the hub alone: a
  // sleeping source has nothing native to ask, and POST resolves each
  // provider's own anchor from the row (§14.94).
  const points = db.select({ messageId: sessionMessages.id, prompt: sessionMessages.content,
    createdAt: sessionMessages.createdAt })
    .from(sessionMessages).where(and(eq(sessionMessages.sessionId, id),
      eq(sessionMessages.role, 'user'))).orderBy(asc(sessionMessages.id)).all()
    .map((p) => ({ ...p, prompt: p.prompt.slice(0, 100_000) }));
  return Response.json({ ok: true, points });
}


export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession();
  if (auth instanceof Response) return auth;
  const { id } = await params;
  const [source] = db.select().from(agentSessions).where(eq(agentSessions.id, id)).all();
  if (!source) return Response.json({ error: 'session not found' }, { status: 404 });
  const res = await startFork(source, await req.json().catch(() => ({})));
  // A refused fork leaves no row behind: its reason lives only in the
  // browser's modal unless it is written here.
  if (!res.ok) {
    const error = await res.clone().json().then((j) => j?.error).catch(() => null);
    console.warn(`[fork] ${id} (${source.kind}) → ${res.status}: ${String(error ?? '').slice(0, 300)}`);
  }
  return res;
}

async function startFork(source: SourceSession, body: any): Promise<Response> {
  const id = source.id;
  if (body?.targetKind != null && !isSessionProvider(body.targetKind)) {
    return refuse(`targetKind must be one of: ${SESSION_PROVIDERS.join(', ')}`);
  }
  // Its own history is still on the way: a branch of it would be cut short.
  if (forkPending(parseForkJob(source.forkJobJson)) || isForkCopying(id)) {
    return refuse('this branch is still being prepared', 409);
  }
  // Omitting the target keeps the fork on Claude — the historical contract.
  const targetKind = asSessionProvider(body?.targetKind);
  const sourceKind = asSessionProvider(source.kind);
  // `beforeMessageId` (a user row of this session) = the branch ends just
  // before that message. Native anchors are resolved HERE, per provider.
  const before = body?.beforeMessageId == null ? null : userRowBefore(id, body.beforeMessageId);
  if (body?.beforeMessageId != null && !before) return refuse('that message is not in this transcript');
  const fresh = !!before && !hasModelHistory(id, before.id);
  if (!source.nativeSessionId && !fresh) return refuse('this session has no transcript yet — send a message first');
  const upToMessageId = typeof body?.upToMessageId === 'string' ? body.upToMessageId : undefined;
  const requestedCutoff = body?.cutoffMessageId == null ? null : numericCutoff(body.cutoffMessageId);
  if (body?.cutoffMessageId != null && requestedCutoff == null) return refuse('invalid transcript cutoff');
  const cutoffId = before ? before.id - 1 : requestedCutoff ?? forkCutoff(id, upToMessageId);
  if (upToMessageId && cutoffId == null) return refuse('that message is not in this transcript');
  const name = typeof body?.name === 'string' && body.name.trim()
    ? body.name.trim()
    : `${source.name || 'session'} (${targetKind === sourceKind ? 'fork' : `${PROVIDERS[targetKind].label} fork`})`;
  const lastTurnId = typeof body?.lastTurnId === 'string' && body.lastTurnId ? body.lastTurnId : undefined;
  const rawPrompt = typeof body?.prompt === 'string' ? body.prompt : body?.replacementPrompt;
  const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim().slice(0, 100_000) : '';

  try {
    const sourceProfile = accountProfileId(source.providerConfig);
    const targetProfile = requireAccountProfile(source.vpsId, targetKind,
      body?.targetProfile ?? (targetKind === sourceKind ? sourceProfile : 'default'));
    // The hub owns its accounts' state (§14.115); asking the VPS is for the
    // legacy per-VPS profiles only (same rule as startNewSession).
    if (targetProfile.loggedIn === false) throw new Error('Sign in to the destination account first');
    if (targetProfile.number > 1 && !isGlobalAccountId(targetProfile.id)) {
      const auth = await readProfileStatus(source.vpsId, targetKind, targetProfile.id);
      if (!auth.logged_in) throw new Error('Sign in to the destination account first');
    }
    const config = { ...(parseProviderConfig(source.providerConfig) ?? {}),
      accountProfile: targetProfile.id, accountProfileNumber: targetProfile.number };
    const projected = { ...source, providerConfig: JSON.stringify(config) };
    if (fresh) return forkFresh(projected, name, targetKind, prompt);

    // What would only fail later, said before a branch exists.
    if (getAgentClientForVpsId(source.vpsId).status !== 'connected') return refuse('this machine is not connected');
    if (targetKind === 'codex') {
      const host = db.select({ codex: vpsTable.codexAvailable }).from(vpsTable).where(eq(vpsTable.id, source.vpsId)).get();
      if (host?.codex !== 1) return refuse('Codex is not available on this machine. Install or update the agent first.');
    }
    const boundId = cutoffId ?? db.select({ id: max(sessionMessages.id) }).from(sessionMessages)
      .where(eq(sessionMessages.sessionId, id)).get()?.id ?? 0;
    const job: ForkJob = {
      sourceId: id, sourceName: source.name || null, state: 'running', boundId, topId: 0, cutoffId,
      anchor: before ? anchorBefore(source, before.id) : lastTurnId ?? upToMessageId,
      ...(before ? { beforeTs: before.createdAt } : {}),
      ...(targetKind === sourceKind && sourceProfile !== targetProfile.id ? { otherAccount: true } : {}),
    };
    const handoff = opensOnHandoff(sourceKind, targetKind, job);
    if (handoff && prompt) job.prompt = prompt;

    const newId = await createBranch(projected, name, targetKind, job);
    const copy = startForkCopy(newId);
    inheritNotifications(id, newId);
    // Held until the branch can talk, then its first message.
    if (prompt && !handoff) await getOrCreateStream(newId)?.sendUserMessage(prompt);
    emitGlobalSessionListChanged(newId);
    completeFork(newId).catch(() => { /* the branch says why, and offers a retry */ });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([copy.tail, new Promise<void>((resolve) => { timer = setTimeout(resolve, TAIL_WAIT_MS); })]);
    clearTimeout(timer);
    return forkResponse(newId, id);
  } catch (e) { return refuse((e as Error).message); }
}

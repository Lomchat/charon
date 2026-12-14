import { randomBytes } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { accountProfileId, accountProfileNumber } from '@/lib/accountProfiles';
import { db, agentSessions, sessionMessages } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { invalidateSessionRowCaches } from '@/lib/server/agent/sessionRowCache';
import { allocateSessionHandle } from '@/lib/server/agent/sessionHandles';
import {
  emitGlobalSessionListChanged, emitGlobalSettingsChanged, emitGlobalTranscriptReset,
  nextSessionPosition, peekStream, resumeSession,
} from '@/lib/server/agent/sessionOps';
import { copySessionNotificationSettings } from '@/lib/server/hub/sessionNotifications';
import { applyHistoryChangesToRows, type HistoryChange } from '@/lib/server/hub/historyEdit';
import { agentFailure, historyAgentParams, rewriteNativeHistory } from '@/lib/server/hub/nativeHistoryRewrite';
import { forgetFirstUserMessage, syncAfter } from '@/lib/server/sync/sessionSummaries';
import { markSummaryDirty } from '@/lib/server/sync/syncBus';
import { PROVIDERS, asSessionProvider, supportsSessionCapability } from '@/lib/sessionCapabilities';

/**
 * GET  /api/sessions/[id]/history — what the model reads on resume (since the
 *      last compaction), from the NATIVE transcript (agent history_edit.py).
 * POST /api/sessions/[id]/history — save edits: sleep → rewrite the native
 *      file → resume → the same changes in SQLite; or `asNew`: a new session
 *      from the edited copy, the source untouched (§14.133).
 */

type SessionRow = typeof agentSessions.$inferSelect;

const APPLY_TIMEOUT_MS = 10 * 60_000;
const MAX_TEXT = 2_000_000;
const MAX_TOTAL_TEXT = 6_000_000;
const MAX_OPS = 5_000;

function refuse(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

function editable(id: string): { session: SessionRow } | Response {
  const [session] = db.select().from(agentSessions).where(eq(agentSessions.id, id)).all();
  if (!session) return refuse('session not found', 404);
  const kind = asSessionProvider(session.kind);
  if (!supportsSessionCapability(kind, 'historyEdit')) {
    return refuse(`${PROVIDERS[kind].label} history cannot be edited`);
  }
  if (session.archived) return refuse('unarchive the session before editing it', 409);
  if (!session.nativeSessionId) return refuse('this session has no history yet', 409);
  return { session };
}

const agentParams = historyAgentParams;

function agentError(e: unknown): Response {
  const f = agentFailure(e);
  return refuse(f.error, f.status);
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession();
  if (auth instanceof Response) return auth;
  const { id } = await params;
  const found = editable(id);
  if (found instanceof Response) return found;
  try {
    const r = await getAgentClientForVpsId(found.session.vpsId)
      .call('history_edit_read', agentParams(found.session), { timeoutMs: 120_000 }) as Record<string, unknown>;
    if (!r?.ok) return refuse(String(r?.error || 'the history could not be read'), r?.reason === 'missing' ? 404 : 400);
    return Response.json({ ...r, status: peekStream(id)?.status ?? found.session.status });
  } catch (e) { return agentError(e); }
}

type Body = { version: unknown; edits: Array<{ id: string; text: string }>; deletes: string[]; asNew: boolean; name: string | null };

function parseBody(raw: any): Body | string {
  const edits = Array.isArray(raw?.edits) ? raw.edits : [];
  const deletes = Array.isArray(raw?.deletes) ? raw.deletes : [];
  if (!raw?.version || typeof raw.version !== 'object') return 'version is required';
  if (edits.length + deletes.length === 0) return 'nothing to save';
  if (edits.length + deletes.length > MAX_OPS) return 'too many changes at once';
  let total = 0;
  for (const e of edits) {
    if (typeof e?.id !== 'string' || typeof e?.text !== 'string') return 'each edit needs an id and a text';
    if (e.text.length > MAX_TEXT) return 'an edited text is too long';
    total += e.text.length;
  }
  // One JSON-RPC line to the agent: its reader caps inbound lines at 16 MiB.
  if (total > MAX_TOTAL_TEXT) return 'too much edited text at once: save in several steps';
  if (deletes.some((d: unknown) => typeof d !== 'string')) return 'deletes must be item ids';
  const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : null;
  return { version: raw.version, edits, deletes, asNew: raw?.asNew === true, name };
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession();
  if (auth instanceof Response) return auth;
  const { id } = await params;
  const found = editable(id);
  if (found instanceof Response) return found;
  const body = parseBody(await req.json().catch(() => null));
  if (typeof body === 'string') return refuse(body);
  const res = body.asNew ? await saveAsNew(found.session, body) : await saveInPlace(found.session, body);
  if (!res.ok) {
    const error = await res.clone().json().then((j) => j?.error).catch(() => null);
    console.warn(`[history-edit] ${id} (${found.session.kind}) → ${res.status}: ${String(error ?? '').slice(0, 300)}`);
  }
  return res;
}

async function saveInPlace(session: SessionRow, body: Body): Promise<Response> {
  const res = await rewriteNativeHistory(session, body);
  if (!res.ok) return refuse(res.error, res.status);
  const rows = applyHistoryChangesToRows(session.id, res.changes);
  afterRowsChanged(session.id);
  return Response.json({ ok: true, ...rows, sync: syncAfter([session.id]) });
}

function afterRowsChanged(id: string): void {
  // The recap described the old last answer.
  db.update(agentSessions).set({ recapJson: null, promptSuggestionJson: null }).where(eq(agentSessions.id, id)).run();
  emitGlobalTranscriptReset(id, 'edit');
  forgetFirstUserMessage(id);
  markSummaryDirty(id);
  invalidateSessionRowCaches(id);
}

/** The source's visible rows, copied for the new session (like a fork).
 *  Anchors stay until the changes are matched, then go: they name the
 *  SOURCE's native entries. */
function copyRows(sourceId: string, newId: string): void {
  db.run(sql`
    INSERT INTO session_messages
      (session_id, role, content, wire_content, model, seq, cli_uuid, ts_ms, created_at, edited_at,
       assistant_final, snapshot_file_path, snapshot_phase, snapshot_tool_use_id, snapshot_truncated)
    SELECT ${newId}, role, content, wire_content, model, NULL, cli_uuid, ts_ms, created_at, edited_at,
       assistant_final, snapshot_file_path, snapshot_phase, snapshot_tool_use_id, snapshot_truncated
      FROM session_messages
     WHERE session_id = ${sourceId}
       AND NOT (role = 'event' AND (content LIKE '%"type":"endpoint_usage"%' OR content LIKE '%"type":"turn_usage"%'))
     ORDER BY id
  `);
}

async function saveAsNew(source: SessionRow, body: Body): Promise<Response> {
  const client = getAgentClientForVpsId(source.vpsId);
  const name = body.name ?? `${source.name || 'session'} (edited)`;
  let applied: { ok?: boolean; error?: string; reason?: string; native_id?: string; changes?: HistoryChange[] };
  try {
    applied = await client.call('history_edit_apply', {
      ...agentParams(source), version: body.version, edits: body.edits, deletes: body.deletes,
      as_new: true, title: name,
    }, { timeoutMs: APPLY_TIMEOUT_MS }) as typeof applied;
  } catch (e) { return agentError(e); }
  if (!applied?.ok || !applied.native_id) {
    return refuse(applied?.error || 'the edited copy could not be written', applied?.reason === 'stale' ? 409 : 400);
  }
  const newId = randomBytes(8).toString('hex');
  const handle = allocateSessionHandle(source.vpsId, { id: newId, name, cwd: source.cwd });
  db.insert(agentSessions).values({
    id: newId, nativeSessionId: applied.native_id, vpsId: source.vpsId, cwd: source.cwd, name, handle,
    kind: source.kind, status: 'sleeping', permissionMode: source.permissionMode,
    model: source.model, fallbackModel: source.fallbackModel, effort: source.effort,
    providerConfig: source.providerConfig, position: nextSessionPosition(source.vpsId),
  }).run();
  copyRows(source.id, newId);
  const rows = applyHistoryChangesToRows(newId, applied.changes ?? []);
  db.update(sessionMessages).set({ cliUuid: null }).where(eq(sessionMessages.sessionId, newId)).run();
  db.insert(sessionMessages).values({
    sessionId: newId, role: 'event', tsMs: Date.now(),
    content: JSON.stringify({ type: 'fork_point', fromId: source.id, fromName: source.name || null,
      targetKind: source.kind, edited: true }),
  }).run();
  if (copySessionNotificationSettings(source.id, newId)) emitGlobalSettingsChanged();
  let started = false;
  try { await resumeSession(newId); started = true; } catch {}
  emitGlobalSessionListChanged(newId);
  const [row] = db.select().from(agentSessions).where(eq(agentSessions.id, newId)).all();
  return Response.json({
    ok: true, ...rows, started,
    session: { ...row, providerConfig: undefined, accountProfile: accountProfileId(row?.providerConfig),
      accountProfileNumber: accountProfileNumber(row?.providerConfig) },
  });
}

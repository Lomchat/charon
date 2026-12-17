import { accountProfileId, accountProfileNumber } from '@/lib/accountProfiles';
import { desc, eq, and } from 'drizzle-orm';
import { db, agentSessions, vps as vpsTable } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { startNewSession, sweepExpiredInteractions } from '@/lib/server/agent/sessionOps';
import { annotateSessionRows } from '@/lib/server/hub/sessionList';
import { publishMatchingSummaries, reconcileAllSummaries } from '@/lib/server/sync/sessionSummaries';
import { currentRev, flushSummaries } from '@/lib/server/sync/syncBus';
import { checkSessionPath } from '@/lib/server/hub/sessionPath';
import { getBuiltPyzSha, getBuiltAgentVersion } from '@/lib/server/agent/builtPyzSha';
import { latestVersionsByKey } from '@/lib/server/hub/sdkSync';
import { autoUpdatingVpsIds } from '@/lib/server/hub/sdkWatch';
import type {
  AgentKind, ClaudeSessionConfig, SessionListItem, CodexSessionConfig, CursorSessionConfig,
  CursorSettingSource, ProviderSessionConfig,
} from '@/lib/types/api';
import { CURSOR_SETTING_SOURCES } from '@/lib/types/api';
import type { SessionMode } from '@/lib/server/agent/types';
import {
  PROVIDERS, asSessionProvider, isSessionMode, providerBackendState,
  unhandledProvider,
} from '@/lib/sessionCapabilities';
import { parseSettingSources } from '@/lib/settingSources';
import { isServiceTierId } from '@/lib/providerConfigFlags';
import { listVpsRuntimeSnapshots } from '@/lib/server/agent/vpsRuntimeSnapshot';
import { timeSection } from '@/lib/server/perf/loopLag';

// GET /api/sessions
// Query: ?vpsId= ?status= ?includeArchived=1
//
// The session SUMMARIES (CLAUDE.md §14.108; a superset of the old list row).
// No filter ⇒ the COMPLETE non-archived list, reconciled: every summary whose
// key changed behind the bus is published to the other tabs, and every
// session that left the list publishes `null` (I9 self-heal). A filter ⇒ the
// matching summaries only (never complete: no removal is published).
// `includeArchived=1` adds the matching ARCHIVED rows as plain annotated list
// items (`archived: 1`) — never built as summaries, never published (the
// ResumeModal lists and unarchives them from here). `sync` = the bus revision
// this answer reflects, read in the same synchronous section (I2).
export async function GET(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  return timeSection('session list GET', () => {
  try {
    const url = new URL(req.url);
    const filters: any[] = [];
    const vpsId = url.searchParams.get('vpsId');
    const status = url.searchParams.get('status');
    const includeArchived = url.searchParams.get('includeArchived') === '1';
    if (vpsId) filters.push(eq(agentSessions.vpsId, vpsId));
    if (status) filters.push(eq(agentSessions.status, status));

    // Provider deadlines keep running while no browser is connected; the
    // sweep publishes each expiry (C07). Then every pending summary mark is
    // flushed so the answer and `sync` agree (I2).
    sweepExpiredInteractions();
    flushSummaries();
    const vpsRuntime = listVpsRuntimeSnapshots();
    let sessions: SessionListItem[];
    if (!filters.length) {
      sessions = reconcileAllSummaries();
    } else {
      sessions = publishMatchingSummaries(db.select().from(agentSessions)
        .where(and(...filters, eq(agentSessions.archived, 0)))
        .orderBy(desc(agentSessions.createdAt), desc(agentSessions.id))
        .all());
    }
    if (includeArchived) {
      const archivedRows = db.select().from(agentSessions)
        .where(and(...filters, eq(agentSessions.archived, 1)))
        .orderBy(desc(agentSessions.createdAt), desc(agentSessions.id))
        .all();
      if (archivedRows.length) {
        sessions = [...sessions, ...annotateSessionRows(archivedRows, { vpsRuntime })]
          .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      }
    }
    const sync = currentRev();
    return Response.json({
      sessions,
      // SSE is the fast path for VPS state, but it is intentionally live-only.
      // A suspended tab can miss an update event, so every list poll also
      // carries this small authoritative snapshot and converges without F5.
      vpsRuntime,
      // Live staleness baselines, not only in the page seed: a
      // long-open tab kept comparing vps.agentPyzSha against a FROZEN
      // builtPyzSha, so after a hub deploy + fleet auto-update every tab
      // showed a phantom "update agent" until F5. The client refreshes them
      // from this poll (60s while visible + on every session_list_changed).
      meta: {
        builtPyzSha: getBuiltPyzSha(),
        builtAgentVersion: getBuiltAgentVersion(),
        // Every declared release line's latest, keyed by its registry
        // `latestKey` — the same shape `diagnoseVps` reads its opts in. Named
        // one by one, this object listed three of the four lines and the
        // fourth's staleness axis compared against `null`, i.e. was never
        // stale and never lit its update chip (§14.102).
        ...latestVersionsByKey(),
        autoUpdatingVpsIds: autoUpdatingVpsIds(),
      },
      sync,
    });
  } catch (e: any) {
    // Never let a transient DB hiccup surface as an unhandled 500 (which
    // returns an HTML error page that breaks the client's JSON parsing and
    // can cascade into a "stuck" UI). Log the real cause, return a clean,
    // retryable 503 — the client's 5s poll / sidebar refresh will retry.
    // eslint-disable-next-line no-console
    console.error('[api/sessions GET] failed:', e?.stack ?? e);
    return Response.json({ error: e?.message ?? String(e), sessions: [] }, { status: 503 });
  }
  });
}

function normalizeProviderConfig(kind: AgentKind, raw: unknown): ProviderSessionConfig | null {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('sessionConfig must be an object');
  const r = raw as Record<string, unknown>;
  const text = (value: unknown, max: number) => typeof value === 'string'
    ? value.trim().slice(0, max) || null : null;
  const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
    typeof value === 'string' && allowed.includes(value as T) ? value as T : null;
  const env: Record<string, string> = {};
  if (r.env && typeof r.env === 'object' && !Array.isArray(r.env)) {
    for (const [key, value] of Object.entries(r.env).slice(0, 64)) {
      if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && typeof value === 'string') env[key] = value.slice(0, 8192);
    }
  }
  let outputSchema: Record<string, unknown> | null = null;
  if (r.outputSchema != null) {
    if (typeof r.outputSchema !== 'object' || Array.isArray(r.outputSchema)) throw new Error('outputSchema must be a JSON object');
    if (JSON.stringify(r.outputSchema).length > 32_768) throw new Error('outputSchema is too large');
    outputSchema = r.outputSchema as Record<string, unknown>;
  }
  const shared = {
    accountProfile: typeof r.accountProfile === "string" ? r.accountProfile : undefined,
    outputSchema,
    baseInstructions: text(r.baseInstructions, 32_768),
    developerInstructions: text(r.developerInstructions, 32_768),
    env,
  };
  const names = (value: unknown, max: number, cap: number): string[] | null => (
    Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim()).filter(Boolean).slice(0, cap).map((v) => v.slice(0, max))
      : null
  );

  // ⚠ A `switch` with `unhandledProvider`, never `if claude … else codex`.
  // That shape is the §14.102 coercion one layer above `resolveProviderConfig`
  // (which gets it right): a `kind:'cursor'` body was parsed as a Codex config,
  // so its OWN fields — settings scope, auto-review, tool lists — were dropped
  // on the floor while Codex fields nobody sent were persisted on its row.
  switch (kind) {
    case 'claude': {
      let skills: ClaudeSessionConfig['skills'] = null;
      if (r.skills === 'all') skills = 'all';
      else if (Array.isArray(r.skills)) skills = names(r.skills, 256, 128) ?? [];
      else if (r.skills != null) {
        throw new Error('skills must be "all", an array of names, or null');
      }
      // Tri-state (§14.100): absent = "inherit the VPS / hub choice" and is
      // filled in by startNewSession; [] = the caller explicitly asked for
      // isolation. parseSettingSources throws on an unknown token, which the
      // POST handler already turns into a 400.
      const settingSources = parseSettingSources(r.settingSources);
      return {
        ...shared, skills, ...(settingSources === null ? {} : { settingSources }),
        ...(typeof r.ultracode === 'boolean' ? { ultracode: r.ultracode } : {}),
        ...(typeof r.fastMode === 'boolean' ? { fastMode: r.fastMode } : {}),
      };
    }
    case 'codex': {
      const codex: CodexSessionConfig = {
        ...shared,
        configOverrides: names(r.configOverrides, 2048, 64) ?? [],
        summary: pick(r.summary, ['auto', 'concise', 'detailed', 'none'] as const),
        personality: pick(r.personality, ['friendly', 'pragmatic', 'none'] as const),
        // Absent = the fleet default (`codex.default_service_tier`).
        ...(r.serviceTier === null || isServiceTierId(r.serviceTier) ? { serviceTier: r.serviceTier } : {}),
        ephemeral: r.ephemeral === true,
        modelProvider: text(r.modelProvider, 256),
        codexBin: text(r.codexBin, 4096),
        // Undefined means "inherit the fleet default"; startNewSession resolves
        // and persists it exactly once.
        approvalsReviewer: pick(r.approvalsReviewer, ['user', 'auto_review'] as const) ?? undefined,
        permissionProfile: text(r.permissionProfile, 256),
      };
      return codex;
    }
    case 'cursor': {
      // `shared` is deliberately NOT spread: `CursorSession` reads none of
      // base/developer instructions, output schema or env, so accepting them
      // would persist settings that silently do nothing (the wizard no longer
      // offers them either).
      const settingSources = Array.isArray(r.settingSources)
        ? (names(r.settingSources, 32, 8) ?? [])
          .filter((v): v is CursorSettingSource => CURSOR_SETTING_SOURCES.includes(v as CursorSettingSource))
        : null;
      const cursor: CursorSessionConfig = {
        ...(settingSources === null ? {} : { settingSources }),
        autoReview: typeof r.autoReview === 'boolean' ? r.autoReview : null,
        tools: names(r.tools, 128, 128),
        disallowedTools: names(r.disallowedTools, 128, 128),
      };
      return cursor;
    }
    case 'antigravity':
      // Like Cursor, `shared` is not spread: agy reads no instructions,
      // output schema or env from Charon — only which account runs it.
      return shared.accountProfile ? { accountProfile: shared.accountProfile } : {};
    default:
      return unhandledProvider(kind);
  }
}

// POST /api/sessions
// Body: { vpsId, cwd, name?, kind?, permissionMode?, model?, fallbackModel?, effort?,
//         sessionConfig?, endpoint?: { savedId, model? }, hidden?, strictModel?, unattended? }
export async function POST(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const body = await req.json();
  const vpsId = String(body.vpsId ?? '').trim();
  let cwd = String(body.cwd ?? '').trim();
  if (!vpsId || !cwd) {
    return Response.json({ error: 'vpsId, cwd required' }, { status: 400 });
  }
  if (cwd.length > 4096 || cwd.includes('\0')) return Response.json({ error: 'invalid path' }, { status: 400 });
  const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, vpsId)).all();
  if (!v) return Response.json({ error: 'vps not found' }, { status: 404 });

  // Agent-type discriminator (multi-agent). A Codex session needs the VPS to
  // actually run Codex (openai-codex importable, agent >= 0.15.0) — reject
  // early with a clear message otherwise (codexAvailable is 1 when available).
  const kind: AgentKind = asSessionProvider(body.kind);
  const backend = PROVIDERS[kind].backend;
  if (backend.availability.blocksLaunch
      && providerBackendState(v as any, kind).available !== 1) {
    return Response.json(
      { error: `${PROVIDERS[kind].label} is not available on this machine (the agent is too old to report it, or ${backend.packageName} is not installed).` },
      { status: 400 },
    );
  }

  // A valid explicit override wins. Omitted/invalid values are resolved in
  // startNewSession from the installation setting, with the safe source
  // fallback (Claude normal / Codex workspace-write).
  const permissionMode = isSessionMode(kind, body.permissionMode)
    ? body.permissionMode as SessionMode
    : undefined;
  // Normalize the per-session config. Empty strings → null so the default-
  // resolution path in startNewSession treats them as "inherit global default"
  // (claude.default_* or codex.default_*). Effort is forwarded as a raw string;
  // sessionOps validates it per-kind and silently drops invalid values
  // (consistent with the agent-side guard). fallbackModel is Claude-only.
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : null;
  const fallbackModel = typeof body.fallbackModel === 'string' && body.fallbackModel.length > 0
    ? body.fallbackModel : null;
  const effort = typeof body.effort === 'string' && body.effort.length > 0 ? body.effort : null;
  let sessionConfig: ProviderSessionConfig | null = null;
  try {
    // `providerConfig`/`codexConfig` (older names) stay accepted for tabs still
    // running a bundle from before a deploy; current UIs send `sessionConfig`.
    sessionConfig = normalizeProviderConfig(kind, body.sessionConfig ?? body.providerConfig ?? body.codexConfig);
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 400 });
  }
  // `endpoint: { savedId, model? }` = the session is BORN on a saved custom
  // endpoint. Applying one after create needs an idle resume, which a session
  // that never ran a turn cannot do. `effort` is then the endpoint's parameter set.
  let endpointModel: string | null = null;
  if (body.endpoint != null) {
    const raw = body.endpoint;
    if (typeof raw !== 'object' || Array.isArray(raw) || typeof raw.savedId !== 'string') {
      return Response.json({ error: 'endpoint must be { savedId, model? }' }, { status: 400 });
    }
    try {
      const { endpointForNewSession } = await import('@/lib/server/agent/endpointOps');
      const endpoint = await endpointForNewSession(vpsId, kind, raw.savedId,
        typeof raw.model === 'string' ? raw.model.trim().slice(0, 256) : null, effort);
      sessionConfig = { ...(sessionConfig ?? {}), customEndpoint: endpoint } as ProviderSessionConfig;
      endpointModel = endpoint.model;
    } catch (e) {
      const message = (e as Error).message;
      // An agent predating endpoints answers the capability probe -32601.
      return Response.json({
        error: /unknown method|no such method|method not found|-32601/i.test(message)
          ? 'Update the agent on this machine to use custom endpoints.' : message,
      }, { status: 400 });
    }
  }
  // §14.118: `hidden` = only the hidden view lists it, no Telegram/push;
  // `strictModel` (API) = no fallback model, another model stops the turn.
  for (const key of ['hidden', 'strictModel'] as const) {
    if (body[key] != null && typeof body[key] !== 'boolean') {
      return Response.json({ error: `${key} must be true or false` }, { status: 400 });
    }
  }
  try {
    const directory = await checkSessionPath(v, cwd, true);
    if (!directory.ok) return Response.json({ error: directory.error }, { status: 400 });
    cwd = directory.resolved ?? cwd;
    const stream = await startNewSession({
      vpsId, cwd,
      name: body.name ? String(body.name) : null,
      kind,
      permissionMode,
      model: endpointModel ?? model, fallbackModel, effort, sessionConfig,
      hidden: body.hidden === true, strictModel: body.strictModel === true, unattended: body.unattended === true,
    });
    const stored = db.select({ config: agentSessions.providerConfig }).from(agentSessions).where(eq(agentSessions.id, stream.id)).get();
    return Response.json({
      accountProfile: accountProfileId(stored?.config), accountProfileNumber: accountProfileNumber(stored?.config),
      id: stream.id, kind: stream.kind, status: stream.status, nativeSessionId: stream.nativeSessionId,
      vpsId, cwd, name: stream.name, permissionMode: stream.permissionMode,
      model: stream.model, fallbackModel: stream.fallbackModel, effort: stream.effort,
      hidden: body.hidden === true, strictModel: body.strictModel === true, unattended: body.unattended === true,
    });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}

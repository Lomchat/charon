import { and, eq, inArray } from 'drizzle-orm';
import { agentSessions, db, vps } from '@/lib/db';
import { json } from '@/lib/server/http/json';
import { requireApiSession } from '@/lib/server/session';
import { agentFor, failure, sessionContext } from '@/lib/server/hub/claudeMemory';
import {
  MEMORY_NOTE_TYPES,
  type ClaudeMemoryForgetBody, type ClaudeMemoryForgetResponse, type ClaudeMemoryResponse,
  type MemoryNote, type MemoryNoteType, type MemoryRule, type MemoryRuleScope,
} from '@/lib/types/api';

// GET  /api/vps/[id]/claude/memory?cwd=<folder>[&session=<id>]
// POST /api/vps/[id]/claude/memory  { cwd, sessionId?, file }  → forget one note
//
// Claude's auto-memory of the project holding `cwd` (agent claude_memory.py):
// the folder is computed ON THE VPS from the folder and the session's account
// home, never taken from the browser — forget deletes only inside it. The
// session also says which CLAUDE.md files it loads (its setting sources,
// §14.100) and lets a note's `originSessionId` name the Charon session that
// wrote it.

type AgentNote = {
  file: string; size: number; mtime: number; name: string | null; description: string | null;
  type: string | null; excerpt: string | null; in_index?: boolean; origin_session: string | null;
};
type AgentListing = {
  ok: boolean; error?: string; dir: string; real_dir: string; project: string; via: string;
  enabled: boolean; exists: boolean; notes: AgentNote[]; truncated: boolean;
  index: { exists: boolean; lines: number; bytes: number; max_lines?: number; max_bytes?: number; dangling?: string[] };
  rules: Array<{ scope: string; path: string; size: number; mtime: number }>;
};

function loadedBy(scope: MemoryRuleScope, sources: string[] | null): boolean | null {
  if (scope === 'managed') return true;
  if (!sources) return null;
  return sources.includes(scope);
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const url = new URL(req.url);
  const cwd = url.searchParams.get('cwd') ?? '';
  const sessionId = url.searchParams.get('session') || null;
  if (!cwd || cwd.length > 4096) return json<ClaudeMemoryResponse>({ ok: false, error: 'cwd required' });
  if (!db.select({ id: vps.id }).from(vps).where(eq(vps.id, id)).get()) {
    return Response.json({ error: 'vps not found' }, { status: 404 });
  }
  const client = agentFor(id);
  if (!client) return json<ClaudeMemoryResponse>({ ok: false, error: 'the agent is not connected' });
  const { account, sources } = sessionContext(id, sessionId);
  let r: AgentListing;
  try {
    r = await client.call<AgentListing>('claude_memory', { cwd, account });
  } catch (e) {
    return json<ClaudeMemoryResponse>({ ok: false, error: failure(e) });
  }
  if (!r.ok) return json<ClaudeMemoryResponse>({ ok: false, error: String(r.error ?? 'memory unavailable').slice(0, 200) });

  // Which Charon session wrote each note: its native id, on this VPS.
  const origins = [...new Set(r.notes.map((n) => n.origin_session).filter((v): v is string => !!v))];
  const byNative = new Map<string, { sessionId: string; name: string | null }>();
  for (let i = 0; i < origins.length; i += 400) {
    const rows = db.select({ id: agentSessions.id, name: agentSessions.name, nativeSessionId: agentSessions.nativeSessionId })
      .from(agentSessions)
      .where(and(eq(agentSessions.vpsId, id), inArray(agentSessions.nativeSessionId, origins.slice(i, i + 400))))
      .all();
    for (const row of rows) if (row.nativeSessionId) byNative.set(row.nativeSessionId, { sessionId: row.id, name: row.name });
  }
  const notes: MemoryNote[] = r.notes.map((n) => ({
    file: n.file, size: n.size, mtime: n.mtime, name: n.name, description: n.description,
    type: (MEMORY_NOTE_TYPES as readonly string[]).includes(n.type ?? '') ? n.type as MemoryNoteType : null,
    excerpt: n.excerpt, inIndex: !!n.in_index,
    origin: n.origin_session ? byNative.get(n.origin_session) ?? null : null,
  }));
  const rules: MemoryRule[] = r.rules
    .filter((x): x is typeof x & { scope: MemoryRuleScope } => ['managed', 'user', 'project', 'local'].includes(x.scope))
    .map((x) => ({ ...x, loaded: loadedBy(x.scope, sources) }));
  return json<ClaudeMemoryResponse>({
    ok: true, dir: r.dir, realDir: r.real_dir, project: r.project, via: r.via, enabled: r.enabled,
    exists: r.exists, notes, rules, truncated: !!r.truncated,
    index: {
      exists: r.index.exists, lines: r.index.lines, bytes: r.index.bytes,
      maxLines: r.index.max_lines ?? 200, maxBytes: r.index.max_bytes ?? 25_000,
      dangling: r.index.dangling ?? [],
    },
  });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  let body: Partial<ClaudeMemoryForgetBody>;
  try { body = await req.json(); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  const cwd = typeof body.cwd === 'string' ? body.cwd : '';
  const file = typeof body.file === 'string' ? body.file : '';
  if (!cwd || cwd.length > 4096 || !file || file.length > 1024) {
    return json<ClaudeMemoryForgetResponse>({ ok: false, error: 'cwd and file required' });
  }
  if (!db.select({ id: vps.id }).from(vps).where(eq(vps.id, id)).get()) {
    return Response.json({ error: 'vps not found' }, { status: 404 });
  }
  const client = agentFor(id);
  if (!client) return json<ClaudeMemoryForgetResponse>({ ok: false, error: 'the agent is not connected' });
  const { account } = sessionContext(id, typeof body.sessionId === 'string' ? body.sessionId : null);
  try {
    const r = await client.call<{ ok: boolean; error?: string; removed_lines?: number }>(
      'claude_memory_forget', { cwd, account, file });
    if (!r.ok) return json<ClaudeMemoryForgetResponse>({ ok: false, error: String(r.error ?? 'forget failed').slice(0, 200) });
    return json<ClaudeMemoryForgetResponse>({ ok: true, removedLines: r.removed_lines ?? 0 });
  } catch (e) {
    return json<ClaudeMemoryForgetResponse>({ ok: false, error: failure(e) });
  }
}

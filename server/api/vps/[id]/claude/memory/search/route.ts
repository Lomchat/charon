import { eq } from 'drizzle-orm';
import { db, vps } from '@/lib/db';
import { json } from '@/lib/server/http/json';
import { requireApiSession } from '@/lib/server/session';
import { agentFor, failure, sessionContext } from '@/lib/server/hub/claudeMemory';
import {
  MEMORY_NOTE_TYPES,
  type ClaudeMemorySearchResponse, type MemoryNoteType, type MemorySearchHit,
} from '@/lib/types/api';

// GET /api/vps/[id]/claude/memory/search?cwd=<folder>&q=<words>[&scope=all][&session=<id>]
//
// Words across the memory notes of the project holding `cwd`, or of every
// project of the session's account home (`scope=all`). The agent reads the
// notes (claude_memory.py § search) and answers ranked hits with the lines
// that match; read-only.

type AgentHit = {
  dir: string; project: string; current: boolean; file: string; name: string | null;
  description: string | null; type: string | null; mtime: number;
  snippets: Array<{ line: number; text: string; ranges: Array<[number, number]> }>;
};
type AgentSearch = {
  ok: boolean; error?: string; scope: string; hits: AgentHit[];
  scanned: number; folders: number; truncated: boolean;
};

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const url = new URL(req.url);
  const cwd = url.searchParams.get('cwd') ?? '';
  const query = (url.searchParams.get('q') ?? '').slice(0, 300);
  const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'project';
  const sessionId = url.searchParams.get('session') || null;
  if (!cwd || cwd.length > 4096) return json<ClaudeMemorySearchResponse>({ ok: false, error: 'cwd required' });
  if (!db.select({ id: vps.id }).from(vps).where(eq(vps.id, id)).get()) {
    return Response.json({ error: 'vps not found' }, { status: 404 });
  }
  const client = agentFor(id);
  if (!client) return json<ClaudeMemorySearchResponse>({ ok: false, error: 'the agent is not connected' });
  const { account } = sessionContext(id, sessionId);
  let r: AgentSearch;
  try {
    r = await client.call<AgentSearch>('claude_memory_search', { cwd, account, query, scope });
  } catch (e) {
    return json<ClaudeMemorySearchResponse>({ ok: false, error: failure(e, '0.164.0') });
  }
  if (!r.ok) return json<ClaudeMemorySearchResponse>({ ok: false, error: String(r.error ?? 'search failed').slice(0, 200) });
  const hits: MemorySearchHit[] = (r.hits ?? []).map((h) => ({
    dir: h.dir, project: h.project, current: !!h.current, file: h.file,
    name: h.name, description: h.description, mtime: h.mtime,
    type: (MEMORY_NOTE_TYPES as readonly string[]).includes(h.type ?? '') ? h.type as MemoryNoteType : null,
    snippets: (h.snippets ?? []).map((x) => ({ line: x.line, text: x.text, ranges: x.ranges ?? [] })),
  }));
  return json<ClaudeMemorySearchResponse>({
    ok: true, scope, hits, scanned: r.scanned ?? 0, folders: r.folders ?? 0, truncated: !!r.truncated,
  });
}

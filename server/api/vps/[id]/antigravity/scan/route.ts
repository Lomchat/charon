import { eq } from 'drizzle-orm';
import { db, vps as vpsTable, agentSessions } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import type { ScannedCodexSession } from '@/lib/types/api';

// Importable Antigravity conversations on this VPS — the Antigravity half of
// ResumeModal (§14.74), in the SAME row shape as the other scans. One store
// per box (`~/.gemini/antigravity-cli`, shared by every account and by the
// human's own `agy`), so one listing sees them all.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, id)).all();
  if (!v) return Response.json({ error: 'vps not found' }, { status: 404 });

  let rows: any[] = [];
  try {
    const client = getAgentClientForVpsId(id);
    const r = await client.call<{ ok?: boolean; sessions?: any[]; error?: string; reason?: string }>(
      'antigravity_list_sessions', {});
    if (!r?.ok) {
      return Response.json({
        ok: false, sessions: [],
        error: r?.error ?? 'could not list Antigravity conversations',
        reason: r?.reason ?? 'error',
      });
    }
    rows = r.sessions ?? [];
  } catch (e: any) {
    const tooOld = e?.code === -32601;
    return Response.json({
      ok: false, sessions: [], reason: tooOld ? 'unsupported' : 'error',
      error: tooOld ? 'agent too old to list Antigravity conversations — update the agent'
        : String(e?.message ?? e),
    });
  }

  // Hide what Charon already drives (a second row would fight to resume it).
  const known = new Set(
    db.select({ nativeId: agentSessions.nativeSessionId })
      .from(agentSessions).where(eq(agentSessions.vpsId, id)).all()
      .map((r) => r.nativeId).filter(Boolean) as string[],
  );
  const sessions: ScannedCodexSession[] = rows
    .filter((r) => typeof r?.id === 'string' && r.id && !known.has(r.id))
    .map((r) => {
      const updated = typeof r.updated_at === 'string' ? Date.parse(r.updated_at) : NaN;
      return {
        sessionId: String(r.id),
        cwd: String(r.cwd || ''),
        cwdLatest: String(r.cwd || ''),
        summary: String(r.title || '').slice(0, 200),
        aiTitle: String(r.title || '').slice(0, 200),
        lastPrompt: '',
        firstUserText: '',
        messageCount: 0,
        model: '',
        gitBranch: '',
        mtime: Number.isFinite(updated) ? Math.floor(updated / 1000) : 0,  // unix SECONDS
        size: 0,
        archived: false,
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return Response.json({ ok: true, sessions });
}

import { json } from '@/lib/server/http/json';
import { eq } from 'drizzle-orm';
import { db, vps } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { getAgentClientForVpsId } from '@/lib/server/agent/AgentClientPool';
import { AgentRpcError } from '@/lib/server/agent/types';
import type { FsUsageResponse } from '@/lib/types/api';

// GET /api/vps/[id]/fs/usage?root=<tree root>&path=<rel>
//
// Disk usage of one folder (agent `fs_usage`, fsusage.py, §14.136): its
// total, its subtree, largest files and extensions, walked by worker
// processes in parallel. Same containment as the tree (`root` bounds what
// `path` may spell). The agent bounds its walk in time (2 min, and says so
// with `partial`): the RPC timeout covers that plus a queue behind its two
// scan slots.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const url = new URL(req.url);
  const root = url.searchParams.get('root') ?? '';
  const path = url.searchParams.get('path') ?? '';
  if (!root || root.length > 4096 || path.length > 4096) {
    return json<FsUsageResponse>({ ok: false, error: 'root required' });
  }
  const [v] = db.select().from(vps).where(eq(vps.id, id)).all();
  if (!v) return Response.json({ error: 'vps not found' }, { status: 404 });

  const client = getAgentClientForVpsId(id);
  if (!client || client.status !== 'connected') {
    return json<FsUsageResponse>({ ok: false, error: 'the agent is not connected' });
  }
  try {
    const r = await client.call<Record<string, unknown>>('fs_usage', { root, path }, { timeoutMs: 150_000 });
    const {
      top_files: topFiles, skipped_mounts: skippedMounts, elapsed_ms: elapsedMs,
      partial_reason: partialReason, complete_above: completeAbove, ...rest
    } = r;
    return json<FsUsageResponse>({
      ...(rest as FsUsageResponse),
      ...(topFiles ? { topFiles: topFiles as FsUsageResponse['topFiles'] } : {}),
      ...(typeof skippedMounts === 'number' ? { skippedMounts } : {}),
      ...(typeof elapsedMs === 'number' ? { elapsedMs } : {}),
      ...(typeof completeAbove === 'number' ? { completeAbove } : {}),
      ...(partialReason ? { partialReason: partialReason as FsUsageResponse['partialReason'] } : {}),
    });
  } catch (e: unknown) {
    if (e instanceof AgentRpcError && e.code === -32601) {
      return json<FsUsageResponse>({ ok: false, unsupported: true, error: 'agent too old: update it to measure folders' });
    }
    const msg = e instanceof Error ? e.message : String(e);
    return json<FsUsageResponse>({ ok: false, error: msg.slice(0, 200) });
  }
}

import { requireApiSession } from '@/lib/server/session';
import { syncAfter } from '@/lib/server/sync/sessionSummaries';
import { resumeSession } from '@/lib/server/agent/sessionOps';
import { noteSessionViewed } from '@/lib/server/hub/autoSleepState';

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  // A human woke it: auto-sleep's idle clock restarts (§14.137).
  noteSessionViewed(id, true);
  try {
    const stream = await resumeSession(id);
    return Response.json({ ok: true, status: stream.status, sync: syncAfter([id]) });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}

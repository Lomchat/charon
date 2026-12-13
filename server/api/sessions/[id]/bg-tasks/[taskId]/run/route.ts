import { requireApiSession } from '@/lib/server/session';
import { workflowRunOf } from '@/lib/server/hub/workflowTranscript';

// GET /api/sessions/[id]/bg-tasks/[taskId]/run
// The run id (`wf_…`) a Claude workflow task launched, from its persisted
// launch receipt: what the Workflow tool's `resumeFromRunId` takes to resume a
// stopped or failed run (finished agents are not run again).
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; taskId: string }> },
) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id, taskId } = await params;
  const run = taskId ? workflowRunOf(id, taskId) : null;
  if (!run) return Response.json({ ok: false, error: 'No launch receipt names this workflow run.' }, { status: 404 });
  return Response.json({ ok: true, run });
}

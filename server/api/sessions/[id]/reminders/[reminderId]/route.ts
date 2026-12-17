import { requireApiSession } from '@/lib/server/session';
import { deleteReminder, makeReminderDue, updateReminder } from '@/lib/server/hub/reminderStore';
import { runRemindersDue } from '@/lib/server/hub/reminders';
import { syncAfter } from '@/lib/server/sync/sessionSummaries';

type Params = { params: Promise<{ id: string; reminderId: string }> };

// PATCH  { paused: boolean }: hold a reminder, or let it go on
//        { run: true }: send it now
// DELETE: cancel it, or dismiss one that was missed or failed
// (CLAUDE.md §14.142). Its text and its time are changed by asking the session.
export async function PATCH(req: Request, { params }: Params) {
  const auth = await requireApiSession();
  if (auth instanceof Response) return auth;
  const { id, reminderId } = await params;
  const body = await req.json().catch(() => null) as { paused?: unknown; run?: unknown } | null;
  try {
    if (body?.run === true) {
      makeReminderDue(id, reminderId);
      void runRemindersDue().catch((e) => console.warn('[reminders] run now failed:', e));
    } else if (typeof body?.paused === 'boolean') updateReminder(id, reminderId, { paused: body.paused });
    else return Response.json({ error: 'paused or run required' }, { status: 400 });
  } catch (e) {
    return Response.json({ error: (e as Error)?.message ?? String(e) }, { status: 404 });
  }
  return Response.json({ ok: true, sync: syncAfter([id]) });
}

export async function DELETE(_req: Request, { params }: Params) {
  const auth = await requireApiSession();
  if (auth instanceof Response) return auth;
  const { id, reminderId } = await params;
  try { deleteReminder(id, reminderId); } catch (e) {
    return Response.json({ error: (e as Error)?.message ?? String(e) }, { status: 404 });
  }
  return Response.json({ ok: true, sync: syncAfter([id]) });
}

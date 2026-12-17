import { requireApiSession } from '@/lib/server/session';
import { seedInitialData } from '@/lib/server/seed';
import { noteConnectionAttention, setConnectionFocus } from '@/lib/server/agent/eventConnections';
import { markLeftRead } from '@/lib/server/agent/shellNotify';
import { currentRev } from '@/lib/server/sync/syncBus';
import { noteSessionViewed } from '@/lib/server/hub/autoSleepState';
import { noteUserTimezone } from '@/lib/server/hub/reminderStore';

// POST /api/focus
// Body: { conn: string; sessionId: string | null; focusSeq: number;
//         visible?: boolean; attentive?: boolean; attentiveAgeMs?: number;
//         kind?: 'focus' | 'attention'; tz?: string }
// → { ok, applied, focus, focusSeq, sync } (kind 'focus'); { ok } (attention).
//
// Changes the focus of a multiplexed SSE connection (cf. /api/events).
// High-volume streaming (assistant_text, tool_*, edit_snapshot...) follows
// the new session without needing to close/reopen the SSE.
//
// The client must in parallel GET /api/sessions/[id] to fetch the
// persisted history of the new session — the SSE replays nothing.
//
// `kind:'attention'` = "a human is at this device" (input after an idle spell,
// then periodically): revives the conn's ATTENDED state. It reads nothing: a
// finish is read when an attended view LEAVES it (CLAUDE.md §14.47).
export async function POST(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  // Same cold-start safety net as GET /api/events (CLAUDE.md §14.45):
  // covers the rare ordering where a focus POST lands before the SSE GET after
  // a restart. Idempotent.
  try { seedInitialData(); } catch {}

  let body: any;
  try { body = await req.json(); } catch { return Response.json({ error: 'invalid json' }, { status: 400 }); }

  const conn = body?.conn;
  if (typeof conn !== 'string' || conn.length < 8) {
    return Response.json({ error: 'missing conn' }, { status: 400 });
  }
  const kind = body?.kind ?? 'focus';
  if (kind !== 'focus' && kind !== 'attention') {
    return Response.json({ error: "kind must be 'focus' or 'attention'" }, { status: 400 });
  }
  if (kind === 'attention') {
    // Focus itself is untouched, and nothing is read.
    const att = noteConnectionAttention(conn);
    // A human's browser says what time it is for them (§14.142).
    if (att.ok) noteUserTimezone(body?.tz);
    return Response.json({ ok: att.ok });
  }
  const sessionId = body?.sessionId;
  if (sessionId != null && typeof sessionId !== 'string') {
    return Response.json({ error: 'sessionId must be string or null' }, { status: 400 });
  }

  const focusSeq = Number(body?.focusSeq);
  if (!Number.isSafeInteger(focusSeq) || focusSeq < 1) {
    return Response.json({ error: 'focusSeq must be a positive integer' }, { status: 400 });
  }
  const visible = body?.visible !== false;
  // Absent (a pre-attention client) ⇒ undefined: that conn keeps "attended =
  // visible" and its POSTs acknowledge as they always did.
  const attentive = typeof body?.attentive === 'boolean' ? body.attentive as boolean : undefined;
  // Age of the client's last input: the proof is dated by it, not by this
  // POST (a re-POST without input must not extend the attention window).
  const ageRaw = Number(body?.attentiveAgeMs);
  const attentiveAgeMs = body?.attentiveAgeMs != null && Number.isFinite(ageRaw) && ageRaw >= 0 ? ageRaw : undefined;
  const { read, ...result } = setConnectionFocus(conn, sessionId ?? null, focusSeq, visible, { attentive, attentiveAgeMs });

  if (attentive && result.ok) noteUserTimezone(body?.tz);

  // Leaving is reading (§14.47): what an attended view just moved off is
  // read. Showing a finish acknowledges nothing — it stays lit until left.
  markLeftRead(read);
  // On a visible screen = in use: auto-sleep's idle clock restarts (§14.137).
  if (result.applied && visible && result.focus) noteSessionViewed(result.focus);

  // If `ok` is false: the connection does not exist (SSE not yet opened or
  // already closed). Not a fatal error — the client can retry (a proto-2
  // client reconnects its SSE). `sync`: the bus revision after the apply and
  // the read-acks (whose unread frames it covers).
  return Response.json({ ...result, sync: currentRev() });
}

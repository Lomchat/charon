import type { Msg } from './sessionTypes';

/** Resolve exact durable identities; a legacy handle is scoped to this VPS. */
export function peerSessionTarget(
  message: Msg,
  siblings: ReadonlyArray<{ id: string; handle: string }> = [],
): string | null {
  if (message.role === 'peer_status') {
    return message.peerTargetSessionId
      ?? siblings.find((session) => session.handle === message.peerTarget)?.id ?? null;
  }
  if (message.role === 'external') {
    return message.sourceSessionId
      ?? siblings.find((session) => session.handle === message.from)?.id ?? null;
  }
  return null;
}

/** The assistant rows of turns a received peer request OPENED (§14.93): its
 *  agent talk. Reconstructed from the full loaded transcript before applying
 *  visibility filters. Human/fork inputs and received replies end that
 *  context; a request read mid-turn opens none (the turn stays its opener's).
 *  Only `Msg.replyTo` says which row was SENT as the reply. */
export function peerRequestTurns(messages: readonly Msg[]): ReadonlyMap<string, string> {
  const turnOf = new Map<string, string>();
  let inputId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'forkpoint') inputId = null;
    else if (message.role === 'external') {
      if (message.midTurn) continue;
      inputId = message.replyTo || message.origin === 'charon_peer_reply' || message.expectsReply === false
        ? null : message.messageId ?? message.id;
    } else if (message.role === 'assistant' && inputId) turnOf.set(message.id, inputId);
  }
  return turnOf;
}

const NO_ROWS: ReadonlySet<string> = new Set();

/** The rows this session traded with other sessions (§14.93): agent talk,
 *  folded by default — what it received, what it sent, and the turns a
 *  received request opened. */
export function peerRowIds(
  messages: readonly Msg[],
  turnOf: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const rows = new Set<string>();
  const requests = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'external' && m.role !== 'peer_status') continue;
    rows.add(m.id);
    if (m.messageId) requests.add(m.messageId);
    if (m.role === 'external') requests.add(m.id);
  }
  if (requests.size) for (const [rowId, requestId] of turnOf) if (requests.has(requestId)) rows.add(rowId);
  return rows.size ? rows : NO_ROWS;
}

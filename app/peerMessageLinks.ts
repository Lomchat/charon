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

export function peerRequestTarget(message: Msg): string | null {
  return message.replyTo
    ?? (message.role === 'peer_status' && message.peerStatus === 'replied'
      ? message.messageId ?? null : null);
}

/** An assistant answers an incoming peer request, not a received peer reply.
 * Reconstruct from the full loaded transcript before applying visibility
 * filters. Human/fork inputs and received replies end that peer context. */
export function peerAssistantReplies(messages: readonly Msg[]): {
  replyToById: Map<string, string>; streamingReplyTo: string | null;
} {
  const replyToById = new Map<string, string>();
  let inputId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'forkpoint') inputId = null;
    else if (message.role === 'external') {
      inputId = message.replyTo || message.origin === 'charon_peer_reply' || message.expectsReply === false
        ? null : message.messageId ?? message.id;
    } else if (message.role === 'assistant') {
      const replyTo = message.replyTo ?? inputId;
      if (replyTo) replyToById.set(message.id, replyTo);
      // A page can begin after its input; the API supplies that durable anchor.
      if (message.replyTo) inputId = message.replyTo;
    }
  }
  return { replyToById, streamingReplyTo: inputId };
}

const NO_ROWS: ReadonlySet<string> = new Set();

/** The rows this session traded with its own sub-sessions (§14.93): agent
 *  talk, folded by default. The hub marks them (`subSession`); `subTree` (this
 *  session's sub-sessions) catches rows from before the mark. Replies to a
 *  sub-session's request count too. */
export function subSessionRowIds(
  messages: readonly Msg[],
  replyToById: ReadonlyMap<string, string>,
  subTree: ReadonlySet<string>,
  siblings: ReadonlyArray<{ id: string; handle: string }> = [],
): ReadonlySet<string> {
  const rows = new Set<string>();
  const requests = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'external' && m.role !== 'peer_status') continue;
    if (!m.subSession) {
      const peer = subTree.size ? peerSessionTarget(m, siblings) : null;
      if (!peer || !subTree.has(peer)) continue;
    }
    rows.add(m.id);
    if (m.messageId) requests.add(m.messageId);
    if (m.role === 'external') requests.add(m.id);
  }
  if (requests.size) for (const [rowId, requestId] of replyToById) if (requests.has(requestId)) rows.add(rowId);
  return rows.size ? rows : NO_ROWS;
}

// Reconstruction of a session state from messages persisted in the DB
// (used at mount, session switch, tab return).
//
// Used by the chat view (SessionView via useSessionStream). It was
// once duplicated identically on the old separate mobile view (since folded
// into the responsive `/`, CLAUDE.md §11) with a "copied from
// HubPanel.rebuildStateFromMessages" comment; extracting it here killed
// that fork.

import type {
  Msg, ToolCallEntry, EditSnapshot,
} from './sessionTypes';
import type { WorkerStatus } from '@/lib/server/hub/types';
import {
  applyBgTaskEvent, bgTasksToArray, isBgLaunchToolUse, markRunningBgTasksStale,
  type BgTask, type BgLaunchCandidate,
} from './bgTasks';
// Narrowed by the registry, never by `=== 'claude' || === 'codex'`: that test
// nulls a peer provider this build DOES know about, so after a refetch an
// inbound message from the newest backend lost its logo (§14.102).
import { DEFAULT_SESSION_PROVIDER, PROVIDERS, isSessionProvider, type SessionProvider } from '@/lib/sessionCapabilities';
import { appendThinkingMessage, closeThinkingMessage } from './thinkingMessages';
import { parseAsyncQuestion, resolveAsyncQuestionMessages } from '@/lib/asyncQuestions';
import { scheduledFireContent } from '@/lib/scheduledTasks';
import { providerNoticeContent } from '@/lib/providerNotice';
import { asPeerPending } from '@/lib/peerPending';
import { parseTurnLedger } from '@/lib/promptCache';

// Shape of a message as it comes from the `GET /api/sessions/[id]` API.
// Deliberately permissive (the `role` values in the DB are free-form strings).
export type PersistedMessage = {
  id: number;
  role: string;
  content: string;
  createdAt: number;
  // Assistant rows: API-confirmed model that produced the message (nullable).
  model?: string | null;
  // Assistant rows a stand-in answered: the model that should have (§14.143).
  substitutedFor?: string | null;
  assistantFinal?: number | null;
  // Assistant rows: the peer request this row was sent to as its reply.
  peerReplyTo?: string | null;
  // Final assistant rows: the turn's prompt-cache ledger (JSON TurnLedger).
  turnUsageJson?: string | null;
  // Set once the history editor changed the row (§14.133).
  editedAt?: number | null;
};

export type RebuiltSessionState = {
  messages: Msg[];
  status: WorkerStatus;
  toolCalls: ToolCallEntry[];
  edits: Map<string, EditSnapshot>;
  files: Set<string>;
  // Background tasks (Bash run_in_background / bg subagents) rebuilt from the
  // persisted bg_task 'event' rows — drives the BgTasks bar. cf. app/bgTasks.ts.
  bgTasks: BgTask[];
};

export function rebuildStateFromMessages(
  messages: PersistedMessage[],
  status: WorkerStatus,
  provider: SessionProvider = DEFAULT_SESSION_PROVIDER,
): RebuiltSessionState {
  const out: RebuiltSessionState = {
    messages: [],
    status,
    toolCalls: [],
    edits: new Map(),
    files: new Set(),
    bgTasks: [],
  };
  // Background-task registry, rebuilt from bg_task 'event' rows; the Bash
  // launch tool_use (run_in_background) contributes the command string.
  const bgMap = new Map<string, BgTask>();
  const bgLaunches = new Map<string, BgLaunchCandidate>();
  // Live plan events are keyed and replace their previous value.
  // Rebuild must preserve that invariant: the durable log can legitimately
  // contain several updates for one key (notably ThreadGoalUpdated), and
  // blindly appending all of them produced a wall of identical "goal
  // updated" cards after every reload.
  const messageIdxByLiveKey = new Map<string, number>();
  const replaceLiveMessage = (message: Msg) => {
    const previous = messageIdxByLiveKey.get(String(message.id));
    if (previous == null) {
      messageIdxByLiveKey.set(String(message.id), out.messages.length);
      out.messages.push(message);
    } else {
      out.messages[previous] = message;
    }
  };
  // SDK tool-use id (toolu_…) → index in out.toolCalls. Lets us re-pair the
  // persisted `tool_result` rows back onto their tool call so `result` is
  // restored — exactly what the live SSE path does. Without it every rebuilt
  // tool call stays "unresolved": the ThinkingBar then shows a stale tool from
  // a past turn whenever a new turn starts (it merely thinks, but the bar shows
  // the previous turn's last Read), and the ToolPanel loses all its results
  // after any refetch. See CLAUDE.md §14 gotcha 39.
  const toolIdxBySdkId = new Map<string, number>();
  const usedCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'async_question') {
      const q = parseAsyncQuestion(m.content);
      if (q) out.messages.push({ id: `question:${q.id}`, role: m.role, content: m.content, createdAt: m.createdAt });
      continue;
    }
    if (m.role === 'edit_snapshot') {
      try {
        const ev = JSON.parse(m.content);
        const key: string = ev.file_path;
        const cur = out.edits.get(key) ?? {
          toolUseId: ev.tool_use_id, filePath: key,
          before: null, after: null, truncated: !!ev.truncated,
        };
        if (ev.phase === 'before') {
          out.edits.set(key, { ...cur, before: ev.content, truncated: cur.truncated || !!ev.truncated });
        } else {
          // phase 'after' (Claude) OR 'diff' (Codex: unified diff in `diff`,
          // content null — usually stripped from the poll payload and refilled
          // by GET /edits as `after`). cf. CLAUDE.md §14.59.
          const after = ev.content ?? ev.diff ?? null;
          out.edits.set(key, { ...cur, after, truncated: cur.truncated || !!ev.truncated });
        }
        out.files.add(key);
      } catch {}
      continue;
    }
    if (m.role === 'event') {
      try {
        const ev = JSON.parse(m.content);
        if (ev.type === 'interaction_resolved' && ev.kind === 'question') {
          out.messages = resolveAsyncQuestionMessages(out.messages, ev.id, ev.outcome, ev.answers);
        }
        if (ev.type === 'bg_task') applyBgTaskEvent(bgMap, ev, m.createdAt, bgLaunches);
        if (ev.type === 'thinking') {
          out.messages = appendThinkingMessage(out.messages, {
            id: 'm' + m.id, role: 'thinking',
            content: String(ev.text ?? ''), createdAt: m.createdAt,
            ...(PROVIDERS[provider].thinkingDelivery === 'delta' ? { thinkingDelta: true } : {}),
          });
        }
        if (ev.type === 'turn_usage') out.messages = closeThinkingMessage(out.messages);
        // The CLI summarised everything above this point away. Our rows are
        // all still here — that is the difference worth showing: the history
        // is intact, the MODEL's memory of it is not.
        if (ev.type === 'compaction') {
          out.messages.push({
            id: 'm' + m.id, role: 'compaction',
            content: typeof ev.trigger === 'string' ? ev.trigger : '',
            createdAt: m.createdAt,
          });
        }
        if (ev.type === 'provider_notice') {
          out.messages.push({
            id: 'm' + m.id, role: 'provider_notice', content: providerNoticeContent(ev), createdAt: m.createdAt,
          });
        }
        // A scheduled task's prompt opened this turn (lib/scheduledTasks.ts).
        if (ev.type === 'scheduled_fire') {
          out.messages.push({
            id: 'm' + m.id, role: 'scheduled_fire', content: scheduledFireContent(ev), createdAt: m.createdAt,
          });
        }
        if (ev.type === 'structured_output') {
          const json = JSON.stringify(ev.value, null, 2);
          out.messages.push({
            id: 'm' + m.id, role: 'structured',
            content: `${ev.truncated ? '_Output truncated by the 512 KiB safety limit._\n\n' : ''}\`\`\`json\n${json}\n\`\`\``,
            createdAt: m.createdAt,
          });
        }
        if (ev.type === 'plan_update') {
          replaceLiveMessage({
            id: `plan:${String(ev.id ?? m.id)}`, role: 'plan',
            content: JSON.stringify(ev), createdAt: m.createdAt,
          });
        }
        // Historical tool_activity rows are intentionally ignored. They are
        // control-plane state, not messages from the user or agent.
        // The branch point. Everything above was inherited from the session
        // this one was forked from — the model has it too, which is the whole
        // reason we copied it — and everything below belongs to this branch.
        if (ev.type === 'fork_point') {
          out.messages.push({
            id: 'm' + m.id, role: 'forkpoint',
            content: typeof ev.fromName === 'string' ? ev.fromName : '',
            createdAt: m.createdAt,
            from: typeof ev.fromId === 'string' ? ev.fromId : null,
          });
        }
        // A turn driven by another agent, not by the user.
        if (ev.type === 'external_message') {
          out.messages.push({
            id: 'm' + m.id, role: 'external',
            content: String(ev.text ?? ''), createdAt: m.createdAt,
            from: typeof ev.from === 'string' ? ev.from : null,
            fromProvider: isSessionProvider(ev.fromProvider) ? ev.fromProvider : null,
            sourceSessionId: typeof ev.sourceSessionId === 'string' ? ev.sourceSessionId : null,
            origin: typeof ev.origin === 'string' ? ev.origin : null,
            expectsReply: typeof ev.expectsReply === 'boolean' ? ev.expectsReply : null,
            messageId: typeof ev.messageId === 'string' ? ev.messageId : null,
            conversationId: typeof ev.conversationId === 'string' ? ev.conversationId : null,
            replyTo: typeof ev.replyTo === 'string' ? ev.replyTo : null,
            ...(ev.midTurn === true ? { midTurn: true } : {}),
          });
        }
        if (ev.type === 'peer_message_status' && typeof ev.messageId === 'string') {
          const peerStatus = ['accepted', 'processing', 'replied', 'delivered', 'failed', 'timed_out']
            .includes(String(ev.status)) ? ev.status : 'failed';
          replaceLiveMessage({
            id: `peer:${ev.messageId}`, role: 'peer_status',
            content: String(ev.text ?? ''), createdAt: m.createdAt,
            messageId: ev.messageId,
            conversationId: typeof ev.conversationId === 'string' ? ev.conversationId : null,
            peerStatus,
            peerTarget: typeof ev.target === 'string' ? ev.target : null,
            peerTargetSessionId: typeof ev.targetSessionId === 'string' ? ev.targetSessionId : null,
            peerError: typeof ev.error === 'string' ? ev.error : null,
            fromProvider: isSessionProvider(ev.targetProvider) ? ev.targetProvider : null,
            peerPending: asPeerPending(ev.pending),
            ...(typeof ev.replyId === 'string' ? { peerReplyId: ev.replyId } : {}),
          });
        }
      } catch {}
      continue;
    }
    if (m.role === 'thinking') {
      out.messages.push({
        id: 'm' + m.id, role: 'thinking',
        content: m.content, createdAt: m.createdAt,
      });
      continue;
    }
    if (m.role === 'tool_use') {
      let parsed: { id?: string; name?: string; input?: { file_path?: unknown } } | null = null;
      try { parsed = JSON.parse(m.content); } catch {}
      if (parsed) {
        // The SDK id when present and not yet used in this rebuild — the id
        // the live `tool_use`/`tool_result` frames carry, so a live result
        // still resolves its call after a refetch (R4 F7) — else 'h'+rowid
        // (a replayed duplicate or an id-less row stays React-key unique).
        const sdkId = typeof parsed.id === 'string' && parsed.id ? parsed.id : null;
        const callId = sdkId && !usedCallIds.has(sdkId) ? sdkId : 'h' + m.id;
        usedCallIds.add(callId);
        const idx = out.toolCalls.push({
          id: callId,
          name: parsed.name ?? '',
          input: parsed.input,
          startedAt: m.createdAt,
        }) - 1;
        // Key the pairing map by the SDK tool id carried in the content (a
        // duplicate's call keeps 'h'+rowid, so the call id alone can't match).
        if (typeof parsed.id === 'string') toolIdxBySdkId.set(parsed.id, idx);
        const fp = parsed.input?.file_path;
        if (fp) out.files.add(String(fp));
        // Background launch → keep the command for the bg_task 'started'
        // correlation (tool_use_id). cf. app/bgTasks.ts.
        if (typeof parsed.id === 'string' && isBgLaunchToolUse(parsed.name, parsed.input)) {
          const inp: any = parsed.input;
          bgLaunches.set(parsed.id, {
            command: typeof inp?.command === 'string' ? inp.command : null,
            description: typeof inp?.description === 'string' ? inp.description : null,
          });
        }
      }
      out.messages.push({
        id: 'm' + m.id, role: m.role,
        content: m.content, createdAt: m.createdAt,
      });
      continue;
    }
    if (m.role === 'tool_result') {
      // Re-pair the result onto its tool call (mirror of the live tool_result
      // handler in useSessionStream). Keeps `result` populated across a
      // full refetch so currentTool / ThinkingBar and the ToolPanel stay right.
      try {
        const parsed = JSON.parse(m.content);
        const idx = toolIdxBySdkId.get(parsed.tool_use_id);
        if (idx !== undefined && out.toolCalls[idx]) {
          out.toolCalls[idx] = {
            ...out.toolCalls[idx],
            result: { content: String(parsed.content ?? ''), isError: !!parsed.is_error },
          };
        }
      } catch {}
      out.messages.push({
        id: 'm' + m.id, role: m.role,
        content: m.content, createdAt: m.createdAt,
      });
      continue;
    }
    if (m.role === 'provider_notice') {
      let ev: Record<string, unknown> = {};
      try { ev = JSON.parse(m.content); } catch {}
      out.messages.push({ id: 'm' + m.id, role: m.role, content: providerNoticeContent(ev), createdAt: m.createdAt });
      continue;
    }
    // user / assistant / system / others
    out.messages.push({
      id: 'm' + m.id, role: m.role,
      content: m.content, createdAt: m.createdAt,
      // Carry the per-message model stamp through (assistant rows; null
      // elsewhere) so the bubble header chip survives every refetch.
      model: m.model ?? null,
      ...(m.substitutedFor ? { substitutedFor: m.substitutedFor } : {}),
      assistantFinal: m.assistantFinal ?? null,
      ...(m.editedAt ? { edited: true } : {}),
      ...(m.role === 'assistant' && m.turnUsageJson ? { turnUsage: parseTurnLedger(m.turnUsageJson) } : {}),
      ...(m.role === 'assistant' && m.peerReplyTo ? { replyTo: m.peerReplyTo } : {}),
    });
  }
  // A non-running session cannot notify anymore: its CLI process (and the
  // background children) are gone — running tasks are stale, not running.
  if (status === 'sleeping' || status === 'error' || status === 'killed') {
    markRunningBgTasksStale(bgMap);
  }
  out.bgTasks = bgTasksToArray(bgMap);
  return out;
}

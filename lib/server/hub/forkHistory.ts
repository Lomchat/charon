import { orderChronologically } from './messageOrder';

/** Rows that carry conversation state worth handing to another model.
 * Event markers and edit snapshots remain UI/audit side channels. */
export const FORK_MODEL_ROLES = [
  'user', 'assistant', 'tool_use', 'tool_result', 'user_question', 'async_question',
] as const;

export type ForkHistoryRow = {
  id: number;
  role: string;
  content: string;
  tsMs?: number | null;
};

export type CodexHistoryItem = {
  type: 'message';
  role: 'user' | 'assistant';
  content: Array<{
    type: 'input_text' | 'output_text';
    text: string;
  }>;
};

const ITEM_TEXT_BYTES = 12 * 1024;
export const FORK_RPC_BATCH_BYTES = 48 * 1024;
export const FORK_RPC_BATCH_ITEMS = 64;

function jsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function printable(value: unknown): string {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value ?? ''); }
}

/** Turn Charon's provider-neutral rows into raw Responses message items.
 *
 * User/assistant prose keeps its original role. Claude tool traffic has no
 * portable tool-call schema (Read/Bash/Edit are not Codex function calls), so
 * it becomes explicitly-labelled assistant history. This preserves the facts
 * without fabricating live Codex calls or unmatched call ids.
 */
export function codexItemsFromForkHistory(rows: ForkHistoryRow[]): CodexHistoryItem[] {
  const items: CodexHistoryItem[] = [];
  for (const row of orderChronologically(rows)) {
    let role: 'user' | 'assistant';
    let text = row.content;
    if (row.role === 'user') {
      role = 'user';
    } else if (row.role === 'assistant') {
      role = 'assistant';
    } else if (row.role === 'tool_use') {
      role = 'assistant';
      const parsed = jsonObject(row.content);
      const name = typeof parsed?.name === 'string' ? parsed.name : 'tool';
      text = `[Historical tool call: ${name}]\n${printable(parsed?.input ?? row.content)}`;
    } else if (row.role === 'tool_result') {
      role = 'assistant';
      const parsed = jsonObject(row.content);
      const failed = parsed?.is_error === true ? ' (failed)' : '';
      text = `[Historical tool result${failed}]\n${printable(parsed?.content ?? row.content)}`;
    } else if (row.role === 'user_question' || row.role === 'async_question') {
      role = 'assistant';
      const parsed = jsonObject(row.content);
      text = `[Historical question to the user]\n${printable(parsed?.questions ?? row.content)}`;
    } else {
      continue;
    }
    if (!text) continue;
    for (const part of splitUtf8(text, ITEM_TEXT_BYTES)) {
      items.push({
        type: 'message',
        role,
        content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: part }],
      });
    }
  }
  return items;
}

/** Split without cutting a UTF-8 code point. Unlike String.slice-by-length,
 * this also keeps a worst-case emoji-only item below the RPC byte ceiling. */
export function splitUtf8(text: string, maxBytes: number): string[] {
  if (!text) return [];
  if (!Number.isFinite(maxBytes) || maxBytes < 4) throw new Error('maxBytes must be at least 4');
  if (text.length * 3 <= maxBytes || Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const buf = Buffer.from(text, 'utf8');
  const out: string[] = [];
  for (let at = 0; at < buf.length;) {
    let end = Math.min(at + maxBytes, buf.length);
    // Back off a continuation byte: never inside a code point.
    while (end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
    out.push(buf.toString('utf8', at, end));
    at = end;
  }
  return out;
}

/** Pack params below the daemon's 64 KiB line limit, leaving ample room for
 * the outer JSON-RPC envelope added by AgentClient. */
export function batchCodexHistoryItems(
  sessionId: string,
  items: CodexHistoryItem[],
  maxBytes = FORK_RPC_BATCH_BYTES,
): CodexHistoryItem[][] {
  const batches: CodexHistoryItem[][] = [];
  let batch: CodexHistoryItem[] = [];
  const envelope = Buffer.byteLength(JSON.stringify({ session_id: sessionId, items: [] }), 'utf8');
  let size = envelope;
  for (const item of items) {
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;   // its comma
    if (envelope + bytes > maxBytes) throw new Error('one history item exceeds the RPC batch limit');
    if (batch.length === FORK_RPC_BATCH_ITEMS || size + bytes > maxBytes) {
      batches.push(batch);
      batch = [];
      size = envelope;
    }
    batch.push(item);
    size += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

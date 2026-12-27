import 'server-only';
import { rawSqlite } from '@/lib/db';
import { getSetting } from '@/lib/server/hub/settings';
import { timeSection } from '@/lib/server/perf/loopLag';
import { deriveMessageStorage } from './messageWire';

// Old tool outputs (Settings › General › Storage, off by default): in a session
// nobody wrote in or opened for IDLE_DAYS, an output longer than KEEP_BYTES
// keeps its start and its end; the middle is deleted FOR GOOD. Everything else
// stays: messages, answers, tool calls, file diffs, short outputs. The freed
// pages are reused by new rows (the file stops growing, it does not shrink:
// VACUUM stays offline maintenance, §14.109).

export const TRIM_TOOL_OUTPUTS_SETTING = 'storage.trim_tool_outputs';
const IDLE_DAYS = 30;
/** Stored characters below which an output is left alone (a trimmed one is
 *  shorter: never trimmed twice). */
const KEEP_BYTES = 4096;
const EDGE = 1000;

const SLICE_MS = 8;
const PASS_EVERY_MS = 6 * 3_600_000;
const FIRST_PASS_MS = 20 * 60_000;

/** The trimmed row's JSON, or null when there is nothing to trim. */
export function trimmedToolResult(raw: string): string | null {
  let row: { content?: unknown };
  try { row = JSON.parse(raw); } catch { return null; }
  if (!row || typeof row.content !== 'string' || row.content.length <= KEEP_BYTES) return null;
  const cut = row.content.length - 2 * EDGE;
  return JSON.stringify({
    ...row,
    content: `${row.content.slice(0, EDGE)}\n\n… ${cut.toLocaleString('en-US')} characters deleted (session idle for ${IDLE_DAYS} days) …\n\n${row.content.slice(-EDGE)}`,
  });
}

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One pass over the idle sessions, in ≤ SLICE_MS slices. */
export async function trimOldToolOutputs(now = Date.now()): Promise<{ rows: number; chars: number }> {
  const done = { rows: 0, chars: 0 };
  const enabled = () => getSetting(TRIM_TOOL_OUTPUTS_SETTING) === 'true';
  if (!enabled()) return done;
  const sqlite = rawSqlite();
  const cutoff = now - IDLE_DAYS * 86_400_000;
  // Asked again before every write: a session that woke up keeps the rest.
  const idle = sqlite.prepare(`SELECT 1 FROM agent_sessions s WHERE s.id = ?
    AND s.status NOT IN ('starting', 'thinking') AND coalesce(s.last_viewed_ms, 0) < ?
    AND s.created_at * 1000 < ? AND NOT EXISTS (
      SELECT 1 FROM session_messages m WHERE m.session_id = s.id AND m.ts_ms >= ?)`);
  // The (session, role, snapshot…, id) index: tool rows only, in id order.
  const next = sqlite.prepare(`SELECT id, length(content) AS size FROM session_messages
    WHERE session_id = ? AND role = 'tool_result' AND snapshot_file_path IS NULL AND snapshot_phase IS NULL
      AND id > ? ORDER BY id LIMIT 200`);
  const read = sqlite.prepare('SELECT content FROM session_messages WHERE id = ?').pluck();
  const write = sqlite.prepare('UPDATE session_messages SET content = ?, wire_content = ? WHERE id = ?');
  const ids = sqlite.prepare('SELECT id FROM agent_sessions').pluck().all() as string[];
  for (const id of ids) {
    let after = 0;
    for (;;) {
      if (!enabled() || !idle.get(id, cutoff, cutoff, cutoff)) break;
      const rows = next.all(id, after) as Array<{ id: number; size: number }>;
      if (!rows.length) break;
      timeSection('trim:tool-outputs', () => sqlite.transaction(() => {
        const started = performance.now();
        for (const row of rows) {
          after = row.id;
          if (row.size > KEEP_BYTES) {
            const raw = read.get(row.id) as string | undefined;
            const kept = raw == null ? null : trimmedToolResult(raw);
            if (kept != null) {
              write.run(kept, deriveMessageStorage('tool_result', kept).wireContent, row.id);
              done.rows++;
              done.chars += raw!.length - kept.length;
            }
          }
          if (performance.now() - started >= SLICE_MS) return;
        }
      })());
      await breathe();
    }
    await breathe();
  }
  if (done.rows) console.log(`[storage] ${done.rows} old tool output(s) trimmed, ${(done.chars / 1_048_576).toFixed(1)} MB freed`);
  return done;
}

type TrimTimer = { timer: ReturnType<typeof setTimeout> | null; running: boolean };

/** Every PASS_EVERY_MS; `soon` = the switch was just turned on. */
export function armToolOutputTrim(soon = false): void {
  const g = globalThis as unknown as { __charonToolOutputTrim?: TrimTimer };
  const state = (g.__charonToolOutputTrim ??= { timer: null, running: false });
  if (state.timer && !soon) return;
  if (state.timer) clearTimeout(state.timer);
  const tick = () => {
    state.timer = setTimeout(tick, PASS_EVERY_MS);
    state.timer.unref?.();
    if (state.running) return;
    state.running = true;
    trimOldToolOutputs().catch((e) => console.warn('[storage] trim failed:', e))
      .finally(() => { state.running = false; });
  };
  state.timer = setTimeout(tick, soon ? 1_000 : FIRST_PASS_MS);
  state.timer.unref?.();
}

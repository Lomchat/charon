import 'server-only';
import { createHash } from 'crypto';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { db, sessionMessages } from '@/lib/db';
import { deriveMessageStorage } from './messageWire';

/**
 * The history editor's half in SQLite (§14.133). The agent rewrote the NATIVE
 * transcript and answers what changed; each change is found among this
 * session's rows and applied the same way, so the chat shows what the model
 * now reads.
 *
 * Rows are matched by identity first (Claude's `cliUuid`, tool ids), then by
 * TEXT nearest in time: a row may hold several native blocks (the hub flushes
 * a bubble at its own boundaries), and copied fork rows carry no anchor. A
 * change with no row is counted, never guessed.
 */

export type HistoryChange = {
  op: 'edit' | 'delete';
  role: 'user' | 'assistant' | 'thinking' | 'tool' | 'summary';
  old?: string;
  old_sha: string;
  new?: string;
  ts?: number | null;
  uuid?: string;
  item_id?: string;
  turn_id?: string;
  tool_id?: string;
  /** Codex: the app-server items a deleted call ran (Charon's tool rows). */
  tool_item_ids?: string[];
};

export type HistoryRowsResult = { updated: number; deleted: number; unmatched: number };

type Row = { id: number; role: string; content: string; cliUuid: string | null; tsMs: number | null; createdAt: number };
type Candidate = Row & { text: string; used: boolean };

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const rowTs = (r: Row) => r.tsMs ?? r.createdAt * 1000;
// A row this far from the native line is not it (clocks: agent vs hub).
const NEAR_MS = 30 * 60_000;

function thinkingText(content: string): string | null {
  try {
    const parsed = JSON.parse(content);
    return parsed?.type === 'thinking' && typeof parsed.text === 'string' ? parsed.text : null;
  } catch { return null; }
}

function loadCandidates(sessionId: string, role: 'user' | 'assistant' | 'thinking'): Candidate[] {
  const base = db.select({
    id: sessionMessages.id, role: sessionMessages.role, content: sessionMessages.content,
    cliUuid: sessionMessages.cliUuid, tsMs: sessionMessages.tsMs, createdAt: sessionMessages.createdAt,
  }).from(sessionMessages);
  const rows: Row[] = role === 'thinking'
    ? base.where(and(eq(sessionMessages.sessionId, sessionId), eq(sessionMessages.role, 'event'),
      like(sessionMessages.content, '{"type":"thinking"%'))).all()
    : base.where(and(eq(sessionMessages.sessionId, sessionId), eq(sessionMessages.role, role))).all();
  const out: Candidate[] = [];
  for (const r of rows) {
    const text = role === 'thinking' ? thinkingText(r.content) : r.content;
    if (text != null) out.push({ ...r, text, used: false });
  }
  return out;
}

type Match = { row: Candidate; how: 'exact' | 'inside' | 'wraps' };

function nearest(rows: Candidate[], ts: number | null | undefined, limit: number | null): Candidate | null {
  let best: Candidate | null = null;
  let bestGap = Infinity;
  for (const r of rows) {
    const gap = ts == null ? 0 : Math.abs(rowTs(r) - ts);
    if (limit != null && ts != null && gap > limit) continue;
    if (gap < bestGap) { best = r; bestGap = gap; }
  }
  return best;
}

function findTextRow(rows: Candidate[], c: HistoryChange): Match | null {
  const free = rows.filter((r) => !r.used);
  if (c.uuid) {
    const byUuid = free.find((r) => r.cliUuid === c.uuid);
    if (byUuid) {
      if (byUuid.text === c.old || sha(byUuid.text) === c.old_sha) return { row: byUuid, how: 'exact' };
      if (c.old && byUuid.text.includes(c.old)) return { row: byUuid, how: 'inside' };
    }
  }
  const exact = free.filter((r) => (c.old != null ? r.text === c.old : sha(r.text) === c.old_sha));
  const e = nearest(exact, c.ts, null);
  if (e) return { row: e, how: 'exact' };
  const old = c.old?.trim();
  if (!old) return null;
  const inside = nearest(free.filter((r) => r.text.includes(old)), c.ts, NEAR_MS);
  if (inside) return { row: inside, how: 'inside' };
  // A prompt the agent wrapped (attachment paths, peer envelope) holds the row.
  if (c.role === 'user') {
    const wraps = nearest(free.filter((r) => r.text.trim().length >= 8 && old.includes(r.text.trim())), c.ts, NEAR_MS);
    if (wraps) return { row: wraps, how: 'wraps' };
  }
  return null;
}

function writeText(row: Candidate, role: 'user' | 'assistant' | 'thinking', text: string, editedAt: number): void {
  const content = role === 'thinking' ? JSON.stringify({ ...JSON.parse(row.content), text }) : text;
  db.update(sessionMessages)
    .set({ content, ...deriveMessageStorage(row.role, content), editedAt })
    .where(eq(sessionMessages.id, row.id)).run();
  row.text = text;
  row.content = content;
}

function deleteRows(ids: number[]): number {
  let n = 0;
  for (let i = 0; i < ids.length; i += 400) {
    n += db.delete(sessionMessages).where(inArray(sessionMessages.id, ids.slice(i, i + 400))).run().changes;
  }
  return n;
}

/** Rows (tool_use, tool_result, edit_snapshot) of the given tool ids. */
function toolRows(sessionId: string, toolIds: string[]): Array<{ id: number; role: string; content: string }> {
  if (!toolIds.length) return [];
  const out: Array<{ id: number; role: string; content: string }> = [];
  for (let i = 0; i < toolIds.length; i += 300) {
    const ids = toolIds.slice(i, i + 300);
    const list = sql.join(ids.map((x) => sql`${x}`), sql`, `);
    out.push(...db.select({ id: sessionMessages.id, role: sessionMessages.role, content: sessionMessages.content })
      .from(sessionMessages)
      .where(and(eq(sessionMessages.sessionId, sessionId), sql`(
        (${sessionMessages.role} = 'tool_use' AND json_extract(${sessionMessages.content}, '$.id') IN (${list}))
        OR (${sessionMessages.role} = 'tool_result' AND json_extract(${sessionMessages.content}, '$.tool_use_id') IN (${list}))
        OR (${sessionMessages.role} = 'edit_snapshot' AND ${sessionMessages.snapshotToolUseId} IN (${list})))`))
      .all());
  }
  return out;
}

/** Apply the agent's `changes` to this session's rows, in ONE transaction. */
export function applyHistoryChangesToRows(sessionId: string, changes: HistoryChange[], now = Date.now()): HistoryRowsResult {
  const result: HistoryRowsResult = { updated: 0, deleted: 0, unmatched: 0 };
  db.transaction(() => {
    const pools = new Map<string, Candidate[]>();
    const pool = (role: 'user' | 'assistant' | 'thinking') => {
      let rows = pools.get(role);
      if (!rows) { rows = loadCandidates(sessionId, role); pools.set(role, rows); }
      return rows;
    };
    for (const c of changes) {
      if (c.role === 'summary') continue; // no row: Charon shows a marker, not the text
      if (c.role === 'tool') {
        const ids = [...new Set([c.tool_id, ...(c.tool_item_ids ?? [])].filter((x): x is string => !!x))];
        const rows = toolRows(sessionId, ids);
        if (!rows.length) { result.unmatched += 1; continue; }
        if (c.op === 'delete') {
          result.deleted += deleteRows(rows.map((r) => r.id));
          continue;
        }
        const res = rows.find((r) => r.role === 'tool_result');
        if (!res || c.new == null) { result.unmatched += 1; continue; }
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(res.content); } catch { result.unmatched += 1; continue; }
        const content = JSON.stringify({ ...parsed, content: c.new });
        db.update(sessionMessages)
          .set({ content, ...deriveMessageStorage('tool_result', content), editedAt: now })
          .where(eq(sessionMessages.id, res.id)).run();
        result.updated += 1;
        continue;
      }
      if (c.role === 'thinking' && !c.old?.trim()) continue; // hidden reasoning: never shown, no row
      const rows = pool(c.role);
      const match = findTextRow(rows, c);
      if (!match) { result.unmatched += 1; continue; }
      const { row, how } = match;
      const old = c.old ?? '';
      if (c.op === 'edit' && c.new != null) {
        const next = how === 'inside' ? row.text.replace(old.trim(), c.new) : c.new;
        writeText(row, c.role, next, now);
        result.updated += 1;
      } else if (c.op === 'delete') {
        const rest = how === 'inside' ? row.text.replace(old.trim(), '').trim() : '';
        if (rest) {
          writeText(row, c.role, rest, now);
          result.updated += 1;
        } else {
          row.used = true;
          result.deleted += deleteRows([row.id]);
        }
      }
    }
  });
  return result;
}

/** What the agent needs to find a session's transcript: its account and env. */
export function historyEditConfig(config: unknown): Record<string, unknown> {
  const c = (config && typeof config === 'object' ? config : {}) as { accountProfile?: unknown; env?: unknown };
  const out: Record<string, unknown> = {};
  if (typeof c.accountProfile === 'string') out.accountProfile = c.accountProfile;
  if (c.env && typeof c.env === 'object') out.env = c.env;
  return out;
}

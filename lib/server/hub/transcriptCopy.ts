import 'server-only';
import { rawSqlite } from '@/lib/db';
import { timeSection } from '@/lib/server/perf/loopLag';
import { holdMessagePurge, releaseMessagePurge } from './messagePurge';
import { readTranscript } from './transcriptReader';

// A transcript copied into another session without stopping the hub (§14.94):
// read by a worker (transcriptReader.ts), written here in ≤ COPY_SLICE_MS
// transactions with the event loop running between them. In one statement the
// rows, their indexes and their FTS entries froze every session for seconds
// (40 s once).
//
// Newest first, into a RESERVED block of ids: the window the user opens is
// there after the first slices, and ids still follow the conversation, which
// every id-ordered reader (cuts, handoffs, a fork of this fork) relies on.

export const COPY_SLICE_MS = 8;
/** Rows written when `tail` resolves: more than the first window shows. */
const TAIL_ROWS = 600;

const USAGE_LEDGERS = `role = 'event' AND (content LIKE '%"type":"endpoint_usage"%' OR content LIKE '%"type":"turn_usage"%')`;
const PLAIN = ['role', 'content', 'wire_content', 'model', 'substituted_for', 'ts_ms', 'created_at'];
const FULL = [...PLAIN, 'cli_uuid', 'edited_at', 'assistant_final',
  'snapshot_file_path', 'snapshot_phase', 'snapshot_tool_use_id', 'snapshot_truncated'];

export type CopySpec = {
  from: string;
  to: string;
  boundId: number;
  topId: number;
  /** true: the history editor's copy — edit snapshots and native anchors too. */
  full?: boolean;
};

/** Reserves ids for every row of `sourceId` up to `boundId`, right below an
 *  event row written now (the branch's marker). → the block's newest id. */
export function reserveCopyBlock(sourceId: string, boundId: number, to: string, marker: string): number {
  const db = rawSqlite();
  return db.transaction(() => {
    const { n } = db.prepare('SELECT count(*) AS n FROM session_messages WHERE session_id = ? AND id <= ?')
      .get(sourceId, boundId) as { n: number };
    const { top } = db.prepare(`SELECT max(coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'session_messages'), 0),
      coalesce((SELECT max(id) FROM session_messages), 0)) AS top`).get() as { top: number };
    db.prepare('INSERT INTO session_messages (id, session_id, role, content, ts_ms) VALUES (?, ?, ?, ?, ?)')
      .run(top + n + 1, to, 'event', marker, Date.now());
    return top + n;
  })();
}

const nextTurn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Copies (or finishes copying) the rows. `tail`: the newest ones are there.
 *  Both settle together when the copy fails or the target is gone. */
export function copyTranscript(spec: CopySpec): { tail: Promise<void>; done: Promise<void> } {
  let tailReady!: () => void;
  const tail = new Promise<void>((resolve) => { tailReady = resolve; });
  const done = run(spec, tailReady).finally(tailReady);
  return { tail, done };
}

async function run({ from, to, boundId, topId, full }: CopySpec, tailReady: () => void): Promise<void> {
  const db = rawSqlite();
  const columns = full ? FULL : PLAIN;
  const insert = db.prepare(`INSERT INTO session_messages (id, session_id, ${columns.join(', ')})
    VALUES (@id, @to, ${columns.map((c) => `@${c}`).join(', ')})`);
  const exists = db.prepare('SELECT 1 FROM agent_sessions WHERE id = ?');
  // What an interrupted run wrote: contiguous from the top.
  const lowest = (db.prepare('SELECT min(id) AS id FROM session_messages WHERE session_id = ? AND id <= ?')
    .get(to, topId) as { id: number | null }).id;
  const written = lowest == null ? 0 : topId - lowest + 1;
  let next = topId - written;
  holdMessagePurge(from);   // the source may be deleted meanwhile
  try {
    for await (const rows of readTranscript<Record<string, unknown> & { id: number }>({
      sessionId: from, maxId: boundId, newestFirst: true, skip: written, columns: columns.join(', '),
      where: `${full ? '' : `role <> 'edit_snapshot' AND `}NOT (${USAGE_LEDGERS})`,
    })) {
      for (let i = 0; i < rows.length;) {
        await nextTurn();
        const alive = timeSection('fork:copy', () => db.transaction(() => {
          if (!exists.get(to)) return false;
          const started = performance.now();
          do {
            insert.run({ ...rows[i], id: next, to });
            next--; i++;
          } while (i < rows.length && performance.now() - started < COPY_SLICE_MS);
          return true;
        })());
        if (!alive) return;
        if (topId - next >= TAIL_ROWS) tailReady();
      }
    }
  } finally {
    releaseMessagePurge(from);
  }
}

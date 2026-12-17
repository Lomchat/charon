import 'server-only';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { rawSqlite } from '@/lib/db';

// A whole transcript, read OFF the event loop. A big session is tens of MB
// spread over a database far larger than any cache: read inline, the disk alone
// froze the hub for seconds. A worker with its own read-only connection pages
// through it; each page is its own statement, so no long read pins the WAL.
// WRITES stay on the hub's connection: a second writer would fail its
// read-then-write transactions (SQLITE_BUSY_SNAPSHOT is not retried).
// A ":memory:" database (tests) has no file to share: inline then.

const PAGE_ROWS = 256;
const PAGE_BYTES = 512 * 1024;

type Query = { sql: string; params: Array<string | number>; rows: number; bytes: number };

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.driver);
const db = new Database(workerData.path, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
function page(stmt, q) {
  const rows = [];
  let bytes = 0;
  for (const row of stmt.iterate(...q.params)) {
    rows.push(row);
    for (const k in row) if (typeof row[k] === 'string') bytes += row[k].length;
    if (rows.length >= q.rows || bytes >= q.bytes) return { rows, more: true };
  }
  return { rows, more: false };
}
const stmts = new Map();
parentPort.on('message', (q) => {
  try {
    let stmt = stmts.get(q.sql);
    if (!stmt) stmts.set(q.sql, stmt = db.prepare(q.sql));
    parentPort.postMessage({ id: q.id, ...page(stmt, q) });
  } catch (e) { parentPort.postMessage({ id: q.id, error: String(e && e.message || e) }); }
});
`;

type Page = { rows: unknown[]; more: boolean };
type ReaderState = {
  worker: Worker | null; next: number;
  pending: Map<number, { resolve: (p: Page) => void; reject: (e: Error) => void }>;
};
const g = globalThis as typeof globalThis & { __charonTranscriptReader?: ReaderState };
const state = (): ReaderState => g.__charonTranscriptReader ??= { worker: null, next: 1, pending: new Map() };

function worker(): Worker | null {
  const st = state();
  if (st.worker) return st.worker;
  const sqlite = rawSqlite();
  if (!sqlite.name || sqlite.memory) return null;
  // The bundle is CJS (`__filename` = dist/server/index.cjs); tsx runs ESM.
  const req = createRequire(typeof __filename === 'string' ? __filename : `${process.cwd()}/index.js`);
  const w = new Worker(WORKER_SOURCE, { eval: true, workerData: { driver: req.resolve('better-sqlite3'), path: sqlite.name } });
  w.unref();
  st.worker = w;
  w.on('message', (m: Page & { id: number; error?: string }) => {
    const p = st.pending.get(m.id);
    st.pending.delete(m.id);
    if (m.error) p?.reject(new Error(m.error)); else p?.resolve(m);
  });
  const gone = (why: string) => {
    if (st.worker !== w) return;
    st.worker = null;
    for (const p of st.pending.values()) p.reject(new Error(why));
    st.pending.clear();
  };
  w.on('error', (e) => gone(`transcript reader failed: ${e.message}`));
  w.on('exit', () => gone('transcript reader exited'));
  return w;
}

function readPage(q: Query): Promise<Page> {
  const w = worker();
  if (!w) {
    const rows = rawSqlite().prepare(q.sql).all(...q.params).slice(0, q.rows);
    return Promise.resolve({ rows, more: rows.length === q.rows });
  }
  const st = state();
  const id = st.next++;
  return new Promise((resolve, reject) => {
    st.pending.set(id, { resolve, reject });
    w.postMessage({ id, ...q });
  });
}

/**
 * The rows of `sessionId` up to `maxId`, page after page, in id order (or
 * newest first). `columns` and `where` are OUR SQL, never a request's; `skip`
 * drops that many matching rows first.
 */
export async function* readTranscript<T extends { id: number }>(o: {
  sessionId: string; maxId: number; columns: string; where: string; newestFirst?: boolean; skip?: number;
}): AsyncGenerator<T[]> {
  const sql = (o.newestFirst
    ? `SELECT id, ${o.columns} FROM session_messages WHERE session_id = ? AND id <= ? AND id > 0 AND (${o.where}) ORDER BY id DESC`
    : `SELECT id, ${o.columns} FROM session_messages WHERE session_id = ? AND id <= ? AND id > ? AND (${o.where}) ORDER BY id`);
  let upper = o.maxId;
  let lower = 0;
  if (o.skip) {
    // Where a previous run stopped: the last row it took.
    const { rows } = await readPage({
      sql: `SELECT id FROM (${sql.replace(`id, ${o.columns}`, 'id')} LIMIT 1 OFFSET ${Math.floor(o.skip) - 1})`,
      params: o.newestFirst ? [o.sessionId, upper] : [o.sessionId, upper, lower], rows: 1, bytes: PAGE_BYTES,
    });
    const last = (rows[0] as { id: number } | undefined)?.id;
    if (last == null) return;
    if (o.newestFirst) upper = last - 1; else lower = last;
  }
  for (;;) {
    const { rows, more } = await readPage({
      sql, params: o.newestFirst ? [o.sessionId, upper] : [o.sessionId, upper, lower], rows: PAGE_ROWS, bytes: PAGE_BYTES,
    });
    if (rows.length) yield rows as T[];
    if (!more || !rows.length) return;
    const last = (rows[rows.length - 1] as T).id;
    if (o.newestFirst) upper = last - 1; else lower = last;
  }
}

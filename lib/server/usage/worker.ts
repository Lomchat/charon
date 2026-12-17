// The usage worker (§14.141): its own bundle (scripts/build-server.mjs), its
// own read-only connection. Folding hundreds of thousands of requests and
// parsing a 7 MB price list never touch the hub's event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { UsageLedger, type DatasetAccount } from './dataset';
import { findPrice } from './pricing';

export type UsageJob =
  | { id: number; kind: 'stats'; accounts: DatasetAccount[]; now: number; have: string | null; reading: number }
  | { id: number; kind: 'prices'; catalog: Uint8Array; models: string[] };

const { path } = workerData as { path: string };
const db = new Database(path, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
const ledger = new UsageLedger(db);

parentPort!.on('message', (m: UsageJob) => {
  try {
    if (m.kind === 'prices') {
      const catalog = JSON.parse(Buffer.from(m.catalog).toString('utf8')) as unknown;
      parentPort!.postMessage({ id: m.id, prices: m.models.map((name) => [name, findPrice(catalog, name)]) });
      return;
    }
    const rev = ledger.rev(m.accounts, m.now);
    if (m.have === rev) { parentPort!.postMessage({ id: m.id, rev }); return; }
    const stats = ledger.build(m.accounts, m.now);
    if (m.reading) stats.reading = m.reading;
    const body = gzipSync(JSON.stringify(stats), { level: 5 });
    parentPort!.postMessage({ id: m.id, rev: stats.rev, body });
  } catch (e) { parentPort!.postMessage({ id: m.id, error: String((e as Error)?.message ?? e) }); }
});

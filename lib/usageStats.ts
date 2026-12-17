// The Usage view's dataset (§14.141): what GET /api/usage/stats answers and the
// browser slices on its own (every filter, period and drill-down). Built off
// the event loop by lib/server/usage/dataset.ts. Browser-safe: no server import.
import type { SessionProvider } from '@/lib/sessionCapabilities';

export const FINE_MS = 5 * 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const WEEK_MIN = 10_080;

/** A request bucket: [time index, session, model, account, sub-agent,
 *  input, output, cache read, cache write, requests,
 *  cost of each of the four, the same tokens without a cache,
 *  cost of the cache misses (all in 1e-4 $), misses]. */
export type UsageRow = [
  t: number, session: number, model: number, account: number, sub: 0 | 1,
  input: number, output: number, read: number, write: number, requests: number,
  costIn: number, costOut: number, costRead: number, costWrite: number, costNoCache: number,
  costMiss: number, misses: number,
];
/** [hour index, session, model, account, 5-minute slices worked]. */
export type UsageActivity = [t: number, session: number, model: number, account: number, slices: number];

export type UsageStatsSession = {
  /** Stable across refreshes (indexes are not). */
  key: string;
  name: string;
  provider: SessionProvider;
  project: string;
  /** Its Charon session; absent = deleted, or never Charon's. */
  id?: string;
  archived?: true;
  /** Index of the session it was started by. */
  parent?: number;
};

export type UsageStatsAccount = {
  /** A hub account's id, `<provider>:?` (a login the hub does not hold) or `endpoint`. */
  id: string;
  provider: SessionProvider | null;
  number: number;
  name: string;
};

/** One weekly window of an account's limit. */
export type UsageWindow = {
  start: number; end: number; due: number; // s
  /** Where the gauge stood at the end, and how much of it is computed from
   *  what was spent after the last reading. */
  pct: number; estimated: number;
  /** It ended before its due date; `you` = with a reset spent from Charon. */
  early: boolean; you: boolean;
  live: boolean;
  cost: number;
  /** Who filled it: [hour index, session (-1 = not seen here), model, points, cost in ¢]. */
  rows: Array<[hour: number, session: number, model: number, pct: number, cents: number]>;
};

export type UsageStats = {
  rev: string;
  now: number;
  /** First bucket index `fine` covers; older times only have `hours`. */
  fineFrom: number;
  sessions: UsageStatsSession[];
  models: string[];
  accounts: UsageStatsAccount[];
  hours: UsageRow[];
  fine: UsageRow[];
  activity: UsageActivity[];
  /** Account index → its windows, oldest first. */
  windows: Record<number, UsageWindow[]>;
  /** Models no price list knows: their tokens count, their cost does not. */
  unpriced: number[];
  /** Machines still reading their history (first pass). */
  reading?: number;
};

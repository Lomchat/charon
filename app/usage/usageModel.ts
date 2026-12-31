// The Usage view's arithmetic (§14.141): everything the modal draws is a slice
// of ONE dataset (lib/usageStats.ts), cut here by period, filters and
// dimension. Pure and browser-safe.
import { DAY_MS, FINE_MS, HOUR_MS, type UsageRow, type UsageStats, type UsageWindow } from '@/lib/usageStats';

export type Dim = 'account' | 'project' | 'model' | 'session';
export type Metric = 'cost' | 'tokens' | 'time' | 'sessions';
export type View = 'overview' | 'limits' | 'habits';
export type Period = 'current' | '5h' | '24h' | '7d' | '30d' | 'all';
export type Filters = Partial<Record<Dim, string>>;

/** Everything on screen, and what Escape steps back through. */
export type UsageViewState = {
  view: View;
  /** null = a range picked by hand (`from`, `to`; `to` null = up to now). */
  period: Period | null;
  from: number; to: number | null;
  /** The period to fall back on when the account's current window leaves the screen. */
  last: Period;
  metric: Metric;
  by: Dim;
  /** The limit view's own split (it never splits by account). */
  limitBy: Exclude<Dim, 'account'>;
  filters: Filters;
  /** The window shown (index); null = the running one. */
  win: number | null;
};
export const INITIAL: UsageViewState = {
  view: 'overview', period: '30d', from: 0, to: null, last: '30d', metric: 'cost', by: 'project', limitBy: 'session', filters: {}, win: null,
};

/** Use a limit counted that no session known here explains. */
export const OUTSIDE = ' outside';

// ── Indexes, once per dataset ────────────────────────────────────────────────

type Index = { roots: Int32Array; fineActivity: UsageStats['activity']; resets: Set<number> };
const indexes = new WeakMap<UsageStats, Index>();
function indexOf(d: UsageStats): Index {
  let x = indexes.get(d);
  if (x) return x;
  const roots = Int32Array.from(d.sessions, (_, i) => {
    let s = i;
    for (let n = 0; n < 20 && d.sessions[s]!.parent != null; n++) s = d.sessions[s]!.parent!;
    return s;
  });
  // A 5-minute slice of a session belongs to its busiest model.
  const best = new Map<string, UsageRow>();
  for (const r of d.fine) {
    const k = `${r[0]}|${r[1]}`;
    const b = best.get(k);
    if (!b || r[9] > b[9]) best.set(k, r);
  }
  const resets = new Set(Object.values(d.windows).flatMap((list) => list.flatMap((w) => [Math.round(w.start), Math.round(w.end)])));
  x = { roots, resets, fineActivity: [...best.values()].map((r) => [r[0], r[1], r[2], r[3], 1]) };
  indexes.set(d, x);
  return x;
}
export const rootOf = (d: UsageStats, s: number): number => indexOf(d).roots[s]!;

export function keyOf(d: UsageStats, dim: Dim, s: number, m: number, a: number): string {
  if (s < 0) return OUTSIDE;
  if (dim === 'account') return d.accounts[a]!.id;
  if (dim === 'model') return d.models[m]!;
  return dim === 'project' ? d.sessions[s]!.project : d.sessions[rootOf(d, s)]!.key;
}
function passes(d: UsageStats, f: Filters, s: number, m: number, a: number): boolean {
  for (const dim in f) if (keyOf(d, dim as Dim, s, m, a) !== f[dim as Dim]) return false;
  return true;
}

export const nowOf = (d: UsageStats) => Math.ceil(d.now / FINE_MS) * FINE_MS;
export const startOf = (d: UsageStats) => (d.hours[0]?.[0] ?? Math.floor(d.now / HOUR_MS)) * HOUR_MS;

// ── Limits ───────────────────────────────────────────────────────────────────

export const windowsOf = (d: UsageStats, account: string): UsageWindow[] | null => {
  const i = d.accounts.findIndex((a) => a.id === account);
  return i >= 0 && d.windows[i]?.length ? d.windows[i]! : null;
};
export const limitedAccounts = (d: UsageStats): string[] => d.accounts.filter((a) => windowsOf(d, a.id)).map((a) => a.id);
/** The account's running window: a limit nobody used since it refilled has none. */
export const currentWindow = (w: UsageWindow[]): UsageWindow => w[w.length - 1]!;

/** THE account of the view with a cycle of its own: picked, or the only one
 *  the filters lead to. */
export function cycleAccount(d: UsageStats, f: Filters): string | null {
  if (f.account) return windowsOf(d, f.account) ? f.account : null;
  if (!Object.keys(f).length) return null;
  const seen = new Set<number>();
  for (const r of d.hours) if (passes(d, f, r[1], r[2], r[3])) seen.add(r[3]);
  if (seen.size !== 1) return null;
  const id = d.accounts[[...seen][0]!]!.id;
  return windowsOf(d, id) ? id : null;
}

const SPAN: Record<Exclude<Period, 'current' | 'all'>, number> = { '5h': 5 * HOUR_MS, '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

/** The period in use and its bounds: `current` only holds while one cycle does. */
export function resolveRange(d: UsageStats, st: UsageViewState): { period: Period | null; from: number; to: number; cycle: string | null } {
  const cycle = cycleAccount(d, st.filters);
  const now = nowOf(d);
  let period = st.period;
  if (period === 'current' && !cycle) period = st.last;
  if (period === null) return { period, from: st.from, to: st.to ?? now, cycle };
  if (period === 'current') return { period, from: currentWindow(windowsOf(d, cycle!)!).start * 1000, to: now, cycle };
  return { period, from: period === 'all' ? startOf(d) : now - SPAN[period], to: now, cycle };
}

// ── Rows of a range ──────────────────────────────────────────────────────────

const isFine = (d: UsageStats, from: number, to: number) => to - from <= 2 * DAY_MS && from >= d.fineFrom * FINE_MS;
export const rowCost = (r: UsageRow) => (r[10] + r[11] + r[12] + r[13]) / 1e4;
const rowTokens = (r: UsageRow) => r[5] + r[6] + r[7] + r[8];

function eachRow(d: UsageStats, f: Filters, from: number, to: number,
  row: (t: number, r: UsageRow) => void, active?: (t: number, a: UsageStats['activity'][number]) => void): void {
  const fine = isFine(d, from, to);
  const unit = fine ? FINE_MS : HOUR_MS;
  const a = Math.floor(from / unit);
  // The bucket a reset falls in holds what came AFTER it (dataset.ts): a range
  // that ends at the reset stops before.
  const b = indexOf(d).resets.has(Math.round(to / 1000)) ? Math.floor(to / unit) : Math.ceil(to / unit);
  for (const r of fine ? d.fine : d.hours) {
    if (r[0] < a) continue;
    if (r[0] >= b) break;
    if (passes(d, f, r[1], r[2], r[3])) row(r[0] * unit, r);
  }
  if (!active) return;
  for (const r of fine ? indexOf(d).fineActivity : d.activity) {
    if (r[0] >= a && r[0] < b && passes(d, f, r[1], r[2], r[3])) active(r[0] * unit, r);
  }
}

export type Totals = Record<Metric, number> & { approx: boolean };
export function totalsOf(d: UsageStats, f: Filters, from: number, to: number): Totals {
  const t: Totals = { cost: 0, tokens: 0, time: 0, sessions: 0, approx: false };
  const sessions = new Set<number>();
  eachRow(d, f, from, to, (_, r) => {
    t.cost += rowCost(r); t.tokens += rowTokens(r); sessions.add(rootOf(d, r[1]));
    if (d.sessions[r[1]]!.provider !== 'claude') t.approx = true;
  }, (_, r) => { t.time += r[4] * 5; });
  t.sessions = sessions.size;
  return t;
}

/** What the tiles compare with: the span before, or — on the current window —
 *  the same time into the previous one. */
export function previousTotals(d: UsageStats, f: Filters, r: ReturnType<typeof resolveRange>): Totals | null {
  if (r.period === 'all') return null;
  if (r.period === 'current') {
    const w = windowsOf(d, r.cycle!)!;
    const prev = w[w.length - 2];
    return prev ? totalsOf(d, f, prev.start * 1000, Math.min(prev.end * 1000, prev.start * 1000 + (r.to - r.from))) : null;
  }
  const from = r.from - (r.to - r.from);
  return from >= startOf(d) ? totalsOf(d, f, from, r.from) : null;
}

const tzCache = new Map<number, number>();
/** The local offset, ms (DST included), by day. */
export function tzOffset(t: number): number {
  const day = Math.floor(t / DAY_MS);
  let v = tzCache.get(day);
  if (v == null) { v = -new Date(t).getTimezoneOffset() * 60_000; tzCache.set(day, v); }
  return v;
}

const STEPS = [1, 2, 3, 6, 12, 24, 36, 72, 288, 576, 2016].map((n) => n * FINE_MS);

/** One entity of the split: its total, its buckets, its tokens by kind. */
export type Slice = {
  key: string; value: number; buckets: Float64Array; cost: number;
  tokens: [input: number, output: number, read: number, write: number];
  requests: number; sessions: number; approx: boolean;
  /** Cost of its sub-agents. */
  sub: number;
};
export type Series = {
  step: number; t0: number; n: number; slices: Slice[];
  totals: Record<Metric, Float64Array>;
  /** Sub-sessions of a session, by value. */
  children: Map<string, Array<[session: number, value: number]>>;
  parts: { input: number; output: number; read: number; write: number; main: number; sub: number; noCache: number; miss: number; misses: number };
};

export function seriesOf(d: UsageStats, f: Filters, from: number, to: number, by: Dim, metric: Metric): Series {
  const fine = isFine(d, from, to);
  const step = STEPS.find((s) => (fine || s >= HOUR_MS) && (to - from) / s <= 62) ?? STEPS[STEPS.length - 1]!;
  const z = step >= 2 * HOUR_MS ? tzOffset(to) : 0;
  const t0 = Math.floor((from + z) / step) * step - z;
  const n = Math.max(1, Math.ceil((to - t0) / step));
  const at = (t: number) => Math.min(n - 1, Math.max(0, Math.floor((t - t0) / step)));
  const zeros = () => new Float64Array(n);
  const slices = new Map<string, Slice & { seen: Set<number>; at: Array<Set<number> | undefined> }>();
  const slice = (key: string) => {
    let s = slices.get(key);
    if (!s) slices.set(key, s = { key, value: 0, buckets: zeros(), cost: 0, tokens: [0, 0, 0, 0], requests: 0, sessions: 0, approx: false, sub: 0, seen: new Set(), at: [] });
    return s;
  };
  const kids = new Map<string, Map<number, number>>();
  const child = (root: string, s: number, v: number) => {
    const m = kids.get(root) ?? new Map<number, number>();
    m.set(s, (m.get(s) ?? 0) + v);
    kids.set(root, m);
  };
  const totals = { cost: zeros(), tokens: zeros(), time: zeros(), sessions: zeros() };
  const here: Array<Set<number>> = Array.from({ length: n }, () => new Set());
  const parts = { input: 0, output: 0, read: 0, write: 0, main: 0, sub: 0, noCache: 0, miss: 0, misses: 0 };
  eachRow(d, f, from, to, (t, r) => {
    const i = at(t); const c = rowCost(r); const q = rowTokens(r); const root = rootOf(d, r[1]);
    const s = slice(keyOf(d, by, r[1], r[2], r[3]));
    totals.cost[i]! += c; totals.tokens[i]! += q; here[i]!.add(root);
    s.cost += c; s.requests += r[9]; s.seen.add(root); (s.at[i] ??= new Set()).add(root);
    for (let k = 0; k < 4; k++) s.tokens[k]! += r[5 + k] as number;
    if (d.sessions[r[1]]!.provider !== 'claude') s.approx = true;
    parts.input += r[10] / 1e4; parts.output += r[11] / 1e4; parts.read += r[12] / 1e4; parts.write += r[13] / 1e4;
    parts.noCache += r[14] / 1e4; parts.miss += r[15] / 1e4; parts.misses += r[16];
    if (r[4]) { parts.sub += c; s.sub += c; } else parts.main += c;
    if (metric === 'cost' || metric === 'tokens') {
      const v = metric === 'cost' ? c : q;
      s.value += v; s.buckets[i]! += v;
      if (by === 'session' && r[1] !== root) child(s.key, r[1], v);
    }
  }, (t, r) => {
    const i = at(t); const v = r[4] * 5;
    totals.time[i]! += v;
    if (metric !== 'time') return;
    const s = slice(keyOf(d, by, r[1], r[2], r[3]));
    s.value += v; s.buckets[i]! += v;
    if (by === 'session' && r[1] !== rootOf(d, r[1])) child(s.key, r[1], v);
  });
  here.forEach((s, i) => { totals.sessions[i] = s.size; });
  for (const s of slices.values()) {
    s.sessions = s.seen.size;
    if (metric === 'sessions') { s.value = s.seen.size; s.at.forEach((x, i) => { s.buckets[i] = x?.size ?? 0; }); }
  }
  return {
    step, t0, n, totals, parts,
    slices: [...slices.values()].filter((s) => s.value > 0).sort((a, b) => b.value - a.value),
    children: new Map([...kids].map(([k, m]) => [k, [...m].sort((a, b) => b[1] - a[1])])),
  };
}

// ── The strip under the chart ────────────────────────────────────────────────

export type Extent = { from: number; to: number };
/** The strip shows this many times the period: the zone keeps its size on
 *  screen, five hours or a month. */
const STRIP_RATIO = 5;
/** The stretch of history the strip shows around a period. */
export function stripExtent(d: UsageStats, r: Extent): Extent {
  const first = startOf(d); const now = nowOf(d);
  const length = Math.min(now - first, (r.to - r.from) * STRIP_RATIO);
  const from = Math.max(first, Math.min(now - length, (r.from + r.to - length) / 2));
  return { from, to: from + length };
}
/** Does a stretch still frame the period well (after a drag)? */
export function stripFits(d: UsageStats, view: Extent, r: Extent): boolean {
  const length = view.to - view.from;
  const share = (r.to - r.from) / length;
  const margin = length * 0.02;
  return share > 0.1 && share < 0.5 && (r.from > view.from + margin || view.from <= startOf(d)) && (r.to < view.to - margin || view.to >= nowOf(d) - margin);
}

/** What was used over a stretch, in up to 200 bars. */
export function stripBars(d: UsageStats, f: Filters, metric: Metric, view: Extent): { t0: number; step: number; bars: Float64Array } {
  const length = view.to - view.from;
  const fine = isFine(d, view.from, view.to);
  const step = STEPS.find((s) => (fine || s >= HOUR_MS) && length / s <= 200) ?? STEPS[STEPS.length - 1]!;
  const z = step >= 2 * HOUR_MS ? tzOffset(view.to) : 0;
  const t0 = Math.floor((view.from + z) / step) * step - z;
  const bars = new Float64Array(Math.max(1, Math.ceil((view.to - t0) / step)));
  const at = (t: number) => Math.min(bars.length - 1, Math.max(0, Math.floor((t - t0) / step)));
  const sets = new Map<number, Set<number>>();
  eachRow(d, f, view.from, view.to, (t, r) => {
    if (metric === 'cost') bars[at(t)]! += rowCost(r);
    else if (metric === 'tokens') bars[at(t)]! += rowTokens(r);
    else if (metric === 'sessions') { const s = sets.get(at(t)) ?? new Set(); s.add(rootOf(d, r[1])); sets.set(at(t), s); }
  }, (t, r) => { if (metric === 'time') bars[at(t)]! += r[4]; });
  for (const [i, s] of sets) bars[i] = s.size;
  return { t0, step, bars };
}

/** What was used each day of a stretch, by the day's local midnight. */
export function dayUse(d: UsageStats, f: Filters, metric: Metric, view: Extent): Map<number, number> {
  const out = new Map<number, number>();
  const sets = new Map<number, Set<number>>();
  const dayOf = (t: number) => { const z = tzOffset(t); return Math.floor((t + z) / DAY_MS) * DAY_MS - z; };
  const add = (t: number, v: number) => { const k = dayOf(t); out.set(k, (out.get(k) ?? 0) + v); };
  eachRow(d, f, view.from, view.to, (t, r) => {
    if (metric === 'cost') add(t, rowCost(r));
    else if (metric === 'tokens') add(t, rowTokens(r));
    else if (metric === 'sessions') { const k = dayOf(t); const s = sets.get(k) ?? new Set(); s.add(rootOf(d, r[1])); sets.set(k, s); }
  }, (t, r) => { if (metric === 'time') add(t, r[4] * 5); });
  for (const [k, s] of sets) out.set(k, s.size);
  return out;
}

export type ResetMoment = { t: number; account: string; kind: Exclude<ResetKind, null> };
/** When the limits in view were reset, oldest first: what the zone's edges hold on to. */
export function resetMoments(d: UsageStats, f: Filters, view: Extent): ResetMoment[] {
  return laneAccounts(d, f, view.from, view.to).flatMap((account) => windowsOf(d, account)!.flatMap((w) => {
    const kind = resetKind(w);
    return kind && w.end * 1000 >= view.from && w.end * 1000 <= view.to ? [{ t: w.end * 1000, account, kind }] : [];
  })).sort((a, b) => a.t - b.t);
}
export function nearestReset(resets: ResetMoment[], t: number, reach: number): ResetMoment | null {
  let best: ResetMoment | null = null;
  for (const r of resets) if (Math.abs(r.t - t) <= reach && (!best || Math.abs(r.t - t) < Math.abs(best.t - t))) best = r;
  return best;
}

/** The shortest period that still shows something: buckets are an hour wide
 *  past the last days. */
export const leastSpan = (d: UsageStats, from: number) => (from >= d.fineFrom * FINE_MS ? HOUR_MS / 2 : 6 * HOUR_MS);

const LABEL_STEPS = [1, 3, 6, 12, 24, 48, 168, 336].map((h) => h * HOUR_MS);
/** Dates along a stretch, at least `room` apart (ms). */
export function stripLabels(view: Extent, room: number): Array<[t: number, text: string]> {
  const out: Array<[number, string]> = [];
  const step = LABEL_STEPS.find((s) => s >= room);
  if (!step) {
    const every = [1, 2, 3, 6].find((n) => n * 30 * DAY_MS >= room) ?? 12;
    const c = new Date(view.from); c.setDate(1); c.setHours(0, 0, 0, 0);
    for (c.setMonth(c.getMonth() + 1); +c < view.to; c.setMonth(c.getMonth() + 1)) {
      if (c.getMonth() % every === 0) out.push([+c, `${month(+c)}${c.getMonth() === 0 ? ` ${c.getFullYear()}` : ''}`]);
    }
    return out;
  }
  const z = tzOffset(view.to);
  for (let t = Math.ceil((view.from + z) / step) * step - z; t < view.to; t += step) {
    out.push([t, step >= DAY_MS ? day(t) : (t + z) % DAY_MS === 0 ? weekday(t) : time(t)]);
  }
  return out;
}

/** Hours of the day by day (up to two weeks), else by weekday. */
export function hourGrid(d: UsageStats, f: Filters, from: number, to: number, metric: Metric): { byDay: boolean; first: number; rows: Float64Array[] } {
  const byDay = (to - from) / DAY_MS <= 14.1;
  const z = tzOffset(to);
  const d0 = Math.floor((from + z) / DAY_MS);
  const n = byDay ? Math.floor((to - 1 + z) / DAY_MS) - d0 + 1 : 7;
  const rows = Array.from({ length: n }, () => new Float64Array(24));
  const sets = new Map<string, Set<string>>();
  const cell = (t: number): [number, number] => {
    const local = t + tzOffset(t);
    const day = Math.floor(local / DAY_MS);
    return [byDay ? day - d0 : (day + 3) % 7, Math.floor((local % DAY_MS) / HOUR_MS)]; // day 0 was a Thursday
  };
  eachRow(d, f, from, to, (t, r) => {
    const [y, x] = cell(t);
    if (y < 0 || y >= n) return;
    if (metric === 'cost') rows[y]![x]! += rowCost(r);
    else if (metric === 'tokens') rows[y]![x]! += rowTokens(r);
    else if (metric === 'sessions') { const k = `${y}|${x}`; const s = sets.get(k) ?? new Set(); s.add(`${rootOf(d, r[1])}|${Math.floor(t / DAY_MS)}`); sets.set(k, s); }
  }, (t, r) => { if (metric === 'time') { const [y, x] = cell(t); if (y >= 0 && y < n) rows[y]![x]! += r[4] * 5; } });
  for (const [k, s] of sets) { const [y, x] = k.split('|').map(Number); rows[y!]![x!] = s.size; }
  return { byDay, first: d0 * DAY_MS - z, rows };
}

// ── One window of a limit ────────────────────────────────────────────────────

export type LimitSlice = { key: string; points: number; cost: number; buckets: Float64Array };
export type LimitView = {
  window: UsageWindow; start: number; end: number; h0: number; n: number;
  slices: LimitSlice[]; children: Map<string, Array<[session: number, value: number]>>;
  /** Points the filters leave out. */
  rest: number;
  /** Where it stands at the refill at this pace, and when it would be full. */
  projected: number | null; full: number | null;
  /** Points a day: over the last day, and what would last until the refill. */
  pace: number | null; allowed: number | null;
};

export function limitView(d: UsageStats, account: string, w: UsageWindow, by: Exclude<Dim, 'account'>, f: Filters): LimitView {
  const a = d.accounts.findIndex((x) => x.id === account);
  const { account: _own, ...rest$ } = f;
  const h0 = Math.floor(w.start / 3600);
  const n = Math.max(2, Math.ceil(w.end / 3600) - h0 + 1);
  const slices = new Map<string, LimitSlice>();
  const kids = new Map<string, Map<number, number>>();
  let rest = 0;
  for (const [h, s, m, points, cents] of w.rows) {
    if (Object.keys(rest$).length && (s < 0 || !passes(d, rest$, s, m, a))) { rest += points; continue; }
    const key = keyOf(d, by, s, m, a);
    const x = slices.get(key) ?? { key, points: 0, cost: 0, buckets: new Float64Array(n) };
    slices.set(key, x);
    x.points += points; x.cost += cents / 100;
    x.buckets[Math.min(n - 1, Math.max(0, h - h0))]! += points;
    if (by === 'session' && s >= 0 && s !== rootOf(d, s)) { const c = kids.get(key) ?? new Map<number, number>(); c.set(s, (c.get(s) ?? 0) + points); kids.set(key, c); }
  }
  const now = d.now;
  let projected: number | null = null; let full: number | null = null;
  let pace: number | null = null; let allowed: number | null = null;
  if (w.live) {
    const back = Math.max(h0, Math.floor(now / HOUR_MS) - 24);
    const recent = w.rows.reduce((s, r) => (r[0] >= back ? s + r[3] : s), 0);
    const perHour = recent / Math.max(1, Math.min(24, now / HOUR_MS - w.start / 3600));
    projected = w.pct + perHour * ((w.due * 1000 - now) / HOUR_MS);
    if (w.pct < 99.5 && projected >= 100) full = now + ((100 - w.pct) / perHour) * HOUR_MS;
    projected = Math.min(100, projected);
    pace = perHour * 24;
    allowed = Math.max(0, 100 - w.pct) / Math.max(1 / 24, (w.due * 1000 - now) / DAY_MS);
  }
  return {
    window: w, start: w.start * 1000, end: w.end * 1000, h0, n, rest, projected, full, pace, allowed,
    slices: [...slices.values()].filter((s) => s.points >= 0.05 || s.cost > 0.5)
      .sort((x, y) => Number(x.key === OUTSIDE) - Number(y.key === OUTSIDE) || y.points - x.points),
    children: new Map([...kids].map(([k, m]) => [k, [...m].sort((x, y) => y[1] - x[1])])),
  };
}

/** Under this, a share of the gauge is too coarse to divide by. */
const LEAST_POINTS = 0.5;
/** Tokens one point of the limit bought. */
export const perPoint = (tokens: number, points: number): number | null => (points >= LEAST_POINTS && tokens > 0 ? tokens / points : null);
export const tokensOf = (s: Slice): number => s.tokens.reduce((n, t) => n + t, 0);

/** What went through one window: the same rows the Overview counts. */
export type WindowUse = { series: Series; tokens: number; cached: number; output: number; cost: number; time: number; sessions: number; requests: number; points: number };
export function windowUse(d: UsageStats, v: LimitView, account: string, by: Dim, f: Filters): WindowUse {
  const own = { ...f, account };
  const series = seriesOf(d, own, v.start, v.end, by, 'cost');
  const t = totalsOf(d, own, v.start, v.end);
  const kind = (k: number) => series.slices.reduce((n, s) => n + s.tokens[k]!, 0);
  return {
    series, tokens: t.tokens, cached: kind(2), output: kind(1), cost: t.cost, time: t.time, sessions: t.sessions,
    requests: series.slices.reduce((n, s) => n + s.requests, 0), points: v.slices.reduce((n, s) => (s.key === OUTSIDE ? n : n + s.points), 0),
  };
}

/** The gauge through a window, hour by hour; with filters, their part of it. */
export function gaugeCurve(d: UsageStats, account: string, w: UsageWindow, f: Filters | null): Float64Array {
  const a = d.accounts.findIndex((x) => x.id === account);
  const h0 = Math.floor(w.start / 3600);
  const out = new Float64Array(Math.max(1, Math.ceil(w.end / 3600) - h0));
  const { account: _own, ...rest } = f ?? {};
  for (const [h, s, m, points] of w.rows) {
    if (f && (s < 0 || !passes(d, rest, s, m, a))) continue;
    out[Math.min(out.length - 1, Math.max(0, h - h0))]! += points;
  }
  let sum = 0;
  for (let i = 0; i < out.length; i++) out[i] = sum += out[i]!;
  return out;
}

export type ResetKind = 'you' | 'early' | 'weekly' | null;
export const resetKind = (w: UsageWindow): ResetKind => (w.live ? null : !w.early ? 'weekly' : w.you ? 'you' : 'early');

/** The limits to draw under the bars: the accounts the view is about. */
export function laneAccounts(d: UsageStats, f: Filters, from: number, to: number): string[] {
  let ids = limitedAccounts(d);
  if (f.account) ids = ids.filter((x) => x === f.account);
  else if (Object.keys(f).length) {
    const seen = new Set<string>();
    eachRow(d, f, from, to, (_, r) => { seen.add(d.accounts[r[3]]!.id); });
    ids = ids.filter((x) => seen.has(x));
  }
  return ids.filter((x) => windowsOf(d, x)!.some((w) => w.end * 1000 > from && w.start * 1000 < to));
}

// ── Colours: an entity keeps its own while it stays on screen ────────────────

export const TOP = 8;
const palettes: Record<Dim, Map<string, number>> = { account: new Map(), project: new Map(), model: new Map(), session: new Map() };
/** Colour slots of the biggest entities; one already given stays. `own`: a
 *  small chart that shares the screen with others keeps its colours apart. */
export function colorize(dim: Dim, keys: string[], own?: Map<string, number>): Map<string, number> {
  const palette = own ?? palettes[dim];
  const used = new Set<number>();
  const out = new Map<string, number>();
  const top = keys.filter((k) => k !== OUTSIDE).slice(0, TOP);
  for (const k of top) { const c = palette.get(k); if (c != null && !used.has(c)) { used.add(c); out.set(k, c); } }
  for (const k of top) {
    if (out.has(k)) continue;
    let c = 0;
    while (used.has(c)) c++;
    used.add(c); out.set(k, c); palette.set(k, c);
  }
  return out;
}

// ── Formats ──────────────────────────────────────────────────────────────────

export const usd = (v: number) => (v <= 0 ? '$0' : v < 10 ? `$${v.toFixed(2)}` : v < 10_000 ? `$${Math.round(v).toLocaleString('en-US')}` : `$${(v / 1000).toFixed(1)}k`);
export const tokens = (v: number) => (v >= 1e9 ? `${(v / 1e9).toFixed(v < 1e10 ? 2 : 1)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(v < 1e7 ? 1 : 0)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : String(Math.round(v)));
export const minutes = (v: number) => (v < 60 ? `${Math.round(v)} min` : v < 600 ? `${Math.floor(v / 60)} h ${String(Math.round(v % 60)).padStart(2, '0')}` : `${Math.round(v / 60).toLocaleString('en-US')} h`);
export const percent = (v: number) => (v >= 10 ? `${Math.round(v)}%` : v >= 0.95 ? `${v.toFixed(1).replace('.0', '')}%` : v >= 0.1 ? `${v.toFixed(1)}%` : '<0.1%');
export const count = (v: number) => Math.round(v).toLocaleString('en-US');
export const METRICS: Array<{ id: Metric; label: string; format: (v: number) => string }> = [
  { id: 'cost', label: 'API value', format: usd }, { id: 'tokens', label: 'Tokens', format: tokens },
  { id: 'time', label: 'Agent time', format: minutes }, { id: 'sessions', label: 'Sessions', format: count },
];
export const metricOf = (id: Metric) => METRICS.find((m) => m.id === id)!;

const fmt = (o: Intl.DateTimeFormatOptions) => { const f = new Intl.DateTimeFormat('en-GB', o); return (t: number) => f.format(t).replace(',', ''); };
export const day = fmt({ day: 'numeric', month: 'short' });
export const dayYear = fmt({ day: 'numeric', month: 'short', year: 'numeric' });
export const time = fmt({ hour: '2-digit', minute: '2-digit' });
export const weekday = fmt({ weekday: 'short', day: 'numeric' });
export const weekdayTime = fmt({ weekday: 'short', hour: '2-digit', minute: '2-digit' });
export const weekdayName = fmt({ weekday: 'short' });
export const month = fmt({ month: 'short' });
export const dayNumber = fmt({ day: 'numeric' });
export const monthYear = fmt({ month: 'long', year: 'numeric' });

export function windowLabel(w: UsageWindow): string {
  const s = w.start * 1000; const e = w.end * 1000;
  return w.live ? `${day(s)} – now` : month(s) === month(e) ? `${dayNumber(s)} – ${day(e)}` : `${day(s)} – ${day(e)}`;
}
export function span(ms: number): string {
  const h = Math.round(ms / HOUR_MS);
  return h >= 48 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h} h`;
}
/** A window's level, "≈" when a good part of it is worked out. */
export const level = (w: UsageWindow) => `${w.estimated > 2 ? '≈ ' : ''}${Math.round(w.pct)}%`;

/** Round ticks from 0 past `max`, four or so. */
export function ticks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const p = 10 ** Math.floor(Math.log10(max / 4));
  const s = [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => max / k <= 4.2) ?? 10 * p;
  return Array.from({ length: Math.ceil(max / s - 1e-9) + 1 }, (_, i) => i * s);
}

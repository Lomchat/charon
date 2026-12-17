// Weekly limit windows out of an account's gauge readings, and who filled them
// (§14.141). Pure.
//
// A provider only says where the account stands ("23 %"). Between two readings
// the gauge rose by some points: they go to the requests made meanwhile, by
// what they were worth. Checked against dense readings, worth tracks the gauge
// within a few points.

export const WEEK_S = 7 * 86_400;
const H = 3600;
/** Two due dates this close are the same one (providers jitter by seconds). */
const SAME_DUE = 6 * H;
/** A dip this small is rounding or a late reading, not a reset. */
const DIP = 3;

export type Reading = { ts: number; pct: number; due: number }; // s, 0..100, s
export type Window = {
  start: number; end: number; due: number;
  readings: Array<{ ts: number; pct: number }>;
  early: boolean; you: boolean; live: boolean;
};

/** What the account spent, by time: the cost up to `t`, and the time it
 *  reached a cost. */
export type Spending = { upTo(t: number): number; timeOf(cost: number): number };

const spent = (s: Spending, a: number, b: number) => Math.max(0, s.upTo(b) - s.upTo(a));

/**
 * The windows, oldest first. A window ends at its due date, or EARLY when the
 * gauge falls back before it (a reset the user spent, or one the provider
 * gave). `fixed`: the provider refills on a weekly clock even unused (Claude):
 * a week nobody read is still a week; otherwise (Codex) a window opens on use.
 */
export function buildWindows(readings: Reading[], resets: number[], now: number, spending: Spending, fixed: boolean): Window[] {
  const out: Window[] = [];
  const claims = [...resets].sort((a, b) => a - b);
  const sorted = readings.filter((r) => r.ts <= now).sort((a, b) => a.ts - b.ts);
  const max = (w: Window) => w.readings.reduce((m, r) => Math.max(m, r.pct), 0);
  const open = (start: number, r: Reading): Window => ({
    start, end: Math.min(r.due, now), due: r.due, readings: [{ ts: r.ts, pct: r.pct }], early: false, you: false, live: false,
  });
  sorted.forEach((r, i) => {
    const w = out[out.length - 1];
    if (!w) { out.push(open(Math.min(r.ts, r.due - WEEK_S), r)); return; }
    const prev = w.readings[w.readings.length - 1]!.ts;
    if (r.due < w.due - SAME_DUE) return; // an older window, read late by another session
    if (r.due > w.due + SAME_DUE) {
      const start = Math.max(r.due - WEEK_S, prev);
      out.push(open(Math.min(start, r.ts), r));
      return;
    }
    if (r.pct >= max(w) - DIP) { w.readings.push({ ts: r.ts, pct: r.pct }); return; }
    // Same due date, lower gauge: a reset, if what follows agrees.
    const next = sorted.slice(i + 1, i + 4).filter((n) => Math.abs(n.due - r.due) <= SAME_DUE);
    const claimed = claims.find((c) => c >= prev - 60 && c <= r.ts + 60);
    if (claimed == null && next.some((n) => n.pct >= max(w) - DIP)) return;
    out.push(open(claimed ?? prev, r));
  });

  // $ per point, where a window was read far enough to tell.
  const rates = out.map((w) => {
    const last = w.readings[w.readings.length - 1]!;
    return last.pct >= 20 ? spent(spending, w.start, last.ts) / last.pct : 0;
  }).filter((k) => k > 0).sort((a, b) => a - b);
  const rate = rates[Math.floor(rates.length / 2)] ?? 0;

  if (fixed) {
    for (let i = 0; i + 1 < out.length; i++) {
      const gap = out[i + 1]!.due - out[i]!.due;
      if (gap > WEEK_S * 1.5 && Math.abs(gap / WEEK_S - Math.round(gap / WEEK_S)) < 0.05) {
        const due = out[i]!.due + WEEK_S;
        out.splice(i + 1, 0, { start: out[i]!.due, end: due, due, readings: [], early: false, you: false, live: false });
      }
    }
    for (let last = out[out.length - 1]; last && last.due < now; last = out[out.length - 1]) {
      out.push({ start: last.due, end: Math.min(last.due + WEEK_S, now), due: last.due + WEEK_S, readings: [], early: false, you: false, live: false });
    }
  }
  // A reset spent inside a window the readings did not split.
  for (const c of claims) {
    const i = out.findIndex((w) => w.start + 900 < c && c < Math.min(w.due, now) - 900 && !(out[out.indexOf(w) + 1] && out[out.indexOf(w) + 1]!.start <= c + 900));
    const w = out[i];
    if (!w) continue;
    out.splice(i, 1, { ...w, end: c, readings: w.readings.filter((r) => r.ts < c) }, { ...w, start: c, readings: w.readings.filter((r) => r.ts >= c) });
  }
  // A first reading far below what was already spent: the gauge had been reset
  // before anyone looked. It is dated by what the reading still explains.
  if (rate > 0) {
    for (let i = 0; i < out.length; i++) {
      const w = out[i]!;
      const first = w.readings[0];
      if (!first) continue;
      const last = w.readings[w.readings.length - 1]!;
      const own = last.pct - first.pct >= 8 ? spent(spending, first.ts, last.ts) / (last.pct - first.pct) : rate;
      // Never under the usual rate: a week partly spent elsewhere reads cheap.
      const k = Math.min(rate * 1.6, Math.max(rate, own));
      if (spent(spending, w.start, first.ts) <= k * (2 * Math.max(first.pct, 1) + 8)) continue;
      const at = Math.min(first.ts - 1, Math.max(w.start + 1, spending.timeOf(spending.upTo(first.ts) - k * Math.max(first.pct, 0.5))));
      out.splice(i, 1, { ...w, end: at, readings: [] }, { ...w, start: at });
      i++;
    }
  }
  for (let i = 0; i < out.length; i++) {
    const w = out[i]!;
    const next = out[i + 1];
    w.end = Math.min(w.due, now, next?.start ?? Infinity);
    w.early = !!next && w.end < w.due - H;
    w.you = w.early && claims.some((c) => Math.abs(c - w.end) < 900);
    w.live = !next && now < w.due;
  }
  return out;
}

export type Request = { ts: number; session: number; model: number; cost: number };
export type Share = { hour: number; session: number; model: number; pct: number; cost: number };

/**
 * The window's points, shared out. `requests` = the account's, by time, inside
 * the window. After the last reading the gauge goes on at the rate it had
 * (`estimated`). Points no request explains go to session -1: spent elsewhere.
 */
export function shareWindow(w: Window, requests: Request[], rate: number, complete: boolean): { pct: number; estimated: number; cost: number; shares: Share[] } {
  const steps: Array<{ ts: number; pct: number }> = [{ ts: w.start, pct: 0 }];
  for (const r of w.readings) if (r.pct > steps[steps.length - 1]!.pct) steps.push(r);
  const lastRead = w.readings[w.readings.length - 1];
  const top = steps[steps.length - 1]!;
  const costTo = (t: number) => requests.reduce((s, r) => (r.ts <= t ? s + r.cost : s), 0);
  const total = requests.reduce((s, r) => s + r.cost, 0);
  const own = top.pct >= 10 ? costTo(top.ts) / top.pct : 0;
  const k = own > rate * 0.25 ? own : rate;
  let estimated = 0;
  if (k > 0 && (complete || !lastRead)) {
    const tail = total - costTo(Math.max(top.ts, lastRead?.ts ?? w.start));
    estimated = Math.min(100, top.pct + tail / k) - top.pct;
    if (estimated > 0.4) steps.push({ ts: w.end, pct: top.pct + estimated }); else estimated = 0;
  }
  const shares = new Map<number, Share>();
  const h0 = Math.floor(w.start / H);
  const add = (hour: number, session: number, model: number, pct: number, cost: number) => {
    // One number: a window is a week of hours, -1 = elsewhere.
    const key = ((hour - h0) * 2 ** 24 + session + 1) * 2 ** 20 + model + 1;
    const s = shares.get(key);
    if (s) { s.pct += pct; s.cost += cost; } else shares.set(key, { hour, session, model, pct, cost });
  };
  for (const r of requests) add(Math.floor(r.ts / H), r.session, r.model, 0, r.cost);
  // Each step: its points, its requests and what they cost.
  let at = 0;
  const parts = steps.slice(1).map((s, i) => {
    const from = at;
    let cost = 0;
    while (at < requests.length && requests[at]!.ts <= s.ts) cost += requests[at++]!.cost;
    return { ts: s.ts, points: s.pct - steps[i]!.pct, from, to: at, cost };
  });
  parts.forEach((p, i) => {
    let known = p.points;
    // The gauge moves by whole points: one late point is rounding, so the
    // neighbours must agree before it is called "elsewhere".
    const near = parts.slice(Math.max(0, i - 2), i + 3);
    const worth = near.reduce((s, n) => s + n.cost, 0);
    const points = near.reduce((s, n) => s + n.points, 0);
    if (p.cost <= 0 || (rate > 0 && p.cost < 0.2 * p.points * rate && worth < 0.45 * points * rate)) {
      known = rate > 0 ? Math.min(p.points, p.cost / rate) : 0;
      add(Math.floor(p.ts / H), -1, -1, p.points - known, 0);
    }
    if (p.cost > 0) for (let j = p.from; j < p.to; j++) add(Math.floor(requests[j]!.ts / H), requests[j]!.session, requests[j]!.model, (known * requests[j]!.cost) / p.cost, 0);
  });
  return { pct: steps[steps.length - 1]!.pct, estimated, cost: total, shares: [...shares.values()] };
}

/** $ per point over an account's windows (the median of the well-read ones). */
export function pointRate(windows: Window[], spending: Spending): number {
  const k = windows.flatMap((w) => {
    const last = w.readings[w.readings.length - 1];
    return last && last.pct >= 20 ? [spent(spending, w.start, last.ts) / last.pct] : [];
  }).filter((x) => x > 0).sort((a, b) => a - b);
  return k[Math.floor(k.length / 2)] ?? 0;
}

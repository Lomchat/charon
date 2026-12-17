'use client';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DAY_MS, type UsageStats } from '@/lib/usageStats';
import { IconArrowCounterclockwise } from '../icons';
import {
  currentWindow, INITIAL, level, metricOf, nowOf, resolveRange, windowsOf, type Dim, type Period, type UsageViewState, type View,
} from './usageModel';
import { AccountMark, Icon, Mark, nameOf, Seg } from './usageParts';
import UsageOverview, { rangeLabel } from './UsageOverview';
import UsageHabits from './UsageHabits';
import UsageRangePicker from './UsageRangePicker';
import { LimitDetail, LimitsAll, windowTitle } from './UsageLimits';
import UsageTip, { hideTip } from './UsageTip';
import type { UsageTarget } from './usageModalStore';
import './usage.css';

/**
 * The Usage modal (§14.141): what every account, project, model and session
 * used, what it was worth, and who filled a limit. ONE dataset is fetched;
 * every filter, period and drill-down is cut out of it here, at once.
 */

const PERIODS: Array<{ id: Period; label: string }> = [
  { id: '5h', label: '5h' }, { id: '24h', label: '24h' }, { id: '7d', label: '7d' }, { id: '30d', label: '30d' }, { id: 'all', label: 'All' },
];
const VIEWS: Array<{ id: View; label: string; icon: React.ReactNode }> = [
  { id: 'overview', label: 'Overview', icon: Icon.bars }, { id: 'limits', label: 'Limits', icon: Icon.tank }, { id: 'habits', label: 'Habits', icon: Icon.grid },
];
/** Where a click on an entity of each dimension leads. */
const NEXT: Record<Dim, Dim> = { account: 'project', project: 'session', model: 'session', session: 'model' };
const REFRESH_MS = 60_000;
const LIMITS_KEY = 'hub.usage.limits.v1';

// The last dataset, kept while the page lives: the modal reopens on it.
let kept: UsageStats | null = null;

function useUsageStats(): { stats: UsageStats | null; error: string | null } {
  const [stats, setStats] = useState(kept);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let first = true;
    const load = async () => {
      if (!document.hidden) {
        const res = await fetch(`/api/usage/stats${kept ? `?have=${encodeURIComponent(kept.rev)}` : ''}`).catch(() => null);
        const body = res?.status === 200 ? await res.json().catch(() => null) as UsageStats | null : null;
        if (dead) return;
        if (body?.hours) { kept = body; setStats(body); setError(null); }
        else if (res?.status !== 204 && !kept) setError(res ? `HTTP ${res.status}` : 'The hub does not answer');
      }
      // The request itself asks the machines what is new: look again soon.
      timer = setTimeout(() => { void load(); }, first || kept?.reading ? 8000 : REFRESH_MS);
      first = false;
    };
    void load();
    return () => { dead = true; if (timer) clearTimeout(timer); };
  }, []);
  return { stats, error };
}

const readShowLimits = () => { try { return localStorage.getItem(LIMITS_KEY) !== '0'; } catch { return true; } };
const writeShowLimits = (on: boolean) => { try { localStorage.setItem(LIMITS_KEY, on ? '1' : '0'); } catch { /* this visit only */ } };

const initial = (t: UsageTarget): UsageViewState => ({ ...INITIAL, view: t.view, ...(t.accountId ? { filters: { account: t.accountId } } : {}) });

export default function UsageModal({ target, onClose, onOpenSession }: { target: UsageTarget; onClose: () => void; onOpenSession: (id: string) => void }) {
  const { stats: d, error } = useUsageStats();
  const [st, setSt] = useState(() => initial(target));
  const [live, setLive] = useState(false);
  const [showLimits, setShowLimits] = useState(readShowLimits);
  const past = useRef<UsageViewState[]>([]);

  /** Every step can be undone by Escape. `sliding` = a drag in progress. */
  const go = (patch: Partial<UsageViewState>, sliding = false) => {
    if (!sliding) past.current = [...past.current.slice(-80), st];
    hideTip();
    setLive(sliding);
    setSt({ ...st, ...patch });
  };
  const step = (n: number) => {
    const list = d && st.filters.account ? windowsOf(d, st.filters.account) : null;
    const i = (st.win ?? (list?.length ?? 0) - 1) + n;
    if (list && i >= 0 && i < list.length) go({ win: i });
  };
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      const back = past.current.pop();
      hideTip();
      if (back) { setLive(false); setSt(back); } else onClose();
    } else if (st.view === 'limits' && e.key === 'ArrowLeft') step(-1);
    else if (st.view === 'limits' && e.key === 'ArrowRight') step(1);
  });
  useEffect(() => {
    const h = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', h);
    return () => { window.removeEventListener('keydown', h); hideTip(); };
  }, []);
  const open = useCallback((id: string) => { onClose(); onOpenSession(id); }, [onClose, onOpenSession]);

  const account = st.filters.account;
  const limits = st.view === 'limits';
  const windows = d && account ? windowsOf(d, account) : null;
  const index = windows ? Math.min(st.win ?? windows.length - 1, windows.length - 1) : 0;
  const range = d ? resolveRange(d, st) : null;

  /** A period chosen by hand: dragged, or on the calendar. */
  const setRange = (from: number, to: number, sliding = false) => {
    if (!d || !range) return;
    // From the account's last reset up to now: that IS its current window.
    const cycle = range.cycle && currentWindow(windowsOf(d, range.cycle)!);
    const untilNow = to >= nowOf(d);
    go(cycle && untilNow && Math.abs(cycle.start * 1000 - from) < 1000
      ? { period: 'current', last: range.period && range.period !== 'current' ? range.period : st.last }
      : { period: null, from, to: untilNow ? null : to }, sliding);
  };
  const pickAccount = (id: string | null) => {
    const filters = limits ? {} : { ...st.filters };
    if (!id || filters.account === id) delete filters.account; else filters.account = id;
    go({ filters, win: null, by: st.by === 'account' && filters.account ? 'project' : st.by });
  };
  /** Into an entity: it becomes a filter, split by what comes next. */
  const drill = (dim: Dim, key: string) => {
    const left = (['account', 'project', 'model', 'session'] as Dim[]).filter((x) => x !== dim && st.filters[x] == null && !(limits && x === 'account'));
    const next = left.includes(NEXT[dim]) ? NEXT[dim] : left[0] ?? dim;
    const filters = { ...st.filters, [dim]: key };
    go(limits ? { filters, limitBy: next as UsageViewState['limitBy'] } : { filters, by: next });
  };
  const release = (dim: Dim) => {
    const filters = { ...st.filters };
    delete filters[dim];
    go(limits ? { filters, limitBy: dim as UsageViewState['limitBy'] } : { filters, by: dim });
  };
  const chips = d && (
    <span className="us-chips">
      {(Object.keys(st.filters) as Dim[]).filter((k) => k !== 'account').map((k) => (
        <button key={k} type="button" className="us-chip" onClick={() => release(k)} aria-label={`Remove ${nameOf(d, k, st.filters[k]!)}`}>
          {k !== 'project' && <Mark d={d} dim={k} id={st.filters[k]!} />}<span>{nameOf(d, k, st.filters[k]!)}</span>{Icon.close}
        </button>
      ))}
    </span>
  );
  const listed = d ? d.accounts.filter((a) => !limits || windowsOf(d, a.id)) : [];

  return createPortal(
    <div className="app-modal-bg us-bg" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="us-modal" role="dialog" aria-modal="true" aria-label="Usage">
        <nav className="us-nav">
          <h1>Usage</h1>
          <div className="us-nav-g">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" className={st.view === v.id ? 'on' : ''} aria-current={st.view === v.id ? 'page' : undefined}
                onClick={() => {
                  if (v.id === st.view) return;
                  const filters = { ...st.filters };
                  if (v.id === 'limits' && d && filters.account && !windowsOf(d, filters.account)) delete filters.account;
                  go({ view: v.id, filters, win: null });
                }}>{v.icon}{v.label}</button>
            ))}
          </div>
          <hr />
          <div className="us-nav-g">
            <button type="button" className={account == null ? 'on' : ''} aria-pressed={account == null} onClick={() => pickAccount(null)}>{Icon.all}All</button>
            {d && listed.map((a) => {
              const list = windowsOf(d, a.id);
              const w = list && currentWindow(list);
              return (
                <button key={a.id} type="button" className={`us-ac${account === a.id ? ' on' : ''}`} aria-pressed={account === a.id} onClick={() => pickAccount(a.id)}>
                  <AccountMark d={d} id={a.id} />
                  <span className="us-ac-t">
                    <span><span>{a.name}</span>{w && <em>{level(w)}</em>}</span>
                    {w && <span className="us-mb"><i className={w.pct >= 90 ? 'hot' : ''} style={{ width: `${Math.max(2, Math.min(100, w.pct))}%` }} /></span>}
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
        <button type="button" className="us-x" aria-label="Close" onClick={onClose}>{Icon.close}</button>
        <main className="us-main">
          {!d || !range ? <div className="us-none">{error ?? 'Reading…'}</div> : <>
            <div className="us-top">
              <div className="us-ttl">{account ? <><AccountMark d={d} id={account} size={26} />{nameOf(d, 'account', account)}</> : 'All accounts'}</div>
              {limits && windows && (
                <div className="us-when">
                  <button type="button" aria-label="Previous window" disabled={index <= 0} onClick={() => step(-1)}>{Icon.left}</button>
                  <span>{windowTitle(windows[index]!)}</span>
                  <button type="button" aria-label="Next window" disabled={index >= windows.length - 1} onClick={() => step(1)}>{Icon.right}</button>
                </div>
              )}
              {st.view === 'habits' && chips}
              <span className="us-sp" />
              {!!d.reading && <span className="us-reading"><IconArrowCounterclockwise />Reading the history…</span>}
              {!limits && <>
                <UsageRangePicker d={d} range={range} label={rangeLabel(d, range)} filters={st.filters} metric={st.metric} onRange={(from, to) => setRange(from, to)} />
                <Seg label="Period" value={range.period} options={range.cycle ? [{ id: 'current' as Period, label: 'Current' }, ...PERIODS] : PERIODS}
                  onPick={(id) => go(id === 'current' ? { period: id, last: range.period && range.period !== 'current' ? range.period : st.last } : { period: id })} />
              </>}
            </div>
            {st.view === 'overview' && (
              <UsageOverview d={d} range={range} filters={st.filters} metric={st.metric} by={st.by} live={live} chips={chips}
                showLimits={showLimits} onLimits={(on) => { setShowLimits(on); writeShowLimits(on); }}
                onMetric={(metric) => { if (metric !== st.metric) go({ metric: metricOf(metric).id }); }} onBy={(by) => go({ by })} onPick={(key) => drill(st.by, key)}
                onZoom={(from, to) => go({ period: null, from, to: to >= nowOf(d) ? null : to })}
                onGrab={() => go({})}
                onSlide={(from, to) => setRange(from, to, true)}
                onWindow={(id, win) => go({ view: 'limits', filters: { ...st.filters, account: id }, win })} onOpenSession={open} />
            )}
            {st.view === 'habits' && (
              <UsageHabits d={d} filters={st.filters} range={range} metric={st.metric}
                onDay={(start) => go({ view: 'overview', period: null, from: start, to: start + DAY_MS >= nowOf(d) ? null : start + DAY_MS })} />
            )}
            {limits && (windows && account ? (
              <LimitDetail d={d} account={account} index={index} by={st.limitBy} filters={st.filters} chips={chips}
                onBy={(limitBy) => go({ limitBy })} onPick={(key) => drill(st.limitBy, key)} onWindow={(win) => { if (win !== index) go({ win }); }} onOpenSession={open} />
            ) : <LimitsAll d={d} onPick={(id) => go({ filters: { account: id }, win: null })} />)}
          </>}
        </main>
      </div>
      <UsageTip />
    </div>, document.body);
}


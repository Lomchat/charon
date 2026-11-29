'use client';
// The calendar (§14.126): a header button opening a month of every
// account's dated facts, one colour per account — a ring where a weekly
// limit refills, a filled dot where a banked reset expires unused — and the
// routines' runs (a neutral diamond, §14.120). Below: the picked day (none
// on open), then one row per account (next refill, banked resets → the
// resets modal). Only what the providers said and the routines' own
// schedules; nothing guessed. A banked reset ending within 48h lights the
// button's dot and heads the popover as a notice; its OK clears it hub-wide.
// The phone's menu toggle carries the same dot (`ResetNoticeDot`). A picked
// day's banked reset is spent from its chip: a first click arms it, the
// second claims it (irreversible), the answer stays under the day.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { PROVIDERS, type SessionProvider } from '@/lib/sessionCapabilities';
import { providerName } from '@/lib/providerText';
import type { AccountsResponse, ProviderAccount } from '@/lib/providerAccounts';
import { api } from '@/lib/api';
import { describeSchedule } from '@/lib/routineSchedule';
import type { RoutineView } from '@/lib/types/api';
import { apiErrorText } from '@/lib/providerAccounts';
import type { AccountResetOutcome } from '@/lib/server/hub/types';
import AgentLogo from './AgentLogo';
import { IconArrowCounterclockwise, IconArrowRepeat, IconCalendar3 } from './icons';
import { putAccountUsage, putResetNoticesSeen, useAccounts } from './accountsStore';
import { putUsage } from './usageStore';
import { openAccountResets } from './resetsStore';
import { claimHeaderPopover, releaseHeaderPopover } from './HeaderSessionNav';
import {
  RESET_OUTCOME, accountEvents, accountShortName, accountTone, dayKey, fmtDay, fmtIn, fmtMonth, fmtShortDay, fmtTime, monthDays,
  resetNotices, routineRuns, type ResetEvent, type ResetNotice,
} from './accountResets';
import { fmtPct, sevClass } from './usageGauges';

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

type Row = { account: ProviderAccount; tone: string; events: ResetEvent[] };
type Notice = { n: ResetNotice; row: Row };
/** One thing on a day: an account's fact, or a routine's run. */
type Item = { at: number; e: ResetEvent; row: Row; routine?: undefined } | { at: number; routine: RoutineView; e?: undefined; row?: undefined };

/** A banked reset clicked in the day tile: armed, being claimed, or its
 *  answer (shown on its day even once the spent grant left the calendar). */
type Claim = {
  key: string; day: string; at: number; account: ProviderAccount; tone: string; grantId: string;
  phase: 'armed' | 'busy' | 'done'; outcome?: AccountResetOutcome; reason?: string | null; error?: string | null;
};
const ARM_MS = 4000;

const toneStyle = (tone: string) => ({ ['--tone' as string]: tone }) as CSSProperties;

function whoOf(a: ProviderAccount): string {
  const n = accountShortName(a);
  return `${providerName(a.provider)}${a.number > 1 ? ` ${a.number}` : ''}${n ? ` · ${n}` : ''}`;
}

/** Accounts with a usage API (Cursor publishes none), in account order: the
 *  colour follows the account, whatever month is shown. */
function calendarRows(data: AccountsResponse, enabled: Readonly<Record<SessionProvider, boolean>>, now: number): Row[] {
  return data.accounts
    .filter((a) => enabled[a.provider] && !PROVIDERS[a.provider].usageDashboardUrl)
    .map((account, i) => ({ account, tone: accountTone(i), events: accountEvents(account.id, data.usage[account.id] ?? null, now) }));
}

/** Every account's un-OK'd notices, soonest first. */
function rowNotices(rows: Row[], data: AccountsResponse, now: number): Notice[] {
  const seen = data.resetNoticesSeen ?? [];
  return rows.flatMap((row) => resetNotices(row.account.id, data.usage[row.account.id] ?? null, seen, now).map((n) => ({ n, row })))
    .sort((a, b) => a.n.expiresAt - b.n.expiresAt);
}

/** A clock that moves once a minute: a notice lights up on its own. */
function useMinuteClock(): [number, (t: number) => void] {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  return [now, setNow];
}

/** The phone's menu toggle: the calendar lives in its drawer, so the dot
 *  rides the toggle too. Its own component: a usage reading re-renders it,
 *  never the hub root (§14.115). */
export function ResetNoticeDot({ enabled }: { enabled: Readonly<Record<SessionProvider, boolean>> }) {
  const { data } = useAccounts();
  const [now] = useMinuteClock();
  const any = useMemo(() => rowNotices(calendarRows(data, enabled, now), data, now).length > 0, [data, enabled, now]);
  return any ? <span className="model-notice-dot" aria-hidden="true" /> : null;
}

function itemLine(it: Item): string {
  if (it.routine) return `${fmtTime(it.at)} ${it.routine.name} — routine`;
  const { e } = it; const who = whoOf(it.row.account);
  return e.kind === 'refill'
    ? `${fmtTime(e.at)} ${who} — ${e.what.join(' + ')} refill`
    : `${fmtTime(e.at)} ${who} — ${e.what.join(', ')}${e.count && e.count > 1 ? ` ×${e.count}` : ''} expires`;
}

/** A picked day's banked reset: its chip spends it (armed, then claimed). */
function ResetChip({ e, claimKey, claim, onClick }: { e: ResetEvent; claimKey: string; claim: Claim | null; onClick: () => void }) {
  const armed = claim?.key === claimKey && claim.phase === 'armed';
  const busy = claim?.key === claimKey && claim.phase === 'busy';
  const what = `${e.what.join(' · ')}${e.count && e.count > 1 ? ` ×${e.count}` : ''}`;
  return (
    <button type="button" className={`rcal-ev-what is-expiry rcal-use${armed ? ' is-armed' : ''}`}
      disabled={claim?.phase === 'busy'} onClick={onClick}
      title={armed ? 'click again: irreversible' : 'use this reset'}
      aria-label={armed ? `Confirm: use ${what}` : `Use ${what}`}>
      <IconArrowCounterclockwise />
      {busy ? 'resetting…' : armed ? 'use reset?' : what}
    </button>
  );
}

export default function ResetCalendar({ enabled, onOpen, onOpenRoutine }: {
  /** Backends switched on (Settings): others stay off the calendar. */
  enabled: Readonly<Record<SessionProvider, boolean>>;
  /** A run's row opens its routine's settings (the routines modal). */
  onOpenRoutine?: (id: string) => void;
  /** Opening it (the phone closes nothing: it unfolds inside the drawer). */
  onOpen?: () => void;
}) {
  const { data } = useAccounts();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useMinuteClock();
  const [view, setView] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [picked, setPicked] = useState<string | null>(null);
  // null = never read; kept between openings (a stale list beats a blank).
  const [routines, setRoutines] = useState<RoutineView[] | null>(null);
  // The notice whose OK is in flight / failed (pessimistic, like Settings'
  // new-model notices: gone only once the hub saved it).
  const [acking, setAcking] = useState<string | null>(null);
  const [ackFailed, setAckFailed] = useState<string | null>(null);
  const [claim, setClaim] = useState<Claim | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  // The popover's identity for the header's one-open-popover rule.
  const [id] = useState(() => ({}));

  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    claimHeaderPopover(id, close);
    let live = true;
    api.listRoutines()
      .then((r) => { if (live) setRoutines(r.routines); })
      .catch(() => { if (live) setRoutines((prev) => prev ?? []); });
    // A CLICK outside closes it, not a press: on a phone it unfolds inside
    // the scrolling drawer, and every swipe there starts with a press.
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      // The resets modal opened from here is not "outside".
      if (wrapRef.current?.contains(target) || target?.closest?.('.app-modal-bg')) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.rst-modal')) setOpen(false); };
    document.addEventListener('click', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      live = false;
      document.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
      releaseHeaderPopover(id);
    };
  }, [open, id, close]);

  // An armed chip not confirmed soon goes back to rest.
  useEffect(() => {
    if (claim?.phase !== 'armed') return;
    const t = setTimeout(() => setClaim((c) => (c === claim ? null : c)), ARM_MS);
    return () => clearTimeout(t);
  }, [claim]);

  const rows: Row[] = useMemo(() => calendarRows(data, enabled, now), [data, enabled, now]);
  const notices = useMemo(() => rowNotices(rows, data, now), [rows, data, now]);
  // Routine runs from now to the end of the month shown (its 6 weeks).
  const runs: Item[] = useMemo(() => {
    const grid = monthDays(view.y, view.m);
    const end = new Date(grid[grid.length - 1]!); end.setHours(23, 59, 59, 999);
    return (routines ?? []).flatMap((routine) => routineRuns(routine, now, end.getTime()).map((at) => ({ at, routine })));
  }, [routines, view, now]);
  const byDay = useMemo(() => {
    const m = new Map<string, Item[]>();
    const add = (it: Item) => { const k = dayKey(it.at); const list = m.get(k) ?? []; list.push(it); m.set(k, list); };
    for (const row of rows) for (const e of row.events) add({ at: e.at, e, row });
    for (const it of runs) add(it);
    for (const list of m.values()) list.sort((a, b) => a.at - b.at);
    return m;
  }, [rows, runs]);
  const soon = notices.length > 0;

  function acknowledge(key: string) {
    setAcking(key);
    setAckFailed(null);
    api.ackResetNotices([key]).then(
      (r) => { putResetNoticesSeen(r.seen); setAcking(null); },
      () => { setAckFailed(key); setAcking(null); },
    );
  }

  /** First click arms, the second spends ONE reset of the grant. */
  function spendReset(e: ResetEvent, row: Row, day: string) {
    if (!e.grantId || claim?.phase === 'busy') return;
    const key = `${row.account.id}:${e.grantId}`;
    if (claim?.key !== key || claim.phase !== 'armed') {
      setClaim({ key, day, at: e.at, account: row.account, tone: row.tone, grantId: e.grantId, phase: 'armed' });
      return;
    }
    const armed = claim;
    setClaim({ ...armed, phase: 'busy' });
    api.claimAccountReset(row.account.id, e.grantId).then(
      (r) => {
        if (r.usage) { putUsage(null, r.usage); putAccountUsage(r.usage); }
        setClaim({ ...armed, phase: 'done', outcome: r.outcome, reason: r.reason });
      },
      (err) => setClaim({ ...armed, phase: 'done', outcome: 'error', error: apiErrorText(err) }),
    );
  }
  function pickDay(k: string) {
    setPicked(k);
    if (claim && claim.phase !== 'busy' && claim.day !== k) setClaim(null);
  }

  function toggle() {
    if (open) { setOpen(false); return; }
    const d = new Date(); const t = Date.now();
    setNow(t);
    setView({ y: d.getFullYear(), m: d.getMonth() });
    // Opens with no day picked: the user picks one.
    setPicked(null);
    if (claim?.phase !== 'busy') setClaim(null);
    setOpen(true);
    onOpen?.();
  }
  function shift(by: number) {
    setView(({ y, m }) => { const d = new Date(y, m + by, 1); return { y: d.getFullYear(), m: d.getMonth() }; });
  }
  const todayKey = dayKey(now);
  const todayStart = new Date(now); todayStart.setHours(0, 0, 0, 0);
  const isThisMonth = (() => { const d = new Date(now); return d.getFullYear() === view.y && d.getMonth() === view.m; })();
  const pickedEvents = picked ? byDay.get(picked) ?? [] : [];
  const claimShown = claim?.phase === 'done' && claim.day === picked ? claim : null;
  const claimVerdict = claimShown?.outcome ? RESET_OUTCOME[claimShown.outcome] : null;

  return (
    <div className={`rcal-anchor${open ? ' is-open' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className={`head-btn model-notice-anchor rcal-trigger${open ? ' is-on' : ''}`}
        onClick={toggle}
        aria-expanded={open}
        title={soon ? 'calendar — a reset expires within 48h' : 'calendar'}
        aria-label={soon ? 'calendar, a reset expires within 48h' : 'calendar'}
        data-label="calendar"
      >
        <IconCalendar3 />
        {soon && <span className="model-notice-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div className="rcal-pop pop-kit" role="dialog" aria-label="Calendar">
          <div className="pop-head">
            <span className="pop-title">{fmtMonth(view.y, view.m)}</span>
            {!isThisMonth && (
              <button type="button" className="pop-icon-btn rcal-today-btn" onClick={() => { const d = new Date(now); setView({ y: d.getFullYear(), m: d.getMonth() }); pickDay(todayKey); }}
                title="today" aria-label="back to today">●</button>
            )}
            <button type="button" className="pop-icon-btn" onClick={() => shift(-1)} title="previous month" aria-label="previous month">‹</button>
            <button type="button" className="pop-icon-btn" onClick={() => shift(1)} title="next month" aria-label="next month">›</button>
          </div>

          {notices.length > 0 && (
            <div className="rcal-notices" aria-label="Expiring resets">
              {notices.map(({ n, row }) => (
                <div key={n.key} className="model-release-notice rcal-notice" role="status" style={toneStyle(row.tone)}>
                  <span className="model-release-text">
                    <span className="model-release-cli" title={whoOf(row.account)}>
                      <i className="rcal-swatch" aria-hidden />
                      <AgentLogo kind={row.account.provider} profileNumber={row.account.number} size={13} title="" />
                      <span className="rcal-notice-who">{accountShortName(row.account) || providerName(row.account.provider)}</span>
                    </span>
                    <span>
                      <strong>{n.title}{n.count > 1 ? ` ×${n.count}` : ''}</strong> <span className="rcal-notice-in">expires {fmtIn(n.expiresAt, now)}</span>
                      <span className="rcal-notice-when"> · {fmtDay(n.expiresAt, now)} {fmtTime(n.expiresAt)}</span>
                    </span>
                  </span>
                  <button type="button" disabled={acking !== null} onClick={() => acknowledge(n.key)}
                    aria-label={`Acknowledge: ${n.title} expires ${fmtIn(n.expiresAt, now)}`}>
                    {acking === n.key ? 'Saving…' : 'OK'}
                  </button>
                  {ackFailed === n.key && <span className="model-release-error">Could not save. Try again.</span>}
                </div>
              ))}
            </div>
          )}

          <div className="pop-tile rcal-month">
            <div className="rcal-week" aria-hidden>{WEEKDAYS.map((d, i) => <span key={i}>{d}</span>)}</div>
            <div className="rcal-grid">
              {monthDays(view.y, view.m).map((d) => {
                const k = dayKey(d);
                const evs = byDay.get(k) ?? [];
                // One mark per (account, kind), one for all routines: a day
                // reads at a glance.
                const markKey = (x: Item) => x.routine ? 'routine' : `${x.row.account.id}-${x.e.kind}`;
                const marks = evs.filter((x, i) => evs.findIndex((y) => markKey(y) === markKey(x)) === i);
                const cls = [
                  'rcal-day',
                  d.getMonth() !== view.m && 'is-out',
                  k === todayKey && 'is-today',
                  d < todayStart && 'is-past',
                  k === picked && 'is-picked',
                  evs.length > 0 && 'has-events',
                ].filter(Boolean).join(' ');
                return (
                  <button type="button" key={k} className={cls} onClick={() => pickDay(k)}
                    title={evs.length ? evs.map(itemLine).join('\n') : undefined}
                    aria-label={`${fmtDay(d.getTime(), now)}${evs.length ? `, ${evs.length} event${evs.length > 1 ? 's' : ''}` : ''}`}
                    aria-pressed={k === picked}>
                    <span className="rcal-num">{d.getDate()}</span>
                    <span className="rcal-marks" aria-hidden>
                      {marks.slice(0, 4).map((x) => x.routine
                        ? <i key="routine" className="rcal-mark is-routine" />
                        : <i key={markKey(x)} className={`rcal-mark is-${x.e.kind}`} style={toneStyle(x.row.tone)} />)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {(pickedEvents.length > 0 || claimShown) && (
            <div className="pop-tile rcal-day-tile">
              <div className="pop-tile-label">{picked === todayKey ? 'Today' : fmtDay(pickedEvents[0]?.at ?? claimShown!.at, now)}</div>
              {pickedEvents.map(({ e, row, routine, at }, i) => routine ? (
                <button key={i} type="button" className="rcal-ev is-routine" disabled={!onOpenRoutine}
                  onClick={() => { setOpen(false); onOpenRoutine?.(routine.id); }}
                  title={`${routine.name} · ${describeSchedule(routine)} · ${routine.vpsName ?? ''}:${routine.cwd}`}>
                  <i className="rcal-mark is-routine" aria-hidden />
                  <span className="rcal-ev-time">{fmtTime(at)}</span>
                  <AgentLogo kind={routine.kind} size={12} title="" />
                  <span className="rcal-ev-who">{routine.name}</span>
                  <span className="rcal-ev-what is-routine">
                    <IconArrowRepeat />{routine.vpsName ?? 'routine'}
                  </span>
                </button>
              ) : (
                <div key={i} className="rcal-ev" style={toneStyle(row.tone)}>
                  <i className={`rcal-mark is-${e.kind}`} aria-hidden />
                  <span className="rcal-ev-time">{fmtTime(e.at)}</span>
                  <AgentLogo kind={row.account.provider} profileNumber={row.account.number} size={12} title="" />
                  <span className="rcal-ev-who" title={whoOf(row.account)}>{accountShortName(row.account) || providerName(row.account.provider)}</span>
                  {e.kind === 'expiry' && e.grantId ? (
                    <ResetChip e={e} claimKey={`${row.account.id}:${e.grantId}`} claim={claim} onClick={() => spendReset(e, row, picked!)} />
                  ) : (
                    <span className={`rcal-ev-what is-${e.kind}`}>
                      {e.kind === 'expiry' && <IconArrowCounterclockwise />}
                      {e.what.join(' · ')}{e.count && e.count > 1 ? ` ×${e.count}` : ''}
                    </span>
                  )}
                </div>
              ))}
              {claimShown && (
                <div className={`rcal-claim${claimVerdict?.ok ? ' is-ok' : ''}`} role="status" style={toneStyle(claimShown.tone)}>
                  <span aria-hidden>{claimVerdict?.ok ? '✓' : '·'}</span>
                  <AgentLogo kind={claimShown.account.provider} profileNumber={claimShown.account.number} size={12} title="" />
                  <b>{claimVerdict?.text}</b>
                  {(claimShown.error || (claimShown.reason && !claimVerdict?.ok)) && (
                    <span className="rcal-claim-why">{claimShown.error ?? claimShown.reason!.replace(/_/g, ' ')}</span>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="pop-tile rcal-accounts">
            {rows.length ? rows.map((row) => {
              const usage = data.usage[row.account.id] ?? null;
              const next = row.events.find((e) => e.kind === 'refill') ?? null;
              const weekly = usage?.ok ? usage.sevenDay?.utilization ?? null : null;
              const resets = usage?.resets?.available ?? 0;
              // Facts, not controls: the only action in a row is its resets pill.
              return (
                <div key={row.account.id} className="rcal-acct" style={toneStyle(row.tone)}>
                  <span className="rcal-acct-who" title={whoOf(row.account)}>
                    <i className="rcal-swatch" aria-hidden />
                    <AgentLogo kind={row.account.provider} profileNumber={row.account.number} size={13} title="" />
                    <span className="rcal-acct-name">{accountShortName(row.account) || providerName(row.account.provider)}</span>
                  </span>
                  {weekly != null && <span className={`rcal-acct-pct um-${sevClass(undefined, weekly)}`} title="weekly limit used">{fmtPct(weekly)}</span>}
                  {next && (
                    <span className="rcal-acct-next" title={`${next.what.join(' + ')} refill · ${fmtDay(next.at, now)} ${fmtTime(next.at)}`}>
                      ↻ {next.at - now < 48 * 3_600_000 ? fmtIn(next.at, now) : fmtShortDay(next.at)}
                    </span>
                  )}
                  {resets > 0 && (
                    <button type="button" className="pop-action rcal-acct-resets" onClick={() => openAccountResets(row.account.id)}
                      title="banked limit resets" aria-label={`${resets} limit reset${resets > 1 ? 's' : ''}`}>
                      <IconArrowCounterclockwise />{resets}
                    </button>
                  )}
                </div>
              );
            }) : <div className="um-empty rcal-none">No account</div>}
          </div>

          <div className="rcal-key" aria-hidden>
            <span><i className="rcal-mark is-refill" /> limit refills</span>
            <span><i className="rcal-mark is-expiry" /> reset expires</span>
            {!!routines?.some((r) => r.enabled) && <span><i className="rcal-mark is-routine" /> routine</span>}
          </div>
        </div>
      )}
    </div>
  );
}

'use client';
// Pick a banked limit reset and spend it (§14.126). Irreversible at the
// provider: the button names what it spends, the grant must be one the hub
// read, and the answer — refilled, or nothing used — replaces the list.
// Every grant can be picked: "nothing to reset" is the provider's last hint,
// the claim is judged again and a refusal spends nothing.
import { useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { providerName } from '@/lib/providerText';
import { apiErrorText } from '@/lib/providerAccounts';
import type { AccountResetGrant, AccountResetOutcome, AccountUsage } from '@/lib/server/hub/types';
import AgentLogo from './AgentLogo';
import Modal, { ModalError } from './Modal';
import { SetChip } from './SettingsKit';
import { IconArrowCounterclockwise } from './icons';
import { putAccountUsage, useAccounts } from './accountsStore';
import { putUsage } from './usageStore';
import { RESET_OUTCOME, accountShortName, blockedText, fmtDay, fmtIn, grantWindows, type ResetWindow } from './accountResets';
import { fmtPct, sevClass } from './usageGauges';

function Gauge({ w, after }: { w: ResetWindow; after?: boolean }) {
  const pct = w.pct;
  return (
    <span className="rst-gauge" title={`${w.label} · ${fmtPct(pct)} used`}>
      <span className="rst-gauge-label">{w.label}</span>
      <span className={`rst-gauge-bar um-${sevClass(undefined, pct)}`} aria-hidden>
        <span style={{ width: `${Math.min(100, Math.max(0, pct ?? 0))}%` }} />
      </span>
      <span className="rst-gauge-pct">{fmtPct(pct)}{after ? null : <em> → 0</em>}</span>
    </span>
  );
}

function Expiry({ at, now }: { at: string | null; now: number }) {
  if (!at) return <span className="rst-expiry">no expiry</span>;
  const t = Date.parse(at);
  const soon = t - now < 3 * 86_400_000;
  return <span className={`rst-expiry${soon ? ' is-soon' : ''}`} title={new Date(t).toLocaleString()}>until {fmtDay(t, now)} · {fmtIn(t, now)}</span>;
}

function GrantRow({ g, usage, selected, onPick, now, disabled }: {
  g: AccountResetGrant; usage: AccountUsage | null; selected: boolean; onPick: () => void; now: number; disabled: boolean;
}) {
  return (
    <button type="button" role="radio" aria-checked={selected} className={`st-pick rst-grant${selected ? ' on' : ''}`}
      disabled={disabled} onClick={onPick} title={g.description ?? undefined}>
      <span className="st-radio" aria-hidden="true" />
      <span className="st-pick-tx">
        <span className="rst-grant-title">
          <b>{g.title}</b>
          {g.left > 1 && <SetChip>×{g.left}</SetChip>}
        </span>
        <span className="rst-gauges">{grantWindows(g, usage).map((w) => <Gauge key={w.key} w={w} />)}</span>
        <span className="rst-grant-meta">
          <Expiry at={g.expiresAt} now={now} />
          {!g.usable && <span className="rst-blocked">{blockedText(g.blockedBy)}</span>}
        </span>
      </span>
    </button>
  );
}

export default function ResetsModal({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const { data } = useAccounts();
  const account = data.accounts.find((a) => a.id === accountId) ?? null;
  const usage = data.usage[accountId] ?? null;
  const grants = useMemo(() => usage?.resets?.grants ?? [], [usage]);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ outcome: AccountResetOutcome; reason: string | null; grant: AccountResetGrant } | null>(null);
  const [now] = useState(() => Date.now());
  // The user's pick, else the soonest-expiring usable grant, else the soonest.
  const selected = grants.find((g) => g.id === picked) ?? grants.find((g) => g.usable) ?? grants[0] ?? null;

  function spend() {
    if (!selected || busy) return;
    const grant = selected;
    setBusy(true); setError(null);
    api.claimAccountReset(accountId, grant.id).then(
      (r) => {
        if (r.usage) { putUsage(null, r.usage); putAccountUsage(r.usage); }
        setResult({ outcome: r.outcome, reason: r.reason, grant });
        setBusy(false);
      },
      (e) => { setError(apiErrorText(e)); setBusy(false); },
    );
  }

  const who = account ? accountShortName(account) : '';
  const left = usage?.resets?.available ?? 0;
  const verdict = result ? RESET_OUTCOME[result.outcome] : null;
  return (
    <Modal title={result ? (verdict?.ok ? 'Reset used' : 'No reset used') : `${left} reset${left === 1 ? '' : 's'}`}
      icon={<IconArrowCounterclockwise />} locked={busy} onClose={onClose}
      sub={account && (
        <span className="rst-who">
          <AgentLogo kind={account.provider} profileNumber={account.number} size={11} title="" />
          {providerName(account.provider)}{who ? ` · ${who}` : ''}
        </span>
      )}
      foot={result ? <button type="button" className="st-btn primary" autoFocus onClick={onClose}>Done</button> : <>
        <button type="button" className="st-btn" autoFocus disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="st-btn primary" disabled={!selected || busy} onClick={spend}>
          <IconArrowCounterclockwise />{busy ? 'Resetting…' : 'Use reset'}
        </button>
      </>}>
      {result ? (
        <div className={`rst-result${verdict?.ok ? ' is-ok' : ''}`}>
          <div className="rst-result-line">
            <span aria-hidden>{verdict?.ok ? '✓' : '·'}</span>
            <b>{verdict?.text}</b>
            {result.reason && !verdict?.ok && <span className="rst-reason">{result.reason.replace(/_/g, ' ')}</span>}
          </div>
          {/* The windows it refilled, read fresh after the claim. */}
          {verdict?.ok && <div className="rst-gauges">{grantWindows({ ...result.grant, used: null }, usage).map((w) => <Gauge key={w.key} w={w} after />)}</div>}
        </div>
      ) : grants.length ? (
        <div className="st-picks" role="radiogroup" aria-label="Resets">
          {grants.map((g) => (
            <GrantRow key={g.id} g={g} usage={usage} now={now} disabled={busy}
              selected={selected?.id === g.id} onPick={() => setPicked(g.id)} />
          ))}
        </div>
      ) : (
        <p className="am-empty">No reset left</p>
      )}
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}

'use client';
import { useState, type ReactNode } from 'react';
import dynamic from '@/app/dynamic';
import { api } from '@/lib/api';
import { PROVIDERS, SESSION_PROVIDERS, type SessionProvider } from '@/lib/sessionCapabilities';
import { providerName } from '@/lib/providerText';
import {
  apiErrorText, loginDaysLeft, openCodeAccountLabel, providerAccountLabel, LOGIN_EXPIRY_WARN_DAYS, OPENCODE_GO,
  type EndpointAccount, type ProviderAccount,
} from '@/lib/providerAccounts';
import { ENDPOINT_ENGINES, endpointModelCheck } from '@/lib/customEndpoints';
import type { AccountUsage } from '@/lib/server/hub/types';
import type { Vps } from '@/lib/types/api';
import AgentLogo, { BrandLogo } from './AgentLogo';
import Switch from './Switch';
import Modal from './Modal';
import { IconArrowDown, IconArrowUp, IconEye, IconPencil, IconPeople, IconPlus, IconTick, IconTrash } from './icons';
import { UsageRings } from './UsageMeter';
import { refreshAccounts, useAccounts } from './accountsStore';
import { refreshEndpointAccountUsage, useEndpointAccountsFeed } from './endpointUsage';
import { refreshSavedEndpoints, useSavedEndpoints } from './savedEndpointsStore';
import { useEndpointUsage } from './usageStore';
const CustomEndpointModal = dynamic(() => import('./CustomEndpointModal'), { ssr: false });
const OpenCodeAccountModal = dynamic(() => import('./OpenCodeAccountModal'), { ssr: false });

/**
 * Accounts (§14.115): every Claude, Codex and Cursor login, owned by the hub
 * and usable on every VPS. Sign in once here; the hub keeps each login fresh
 * and hands the VPSes short-lived credentials. An OpenCode Go key sits beside
 * them: limits to watch, and a connection for Claude and Codex sessions.
 */
export default function AccountsModal({ enabled, vpsList, onLogin, onClose }: {
  /** Backends switched on in Settings (others are hidden). */
  enabled: (provider: SessionProvider) => boolean;
  /** Open the sign-in for a provider (`account` = sign that one in again). */
  onLogin: (provider: SessionProvider, account?: ProviderAccount) => void;
  /** Where an edited OpenCode connection can be tested from. */
  vpsList: Vps[];
  onClose: () => void;
}) {
  const { data, loaded } = useAccounts();
  useEndpointAccountsFeed(data.endpointAccounts);
  const [adding, setAdding] = useState(false);
  const providers = SESSION_PROVIDERS.filter(enabled);
  const { waiting, unmatched } = data.migration;

  const count = data.accounts.length + data.endpointAccounts.length;

  return (
    <Modal title="Accounts" icon={<IconPeople />} size="md" onClose={onClose}
      sub={loaded ? `${count} account${count === 1 ? '' : 's'}, on every machine` : 'Loading…'}>
      {(waiting > 0 || unmatched > 0) && (
        <div className="confirm-target">
          {waiting > 0 && <span>{waiting} session{waiting > 1 ? 's' : ''} will move to {waiting > 1 ? 'their' : 'its'} account at a quiet moment.</span>}
          {unmatched > 0 && <span>{unmatched} session{unmatched > 1 ? 's' : ''} still run{unmatched > 1 ? '' : 's'} on a machine login: add {unmatched > 1 ? 'their accounts' : 'its account'}, or pick one in the session.</span>}
        </div>
      )}
      {loaded && providers.map((provider) => {
        const list = data.accounts.filter((a) => a.provider === provider);
        return (
          <section key={provider} className="st-card">
            <div className="st-card-h is-bar">
              <AgentLogo kind={provider} size={16} title="" />
              <span className="st-card-title">{providerName(provider)}</span>
              {list.length === 0 && <span className="st-card-aside">No account</span>}
              <span className="st-gap" />
              <button type="button" className="st-btn sm" onClick={() => onLogin(provider)}><IconPlus />Add account</button>
            </div>
            {list.map((a, i) => (
              <AccountRow key={a.id} account={a} usage={data.usage[a.id] ?? null}
                canUp={i > 0} canDown={i < list.length - 1}
                onMove={(dir) => {
                  const order = list.map((x) => x.id);
                  const j = i + dir;
                  [order[i], order[j]] = [order[j], order[i]];
                  void api.reorderAccounts(provider, order).then(() => refreshAccounts());
                }}
                onLogin={() => onLogin(provider, a)} />
            ))}
          </section>
        );
      })}
      {loaded && (
        <section className="st-card">
          <div className="st-card-h is-bar">
            <BrandLogo brand="opencode" size={16} />
            <span className="st-card-title">{OPENCODE_GO}</span>
            {data.endpointAccounts.length === 0 && <span className="st-card-aside">No account</span>}
            <span className="st-gap" />
            <button type="button" className="st-btn sm" onClick={() => setAdding(true)}><IconPlus />Add account</button>
          </div>
          {data.endpointAccounts.map((a, i) => <OpenCodeRow key={a.id} account={a} number={i + 1} vpsList={vpsList} />)}
        </section>
      )}
      {adding && <OpenCodeAccountModal onClose={() => setAdding(false)} />}
    </Modal>
  );
}

/** The account's name, edited in place. Emptied = nothing written in the
 *  header, the logo and the gauges alone (`hideName`). */
function AccountName({ shown, number, label, hidden, onRename }: {
  /** What the header writes: the name, else the login's email. */
  shown: string; number: number; label: string; hidden: boolean; onRename: (name: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const start = hidden ? '' : shown;
  if (draft == null) {
    return (
      <button type="button" className={`accounts-name${hidden ? ' is-hidden' : ''}`} title={hidden ? 'Not written in the header' : 'Rename'}
        onClick={() => setDraft(start)}>
        {shown}{number > 1 && <i title={label}>{number}</i>}
      </button>
    );
  }
  return (
    <form className="accounts-rename" onSubmit={(e) => { e.preventDefault(); setDraft(null); if (draft.trim() !== start) onRename(draft); }}>
      <input className="st-input" value={draft} autoFocus maxLength={80} placeholder="Logo only" aria-label="account name"
        onChange={(e) => setDraft(e.target.value)} onBlur={() => setDraft(null)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); } }} />
      {/* The press must not take the focus: leaving the field cancels, and the
          button would be gone before its click. */}
      <button type="submit" className="st-ib" tabIndex={-1} title="Save" aria-label="Save the name" onMouseDown={(e) => e.preventDefault()}><IconTick /></button>
    </form>
  );
}

function StatusChip({ tone, children }: { tone: 'ok' | 'warn' | 'err'; children: ReactNode }) {
  return <span className={`st-chip tone-${tone} accounts-status`}>{tone === 'ok' && <IconTick />}{children}</span>;
}

function RemoveButton({ onRemove }: { onRemove: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return confirm
    ? <button type="button" className="st-btn sm danger" onClick={onRemove} onBlur={() => setConfirm(false)} autoFocus>Remove?</button>
    : <button type="button" className="st-ib danger" title="Remove" aria-label="Remove" onClick={() => setConfirm(true)}><IconTrash /></button>;
}

/** The switch moves at once; the row's own value takes over once the PATCH
 *  settled and the list was re-read (a failure falls back to it). */
function HeaderPin({ on, save }: { on: boolean; save: (next: boolean) => Promise<void> }) {
  const [next, setNext] = useState<boolean | null>(null);
  return (
    <span className="accounts-pin" title="Always in the header, even with no session running">
      <IconEye />
      <Switch size="sm" label="Always in the header" checked={next ?? on}
        onChange={(v) => { setNext(v); void save(v).finally(() => setNext(null)); }} />
    </span>
  );
}

/** Run a change, then re-read the list; what failed shows on the row. */
function useRowAction(): [string | null, (fn: () => Promise<unknown>) => Promise<void>] {
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try { await fn(); await refreshAccounts(); } catch (e) { setError(apiErrorText(e)); }
  }
  return [error, run];
}

function AccountRow({ account: a, usage, canUp, canDown, onMove, onLogin }: {
  account: ProviderAccount; usage: AccountUsage | null;
  canUp: boolean; canDown: boolean; onMove: (dir: -1 | 1) => void; onLogin: () => void;
}) {
  const [error, run] = useRowAction();
  const label = providerAccountLabel(providerName(a.provider), a);
  const days = loginDaysLeft(a);
  const ending = days != null && days <= LOGIN_EXPIRY_WARN_DAYS;
  const status = a.status === 'expired' ? { tone: 'err' as const, text: 'Signed out' }
    : a.status === 'error' ? { tone: 'warn' as const, text: 'Refresh failing' }
    : ending ? { tone: 'warn' as const, text: days! <= 0 ? 'Ends today' : `Ends in ${days} d` } : { tone: 'ok' as const, text: 'Connected' };

  return (
    <div className="accounts-row">
      <div className="accounts-who">
        <AccountName shown={a.name || a.email || label} number={a.number} label={label} hidden={a.hideName}
          onRename={(name) => void run(() => api.renameAccount(a.id, name))} />
        <div className="accounts-meta">
          {[a.plan, a.name && a.email ? a.email : a.displayName].filter(Boolean).join(' · ')}
          {a.loginExpiresAt && <span title="Providers end a sign-in after a while; sign in again before.">
            {' · '}sign-in ends {new Date(a.loginExpiresAt).toLocaleDateString()}</span>}
        </div>
        {a.status !== 'ok' && a.lastError && <div className="accounts-error">{a.lastError}</div>}
        {error && <div className="accounts-error">{error}</div>}
      </div>
      <StatusChip tone={status.tone}>{status.text}</StatusChip>
      {!PROVIDERS[a.provider].usageDashboardUrl && (
        <UsageRings usage={usage} accountLabel={label} kind={a.provider} className="accounts-usage"
          onRefresh={() => void api.refreshAccountUsage(a.id).catch(() => {})} />
      )}
      <div className="accounts-actions">
        <button type="button" className="st-ib" disabled={!canUp} title="Move up" aria-label="Move up" onClick={() => onMove(-1)}><IconArrowUp /></button>
        <button type="button" className="st-ib" disabled={!canDown} title="Move down" aria-label="Move down" onClick={() => onMove(1)}><IconArrowDown /></button>
        <button type="button" className={`st-btn sm${a.status === 'ok' && !ending ? '' : ' primary'}`} onClick={onLogin}>Sign in again</button>
        <RemoveButton onRemove={() => void run(() => api.removeAccount(a.id))} />
      </div>
      <HeaderPin on={a.alwaysShow} save={(next) => run(() => api.setAccountAlwaysShow(a.id, next))} />
    </div>
  );
}

/** An OpenCode Go key: the saved endpoint behind it is edited where every
 *  endpoint is (key, default model, tests). */
function OpenCodeRow({ account: a, number, vpsList }: { account: EndpointAccount; number: number; vpsList: Vps[] }) {
  const [error, run] = useRowAction();
  const [editing, setEditing] = useState(false);
  const usage = useEndpointUsage(a.keyId);
  const endpoint = useSavedEndpoints(undefined, true).find((e) => e.id === a.id);
  const label = openCodeAccountLabel(a.name);
  const status = !usage ? null
    : usage.ok ? { tone: 'ok' as const, text: 'Connected' }
    : usage.statusCode === 401 ? { tone: 'err' as const, text: 'Key refused' }
    : usage.statusCode === 403 ? { tone: 'err' as const, text: 'No subscription' }
    : { tone: 'warn' as const, text: 'Unreachable' };
  const saved = () => { void refreshAccounts(); void refreshSavedEndpoints(); refreshEndpointAccountUsage(a.id, true); };
  return (
    <div className="accounts-row">
      <div className="accounts-who">
        <AccountName shown={a.name} number={number} label={label} hidden={a.hideName}
          onRename={(name) => void run(() => api.updateOpenCodeAccount(a.id, { name }).then(refreshSavedEndpoints))} />
        <div className="accounts-meta">{ENDPOINT_ENGINES.map(providerName).join(' and ')} sessions</div>
        {error && <div className="accounts-error">{error}</div>}
      </div>
      {status && <StatusChip tone={status.tone}>{status.text}</StatusChip>}
      <UsageRings usage={usage} accountLabel={label} kind="opencode" className="accounts-usage"
        onRefresh={() => refreshEndpointAccountUsage(a.id, true)} />
      <div className="accounts-actions">
        <button type="button" className={`st-btn sm${status?.tone === 'err' ? ' primary' : ''}`} disabled={!endpoint} onClick={() => setEditing(true)}><IconPencil />Edit</button>
        <RemoveButton onRemove={() => void run(() => api.removeOpenCodeAccount(a.id).then(refreshSavedEndpoints))} />
      </div>
      <HeaderPin on={a.alwaysShow} save={(next) => run(() => api.updateOpenCodeAccount(a.id, { alwaysShow: next }))} />
      {editing && endpoint && <CustomEndpointModal engine={ENDPOINT_ENGINES.find((e) => endpointModelCheck(endpoint, e, endpoint.model)?.ok) ?? 'codex'}
        vpsList={vpsList} initial={endpoint} editingId={a.id} onClose={() => setEditing(false)} onApplied={saved} />}
    </div>
  );
}

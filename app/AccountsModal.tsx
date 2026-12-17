'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { PROVIDERS, SESSION_PROVIDERS, type SessionProvider } from '@/lib/sessionCapabilities';
import { providerName } from '@/lib/providerText';
import { apiErrorText, loginDaysLeft, providerAccountLabel, LOGIN_EXPIRY_WARN_DAYS, type ProviderAccount } from '@/lib/providerAccounts';
import AgentLogo from './AgentLogo';
import Switch from './Switch';
import Modal from './Modal';
import { IconArrowDown, IconArrowUp, IconEye, IconPeople, IconPlus, IconTick, IconTrash } from './icons';
import { UsageRings } from './UsageMeter';
import { refreshAccounts, useAccounts } from './accountsStore';

/**
 * Accounts (§14.115): every Claude, Codex and Cursor login, owned by the hub
 * and usable on every VPS. Sign in once here; the hub keeps each login fresh
 * and hands the VPSes short-lived credentials.
 */
export default function AccountsModal({ enabled, onLogin, onClose }: {
  /** Backends switched on in Settings (others are hidden). */
  enabled: (provider: SessionProvider) => boolean;
  /** Open the sign-in for a provider (`account` = sign that one in again). */
  onLogin: (provider: SessionProvider, account?: ProviderAccount) => void;
  onClose: () => void;
}) {
  const { data, loaded } = useAccounts();
  const providers = SESSION_PROVIDERS.filter(enabled);
  const { waiting, unmatched } = data.migration;

  const count = data.accounts.length;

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
    </Modal>
  );
}

function AccountRow({ account: a, usage, canUp, canDown, onMove, onLogin }: {
  account: ProviderAccount; usage: import('@/lib/server/hub/types').AccountUsage | null;
  canUp: boolean; canDown: boolean; onMove: (dir: -1 | 1) => void; onLogin: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(a.name);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The switch moves at once; the row's own value takes over once the PATCH
  // settled and the list was re-read (a failure falls back to it).
  const [alwaysShow, setAlwaysShow] = useState<boolean | null>(null);
  const label = providerAccountLabel(providerName(a.provider), a);
  const days = loginDaysLeft(a);
  const ending = days != null && days <= LOGIN_EXPIRY_WARN_DAYS;
  const status = a.status === 'expired' ? { cls: 'err', text: 'Signed out' }
    : a.status === 'error' ? { cls: 'warn', text: 'Refresh failing' }
    : ending ? { cls: 'warn', text: days! <= 0 ? 'Ends today' : `Ends in ${days} d` } : { cls: 'ok', text: 'Connected' };

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try { await fn(); await refreshAccounts(); } catch (e) { setError(apiErrorText(e)); }
  }

  return (
    <div className="accounts-row">
      <div className="accounts-who">
        {editing ? (
          <form onSubmit={(e) => { e.preventDefault(); setEditing(false); void run(() => api.renameAccount(a.id, name)); }}>
            <input className="st-input" value={name} autoFocus maxLength={80} placeholder="name (optional)" aria-label="account name"
              onChange={(e) => setName(e.target.value)} onBlur={() => setEditing(false)}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setEditing(false); } }} />
          </form>
        ) : (
          <button type="button" className="accounts-name" title="Rename" onClick={() => setEditing(true)}>
            {a.name || a.email || label}{a.number > 1 && <i title={label}>{a.number}</i>}
          </button>
        )}
        <div className="accounts-meta">
          {[a.plan, a.name && a.email ? a.email : a.displayName].filter(Boolean).join(' · ')}
          {a.loginExpiresAt && <span title="Providers end a sign-in after a while; sign in again before.">
            {' · '}sign-in ends {new Date(a.loginExpiresAt).toLocaleDateString()}</span>}
        </div>
        {a.status !== 'ok' && a.lastError && <div className="accounts-error">{a.lastError}</div>}
        {error && <div className="accounts-error">{error}</div>}
      </div>
      <span className={`st-chip tone-${status.cls} accounts-status`}>{status.cls === 'ok' && <IconTick />}{status.text}</span>
      {!PROVIDERS[a.provider].usageDashboardUrl && (
        <UsageRings usage={usage} accountLabel={label} kind={a.provider} className="accounts-usage"
          onRefresh={() => void api.refreshAccountUsage(a.id).catch(() => {})} />
      )}
      <div className="accounts-actions">
        <button type="button" className="st-ib" disabled={!canUp} title="Move up" aria-label="Move up" onClick={() => onMove(-1)}><IconArrowUp /></button>
        <button type="button" className="st-ib" disabled={!canDown} title="Move down" aria-label="Move down" onClick={() => onMove(1)}><IconArrowDown /></button>
        <button type="button" className={`st-btn sm${a.status === 'ok' && !ending ? '' : ' primary'}`} onClick={onLogin}>Sign in again</button>
        {confirmRemove
          ? <button type="button" className="st-btn sm danger" onClick={() => void run(() => api.removeAccount(a.id))}
              onBlur={() => setConfirmRemove(false)} autoFocus>Remove?</button>
          : <button type="button" className="st-ib danger" title="Remove" aria-label="Remove" onClick={() => setConfirmRemove(true)}><IconTrash /></button>}
      </div>
      <span className="accounts-pin" title="Always in the header, even with no session running">
        <IconEye />
        <Switch size="sm" label="Always in the header" checked={alwaysShow ?? a.alwaysShow}
          onChange={(next) => {
            setAlwaysShow(next);
            void run(() => api.setAccountAlwaysShow(a.id, next)).finally(() => setAlwaysShow(null));
          }} />
      </span>
    </div>
  );
}

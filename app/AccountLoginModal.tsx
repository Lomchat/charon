'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { SessionProvider } from '@/lib/sessionCapabilities';
import { providerName } from '@/lib/providerText';
import { apiErrorText, providerAccountLabel, type AccountLoginAttempt } from '@/lib/providerAccounts';
import AgentLogo from './AgentLogo';
import Modal, { ModalError } from './Modal';
import { refreshAccounts } from './accountsStore';

/**
 * Sign an account in at the HUB (§14.115) — once, for every VPS. One modal,
 * three shapes (`attempt.kind`): Claude gives a link then wants the code it
 * shows back; Codex shows a device code to type on its page; Cursor's link
 * completes by itself. Re-signing an account passes its id.
 */
export default function AccountLoginModal({ provider, accountId, onClose }: {
  provider: SessionProvider;
  accountId?: string | null;
  onClose: (loggedIn: boolean) => void;
}) {
  const [attempt, setAttempt] = useState<AccountLoginAttempt | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const live = useRef<string | null>(null);
  const done = useRef(false);

  const begin = useCallback(() => {
    setAttempt(null); setStartError(null); setCode('');
    api.startAccountLogin(provider, accountId ?? null)
      .then((r) => { live.current = r.attempt.id; setAttempt(r.attempt); })
      .catch((e) => setStartError(apiErrorText(e)));
  }, [provider, accountId]);

  useEffect(() => {
    begin();
    return () => {
      if (live.current && !done.current) void api.cancelAccountLogin(live.current).catch(() => {});
    };
  }, [begin]);

  // Codex and Cursor finish on another page: poll until the hub has it.
  useEffect(() => {
    if (!attempt || attempt.kind === 'code' || attempt.phase === 'success' || attempt.phase === 'error') return;
    const t = setTimeout(() => {
      api.accountLoginStatus(attempt.id).then((r) => setAttempt(r.attempt))
        .catch((e) => setAttempt({ ...attempt, phase: 'error', error: apiErrorText(e) }));
    }, 2_500);
    return () => clearTimeout(t);
  }, [attempt]);

  useEffect(() => {
    if (attempt?.phase === 'success') { done.current = true; void refreshAccounts(); }
  }, [attempt?.phase]);

  async function submit() {
    if (!attempt || !code.trim() || busy) return;
    setBusy(true);
    try { setAttempt((await api.submitAccountLoginCode(attempt.id, code.trim())).attempt); }
    catch (e) { setAttempt({ ...attempt, error: apiErrorText(e) }); }
    finally { setBusy(false); }
  }

  function copy(value: string) {
    try { void navigator.clipboard?.writeText(value); setCopied(value); setTimeout(() => setCopied(null), 1500); } catch { /* ignore */ }
  }

  const name = providerName(provider);
  const close = () => onClose(attempt?.phase === 'success');
  const phase = startError ? 'error' : attempt?.phase ?? 'starting';

  const note = phase === 'verifying' ? 'Finishing the sign-in…'
    : phase === 'pending' ? (attempt?.kind === 'code' ? 'Sign in once: it works on every machine.' : 'Waiting for you to finish signing in…')
    : undefined;

  return (
    <Modal title={accountId ? `Sign in again · ${name}` : `Add a ${name} account`} lead={<AgentLogo kind={provider} size={26} title="" />}
      onClose={close} note={note}
      foot={phase === 'success' ? <button type="button" className="st-btn primary" onClick={() => onClose(true)}>Done</button>
        : phase === 'error' ? <>
          <button type="button" className="st-btn" onClick={() => onClose(false)}>Close</button>
          <button type="button" className="st-btn primary" onClick={begin}>Try again</button>
        </>
        : attempt?.kind === 'code' && phase !== 'starting' ? (
          <button type="button" className="st-btn primary" disabled={!code.trim() || busy || phase === 'verifying'} onClick={() => void submit()}>
            {phase === 'verifying' || busy ? 'Signing in…' : 'Sign in'}
          </button>
        ) : undefined}>
      {phase === 'starting' && <p className="am-empty">Preparing the sign-in…</p>}

      {attempt && (phase === 'pending' || phase === 'verifying') && <>
        {attempt.error && <ModalError>{attempt.error}</ModalError>}
        <div className="st-field">
          <span>1 · Open this page on any device and sign in</span>
          <div className="cxl-url-row">
            <a className="cxl-url" href={attempt.url} target="_blank" rel="noreferrer noopener">{attempt.url}</a>
            <button type="button" className="st-btn" onClick={() => copy(attempt.url)}>{copied === attempt.url ? 'Copied' : 'Copy'}</button>
          </div>
        </div>
        {attempt.kind === 'code' && (
          <label className="st-field">
            <span>2 · Paste the code it gives you back</span>
            <input className="st-input st-mono" value={code} spellCheck={false} autoComplete="off" autoFocus
              disabled={phase === 'verifying'} onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }} />
          </label>
        )}
        {attempt.kind === 'device' && attempt.userCode && (
          <div className="st-field">
            <span>2 · Enter this code</span>
            <button type="button" className="cxl-code" onClick={() => copy(attempt.userCode!)} title="Copy">
              {attempt.userCode}{copied === attempt.userCode ? <small>Copied</small> : null}
            </button>
          </div>
        )}
      </>}

      {phase === 'success' && attempt?.account && (
        <div className="confirm-target">
          <span className="ct-name">{providerAccountLabel(name, attempt.account)} is ready on every machine</span>
          {attempt.account.plan && <span className="ct-sub">{[attempt.account.plan, attempt.account.email].filter(Boolean).join(' · ')}</span>}
        </div>
      )}

      {phase === 'error' && <ModalError>{startError ?? attempt?.error ?? 'Sign-in failed'}</ModalError>}
    </Modal>
  );
}

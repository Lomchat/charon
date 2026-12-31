'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { apiErrorText, OPENCODE_GO } from '@/lib/providerAccounts';
import { BrandLogo } from './AgentLogo';
import Modal, { ModalError } from './Modal';
import { refreshAccounts } from './accountsStore';
import { outcome } from './outcome';
import { refreshSavedEndpoints } from './savedEndpointsStore';

/** Add an OpenCode Go account: its key, checked with OpenCode before anything
 *  is saved. It becomes a saved endpoint too, so sessions can run on it. */
export default function OpenCodeAccountModal({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    if (!token.trim() || busy) return;
    setBusy(true); setError(null);
    const r = await outcome(api.addOpenCodeAccount(name, token), 'Could not add this account.');
    if (r.ok) {
      await Promise.all([refreshAccounts(), refreshSavedEndpoints()]).catch(() => {});
      onClose();
      return;
    }
    setError(apiErrorText(new Error(r.message)));
    setBusy(false);
  }

  return (
    <Modal title={`Add an ${OPENCODE_GO} account`} lead={<BrandLogo brand="opencode" size={26} />} locked={busy} onClose={onClose}
      foot={<>
        <button type="button" className="st-btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" form="opencode-account" className="st-btn primary" disabled={busy || !token.trim()}>{busy ? 'Checking…' : 'Add account'}</button>
      </>}>
      <form id="opencode-account" className="oc-account" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <label className="st-field"><span>API key <a href="https://opencode.ai/console" target="_blank" rel="noopener noreferrer">OpenCode Console ↗</a></span>
          <input className="st-input st-mono endpoint-token" type="text" value={token} autoFocus autoComplete="off" spellCheck={false} maxLength={8192}
            data-lpignore="true" data-1p-ignore="true"
            disabled={busy} onChange={(e) => { setToken(e.target.value); setError(null); }} /></label>
        <label className="st-field"><span>Name <small>optional</small></span>
          <input className="st-input" value={name} maxLength={80} placeholder="Logo only" autoComplete="off" disabled={busy} onChange={(e) => setName(e.target.value)} /></label>
        {error && <ModalError>{error}</ModalError>}
      </form>
    </Modal>
  );
}

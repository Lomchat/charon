'use client';
// ── "Which settings files should this VPS load?" (§14.100) ───────────────────
// Two entry points, one dialog:
//   - installing an agent on a VPS (HubPanel § openInstallSession), which is
//     the moment the machine's policy is actually being decided;
//   - the VPS card in DataModal, because a choice made at install time is made
//     BEFORE ~/.claude/settings.json exists on a fresh box — it is a policy,
//     not a selection among existing files, and it has to stay changeable
//     without reinstalling an agent.
// The confirm label differs accordingly (`onConfirm` may chain the install).
import { useState } from 'react';
import Modal, { ModalError } from './Modal';
import { IconGear } from './icons';
import SettingSourcesPicker from './SettingSourcesPicker';
import { providerText } from '@/lib/providerText';
import { parseSettingSources, type ClaudeSettingSource } from '@/lib/settingSources';

export default function SettingScopeModal({
  vpsName, initial, hubDefault, confirmLabel, busyLabel, onConfirm, onClose,
}: {
  vpsName: string;
  /** The VPS's stored value: '' = inherit the hub default, 'none' = isolation. */
  initial: string | null;
  /** The hub-wide default this VPS falls back to. */
  hubDefault: readonly ClaudeSettingSource[];
  confirmLabel: string;
  busyLabel?: string;
  /** Receives the value to persist: null = inherit. Throws to stay open. */
  onConfirm: (value: ClaudeSettingSource[] | null) => void | Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState<ClaudeSettingSource[] | null>(() => {
    try { return parseSettingSources(initial); } catch { return null; }
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await onConfirm(value); } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }
    setBusy(false);
  }

  return (
    <Modal title={providerText.settingScopeHeading()} sub={vpsName} icon={<IconGear />} locked={busy} onClose={onClose}
      onKey={(e) => {
        // Enter validates, like every other dialog here (§14.80). Nothing
        // destructive is behind it, and this sits on the install path — a
        // keyboard flow that must not need the mouse. Skipped on a focused
        // button, which the browser already turns into a click.
        if (e.key !== 'Enter' || e.target instanceof HTMLButtonElement) return;
        e.preventDefault();
        void confirm();
      }}
      foot={<>
        <button type="button" className="st-btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="st-btn primary" autoFocus disabled={busy} onClick={() => void confirm()}>
          {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
        </button>
      </>}>
      <p className="am-text">{providerText.settingScopeLead()}</p>
      <SettingSourcesPicker value={value} onChange={setValue} inherited={hubDefault} />
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}

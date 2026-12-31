'use client';
// A yes/no question in THE modal frame: never the native `confirm()`
// (`askConfirm` in dialogs.tsx opens one from any handler). Escape / backdrop /
// cancel all dismiss; the main button awaits `onConfirm` and shows a busy
// label while it runs (the PARENT closes when done; a throw keeps the dialog
// open with its reason).
import { useRef, useState, type ReactNode } from 'react';
import HoldButton from './HoldButton';
import Modal, { ModalError } from './Modal';
import { IconTrash } from './icons';

type Props = {
  title: string;
  // Free-form body: target card, warning text, …
  children?: ReactNode;
  confirmLabel: string;
  // Label swapped in while `onConfirm` is running (defaults to confirmLabel).
  busyLabel?: string;
  cancelLabel?: string;
  // Icon beside the title (defaults to a trash can).
  icon?: ReactNode;
  // 'neutral' for a reversible action (a move): the accent instead of the
  // destructive red. Default 'danger'.
  tone?: 'danger' | 'neutral';
  // Opt-in: Enter validates and the main button takes the focus.
  // OFF by default — for a session delete, reflexive Enter should cancel.
  // ON where the dialog is one step of a keyboard flow the user drives at
  // speed (the file explorer's menu), so every dialog there answers Enter.
  confirmOnEnter?: boolean;
  // Optional middle answer between cancel and confirm — e.g. "skip existing"
  // beside "replace". Runs like onConfirm (busy state, a throw keeps it open).
  secondary?: { label: string; onClick: () => void | Promise<void> };
  // The main button unlocks only after 3 s under the pointer (§14.147).
  hold?: boolean;
  // Nothing to decide, only to read: no cancel button.
  notice?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
};

export default function ConfirmModal({
  title, children, confirmLabel, busyLabel, cancelLabel = 'Cancel',
  icon, tone = 'danger', confirmOnEnter = false, secondary, hold = false, notice = false, onConfirm, onClose,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  async function handleConfirm(action: () => void | Promise<void> = onConfirm) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const failed = await settle(action);
    running.current = false;
    setBusy(false);
    if (failed) setError(failed);
  }

  return (
    <Modal title={title} icon={icon ?? (notice ? undefined : <IconTrash />)} tone={tone === 'danger' ? 'danger' : undefined} role="alertdialog"
      locked={busy} onClose={onClose}
      onKey={(e) => {
        // Enter from anywhere in the dialog. Skipped when a button has the
        // focus: the browser already turns Enter into a click there, and
        // handling it twice would confirm on top of a cancel.
        if (!confirmOnEnter || e.key !== 'Enter' || e.target instanceof HTMLButtonElement) return;
        e.preventDefault();
        void handleConfirm();
      }}
      foot={<>
        {/* Autofocus the SAFE button: Enter pressed reflexively cancels —
            unless the caller asked for the opposite (confirmOnEnter). */}
        {!notice && (
          <button type="button" className="st-btn" autoFocus={!confirmOnEnter} disabled={busy} onClick={onClose}>
            {cancelLabel}
          </button>
        )}
        {secondary && (
          <button type="button" className="st-btn" disabled={busy} onClick={() => void handleConfirm(secondary.onClick)}>
            {secondary.label}
          </button>
        )}
        {hold ? (
          <HoldButton disabled={busy} icon={<IconTrash />} onClick={() => void handleConfirm()}>
            {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
          </HoldButton>
        ) : (
          <button type="button" className={`st-btn ${tone === 'neutral' ? 'primary' : 'danger'}`} autoFocus={confirmOnEnter} disabled={busy} onClick={() => void handleConfirm()}>
            {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
          </button>
        )}
      </>}>
      {children}
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}

/** Why it failed, or null. (The React Compiler takes no `try…finally`.) */
async function settle(action: () => void | Promise<void>): Promise<string | null> {
  try { await action(); return null; } catch (e: unknown) { return e instanceof Error ? e.message : String(e); }
}

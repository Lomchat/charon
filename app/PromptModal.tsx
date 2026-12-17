'use client';
// Single-input dialog — never the native `prompt()` (§14.80): the file
// explorer's create / rename, and `askText` (dialogs.tsx) from any handler.
//
// Three things the native prompt could not do, which is the whole reason this
// exists: it is unstyled and OS-modal, it cannot show WHERE the name is about
// to land (a tree action is meaningless without its folder), and it cannot put
// the server's rejection next to the text the user has to fix — with
// `prompt()` a refused name meant a lost draft and a banner somewhere else.
//
// Contract, mirroring ConfirmModal: Enter submits, Escape / backdrop / cancel
// dismiss, and `onSubmit` THROWING keeps the dialog open with the message
// under the input, the typed value intact. The parent closes on success.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import Modal, { ModalError } from './Modal';
import { IconPencil } from './icons';

type Props = {
  title: string;
  /** Line above the field: the folder it lands in, the old path, … */
  hint?: ReactNode;
  initial?: string;
  placeholder?: string;
  confirmLabel: string;
  /** Swapped in while `onSubmit` runs (defaults to confirmLabel). */
  busyLabel?: string;
  cancelLabel?: string;
  /** Icon beside the title. */
  icon?: ReactNode;
  /** 'stem' preselects the name without its extension, as VS Code's rename does. */
  select?: 'all' | 'stem';
  /** Nothing to type — show the value and let the user copy it out. */
  readOnly?: boolean;
  /** An empty value is an answer (clears a name). */
  optional?: boolean;
  /** Sync check; return a message to block the submit. */
  validate?: (value: string) => string | null;
  onSubmit: (value: string) => void | Promise<void>;
  onClose: () => void;
};

export default function PromptModal({
  title, hint, initial = '', placeholder, confirmLabel, busyLabel,
  cancelLabel = 'Cancel', icon, select = 'all', readOnly = false, optional = false,
  validate, onSubmit, onClose,
}: Props) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus + preselect on open. 'stem' stops at the last dot so renaming
  // `route.ts` → `handler.ts` is one keystroke and not a re-typed extension.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf('.');
    el.setSelectionRange(0, select === 'stem' && dot > 0 ? dot : initial.length);
  }, [initial, select]);

  async function submit() {
    if (busy) return;
    const v = readOnly ? initial : value.trim();
    const bad = readOnly ? null : (!v && !optional ? 'A name is required' : validate?.(v) ?? null);
    if (bad) { setError(bad); inputRef.current?.focus(); return; }
    setBusy(true);
    setError(null);
    let failed: string | null = null;
    try { await onSubmit(v); } catch (e: unknown) { failed = e instanceof Error ? e.message : String(e); }
    setBusy(false);
    if (failed !== null) { setError(failed); inputRef.current?.focus(); }
  }

  return (
    <Modal title={title} icon={icon ?? <IconPencil />} locked={busy} onClose={onClose}
      foot={<>
        {!readOnly && <button type="button" className="st-btn" disabled={busy} onClick={onClose}>{cancelLabel}</button>}
        <button type="button" className="st-btn primary" disabled={busy} onClick={() => void submit()}>
          {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
        </button>
      </>}>
      {hint && <p className="am-hint">{hint}</p>}
      <input
        ref={inputRef}
        className="st-input st-mono"
        type="text"
        aria-label={title}
        value={readOnly ? initial : value}
        readOnly={readOnly}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        disabled={busy}
        onChange={(e) => { setValue(e.target.value); if (error) setError(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }}
      />
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}

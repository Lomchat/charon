'use client';
import { useEffect, useId, useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconXLg } from './icons';
import { useLatest } from './useStable';

/**
 * THE modal (CLAUDE.md §11): every dialog of Charon is this frame, so they
 * share one look and one behaviour. It owns the backdrop, the title bar, the
 * cross, the foot, the size, Escape, the focus; a caller only brings content,
 * built from the kit in `modal.css` (`st-*` classes, `SettingsKit.tsx`).
 *
 * Portaled to <body>: `.tool-panel` and the sidebar are `transform`ed drawers
 * on narrow screens, and a transform is the containing block of a
 * `position: fixed` descendant (§14.80).
 */

type Layer = { onKey: (e: KeyboardEvent) => void };
// Open modals, the last one on top: one window listener, and only the top
// modal answers (Escape closes ONE layer, whatever order they mounted in).
const layers: Layer[] = [];
const dispatch = (e: KeyboardEvent) => layers[layers.length - 1]?.onKey(e);

function pushLayer(layer: Layer): () => void {
  if (!layers.length) window.addEventListener('keydown', dispatch);
  layers.push(layer);
  return () => {
    const at = layers.indexOf(layer);
    if (at >= 0) layers.splice(at, 1);
    if (!layers.length) window.removeEventListener('keydown', dispatch);
  };
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]';

/** Tab stays inside the dialog. A picker's popup lives outside it: untouched.
 *  Focus on nothing (the focused button left with its step) comes back in. */
function trapTab(e: KeyboardEvent, box: HTMLElement | null) {
  const at = document.activeElement;
  const lost = !at || at === document.body;
  if (!box || (!lost && !box.contains(at))) return;
  const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && (lost || at === first || at === box)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (lost || at === last)) { e.preventDefault(); first.focus(); }
}

/** Back where the user was, unless something else took the focus since. A text
 *  field is left alone on a touch screen: focusing it opens the keyboard. */
function restoreFocus(before: HTMLElement | null) {
  if (!before?.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
  if (before.matches('input, textarea') && window.matchMedia('(pointer: coarse)').matches) return;
  before.focus({ preventScroll: true });
}

export type ModalSize = 'sm' | 'md' | 'lg' | 'full';

export default function Modal({
  title, label, sub, icon, lead, actions, size = 'sm', fill = false, tone, role = 'dialog', className, bodyClass,
  bare = false, page, note, foot, locked = false, keepOpen = false, onKey, onClose, children,
}: {
  /** The bar's title, in sentence case. Absent (a `ModalSplit`, the search
   *  palette): no bar, and `label` names the dialog. */
  title?: ReactNode;
  /** Accessible name when `title` is absent or not plain text. */
  label?: string;
  /** One quiet line under the title. */
  sub?: ReactNode;
  /** Glyph in the tinted tile… */
  icon?: ReactNode;
  /** …or a mark that brings its own plate (an agent's logo). */
  lead?: ReactNode;
  /** Controls in the title bar, before the cross. */
  actions?: ReactNode;
  /** sm 520 · md 760 · lg 1120 · full = the window. Never a width of its own. */
  size?: ModalSize;
  /** A fixed height: content that scrolls, filters or switches inside. */
  fill?: boolean;
  /** `danger`: something will be lost. */
  tone?: 'danger' | 'success' | 'info';
  role?: 'dialog' | 'alertdialog';
  className?: string;
  bodyClass?: string;
  /** `children` ARE the content area: no padded, scrolling body around them. */
  bare?: boolean;
  /** ONE size per page: each new key opens at its natural height and keeps it
   *  while it lives — what changes inside scrolls, floats or fills a reserved
   *  line, never resizes the box (the new-session wizard's steps). */
  page?: string;
  /** The foot's left side: a status, a count, an error. */
  note?: ReactNode;
  /** The foot's buttons, the main one last. */
  foot?: ReactNode;
  /** Work in progress: nothing closes it. */
  locked?: boolean;
  /** Unsaved input: a press outside does not close it. */
  keepOpen?: boolean;
  /** Keys before the frame's own; `preventDefault()` = handled. */
  onKey?: (e: KeyboardEvent) => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const titleId = useId();
  const live = useLatest({ onKey, onClose, locked });

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    // Content that focuses its own field already did (children's effects first).
    if (!box.current?.contains(before)) box.current?.focus({ preventScroll: true });
    const drop = pushLayer({ onKey: (e) => {
      const { onKey: own, onClose: close, locked: busy } = live.current;
      own?.(e);
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') { e.preventDefault(); if (!busy) close(); }
      else if (e.key === 'Tab') trapTab(e, box.current);
    } });
    return () => { drop(); restoreFocus(before); };
  }, [live]);

  // Imperative on purpose: React never owns this style, and the layout effect
  // runs before paint, so no frame shows the previous page's size.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || page === undefined) return;
    el.style.height = '';
    el.style.height = `${el.offsetHeight}px`;
  }, [page]);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className="app-modal-bg"
      // Closed by a press that STARTED outside: selecting text past the edge
      // of the dialog ends on the backdrop too.
      onPointerDown={(e) => { pressed.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && pressed.current && !locked && !keepOpen) onClose(); }}>
      <div ref={box} tabIndex={-1} role={role} aria-modal="true" aria-busy={locked || undefined}
        aria-label={title ? undefined : label} aria-labelledby={title ? titleId : undefined}
        className={`app-modal size-${size}${fill ? ' is-fill' : ''}${tone ? ` tone-${tone}` : ''}${className ? ` ${className}` : ''}`}>
        {title ? (
          <header className="am-head">
            {lead ?? (icon && <span className="am-ico" aria-hidden="true">{icon}</span>)}
            <div className="am-tt">
              <h2 id={titleId}>{title}</h2>
              {sub && <p>{sub}</p>}
            </div>
            {actions ? <div className="am-actions">{actions}</div> : null}
            <ModalClose onClose={onClose} disabled={locked} />
          </header>
        ) : null}
        {bare ? children : <div className={`am-body${bodyClass ? ` ${bodyClass}` : ''}`}>{children}</div>}
        {(foot || note) && (
          <footer className="am-foot">
            {note && <div className="am-note">{note}</div>}
            {foot}
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** THE cross. `float`: over a content without a title bar. */
export function ModalClose({ onClose, disabled, float }: { onClose: () => void; disabled?: boolean; float?: boolean }) {
  return (
    <button type="button" className={`am-x${float ? ' is-float' : ''}`} disabled={disabled} onClick={onClose}
      aria-label="Close" title="Close · Esc"><IconXLg /></button>
  );
}

/** The two-pane content of a `bare` modal (Settings, Routines, Usage): a menu
 *  under the modal's name, then the screen it chose. */
export function ModalSplit({ icon, title, tools, nav, onClose, children, paneClass }: {
  icon: ReactNode; title: string;
  /** Under the name: a search field. */
  tools?: ReactNode;
  /** `ModalNavGroup`s. */
  nav: ReactNode;
  onClose: () => void;
  children: ReactNode;
  paneClass?: string;
}) {
  return (
    <div className="am-split">
      <nav className="am-nav" aria-label={title}>
        <div className="am-nav-title"><span aria-hidden="true">{icon}</span>{title}</div>
        {tools && <div className="am-nav-tools">{tools}</div>}
        <div className="am-nav-list">{nav}</div>
      </nav>
      <div className={`am-pane${paneClass ? ` ${paneClass}` : ''}`}>{children}</div>
      <ModalClose onClose={onClose} float />
    </div>
  );
}

export function ModalNavGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div className="am-nav-group">
      {label && <small>{label}</small>}
      {children}
    </div>
  );
}

/** A page that is one small dialog (sign in, the page error): the same frame
 *  with nothing under it and nothing to close. `onSubmit`: it is a form. */
export function ModalPage({ title, sub, icon, foot, onSubmit, children }: {
  title: string; sub?: ReactNode; icon: ReactNode; foot: ReactNode;
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void; children?: ReactNode;
}) {
  const content = (
    <>
      <header className="am-head">
        <span className="am-ico" aria-hidden="true">{icon}</span>
        <div className="am-tt"><h1>{title}</h1>{sub && <p>{sub}</p>}</div>
      </header>
      <div className="am-body">{children}</div>
      <footer className="am-foot">{foot}</footer>
    </>
  );
  return (
    <main className="am-page">
      {onSubmit
        ? <form className="app-modal size-sm" onSubmit={onSubmit}>{content}</form>
        : <div className="app-modal size-sm">{content}</div>}
    </main>
  );
}

/** Why an action was refused, inside the dialog that stays open. */
export function ModalError({ children }: { children: ReactNode }) {
  return <p className="am-err" role="alert">{children}</p>;
}

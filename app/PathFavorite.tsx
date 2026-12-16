'use client';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { VpsPath } from '@/lib/db/schema';
import { IconCheck, IconTrash } from './icons';
import { knownPathName } from './PathChooser';
import { outcome } from './outcome';

/**
 * The sidebar's favorite folders: a VPS's saved paths (`vps_paths`, the ones
 * the new-session wizard lists). A saved folder's heading reads by its NAME,
 * its path after it; any other heading carries its path and an "Add" that asks
 * for the name in place.
 */

/** The folder being named: `favorite` set = rename (or remove) that one. */
export type PathFavoriteEdit = {
  vpsId: string;
  path: string;
  favorite: VpsPath | null;
  /** The heading the field hangs from. */
  anchor: HTMLElement;
};

/** The shortest piece of a folder's name worth showing. */
const MIN_TAIL_CH = 5;

/**
 * A path that keeps its END when there is no room: whole folders leave from
 * the left (`/var/www/html/gpus` → `html/gpus` → `gpus`; no leading slash =
 * cut), and what is left takes the line up to the rule. CSS alone decides: the
 * pieces are laid out from the last one in a ONE-line wrapping row, so those
 * that do not fit fall on a line nobody sees. Hence the reversed DOM, hidden
 * from screen readers: the heading says its path itself.
 */
export function PathTail({ path, children }: { path: string; children?: ReactNode }) {
  const pieces = path.match(/^\/[^/]+\/?|[^/]+\/?|^\/$/g) ?? [path];
  const last = pieces[pieces.length - 1];
  return (
    <span className="cs-path-line">
      <span className="cs-path-rule" aria-hidden />
      {children}
      <span className="cs-path-last" aria-hidden style={{ minWidth: `${Math.min(last.length, MIN_TAIL_CH)}ch` }}>{last}</span>
      {pieces.slice(0, -1).reverse().map((piece, i) => <span key={i} aria-hidden>{piece}</span>)}
    </span>
  );
}

const EDGE = 8;

/** The name of a favorite, asked under its heading. Enter saves, Escape or a
 *  press elsewhere leaves; a refused save keeps the text and says why. */
export function PathFavoritePopover({ edit, onSave, onRemove, onClose }: {
  edit: PathFavoriteEdit;
  onSave: (edit: PathFavoriteEdit, name: string) => Promise<void>;
  onRemove: (favorite: VpsPath) => Promise<void>;
  onClose: () => void;
}) {
  const { path, favorite, anchor } = edit;
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(() => knownPathName(favorite ?? { path, label: null }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [place, setPlace] = useState<CSSProperties>({ visibility: 'hidden' });

  // Under the heading, above it when the window ends there. It FOLLOWS the
  // heading: a phone's keyboard resizes the window under an open field.
  useLayoutEffect(() => {
    const put = () => {
      if (!box.current || !anchor.isConnected) return;
      const a = anchor.getBoundingClientRect();
      const { offsetWidth: w, offsetHeight: h } = box.current;
      const below = a.bottom + 4;
      const top = below + h > innerHeight - EDGE ? a.top - 4 - h : below;
      setPlace({
        left: Math.max(EDGE, Math.min(a.left + 12, innerWidth - w - EDGE)),
        top: Math.max(EDGE, Math.min(top, innerHeight - h - EDGE)),
      });
    };
    put();
    window.addEventListener('scroll', put, true);
    window.addEventListener('resize', put);
    return () => {
      window.removeEventListener('scroll', put, true);
      window.removeEventListener('resize', put);
    };
  }, [anchor, error]);

  const placed = place.visibility !== 'hidden';
  useEffect(() => {
    if (!placed) return;
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [placed]);

  useEffect(() => {
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      // Its own heading toggles it (its button's click).
      if (!box.current?.contains(target) && !anchor.contains(target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, onClose]);

  async function run(work: Promise<void>) {
    setBusy(true);
    setError(null);
    const r = await outcome(work);
    if (r.ok) { onClose(); return; }
    setBusy(false);
    setError(r.message);
  }

  return createPortal(
    <div ref={box} className="pop-kit cs-fav-pop" role="dialog" aria-label={`favorite ${path}`} style={place}>
      <div className="cs-fav-pop-path">{path}</div>
      <form className="cs-fav-field" onSubmit={(e) => { e.preventDefault(); if (!busy) void run(onSave(edit, name.trim())); }}>
        <input ref={input} value={name} onChange={(e) => setName(e.target.value)} aria-label="name"
          maxLength={120} spellCheck={false} autoComplete="off" enterKeyHint="done" />
        <button type="submit" className="cs-fav-save" disabled={busy} title="Save" aria-label="save"><IconCheck /></button>
        {favorite && (
          <button type="button" className="cs-fav-remove" disabled={busy} title="Remove from favorites"
            aria-label="remove from favorites" onClick={() => void run(onRemove(favorite))}><IconTrash /></button>
        )}
      </form>
      {error && <div className="cs-fav-error" role="alert">{error}</div>}
    </div>,
    document.body,
  );
}

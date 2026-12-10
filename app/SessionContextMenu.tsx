'use client';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { positionContextMenu } from './contextMenuPosition';
import { ROW_COLORS, type RowColor } from '@/lib/rowColors';

export { ROW_COLORS, colorToCss } from '@/lib/rowColors';
export type { RowColor } from '@/lib/rowColors';

type Props = {
  title: string;                     // shown at the top of the menu (item name)
  subtitle?: string;                 // secondary info (e.g. cwd)
  children?: ReactNode;
  x: number;
  y: number;
  currentColor?: string | null;
  colorMixed?: boolean;              // targets disagree: no swatch is current
  canKill?: boolean;
  killLabel?: string;                // 'Close' (shell/install). Not used
                                     // for Claude sessions since the
                                     // kill→delete rework (cf. CLAUDE.md §10).
  killDisabledReason?: string;
  showDelete?: boolean;              // "Delete permanently" button
  showRename?: boolean;              // default true; false for install
  showColor?: boolean;               // default true; false for install
  onRename?: () => void;
  onEditHandle?: () => void;
  onColor?: (color: RowColor) => void;
  onSleep?: () => void;             // "Sleep" — for active sessions
                                     // sessions. The caller only passes it
                                     // if the session is in a state where
                                     // "sleep" makes sense (= not already
                                     // sleeping/error). Placed above
                                     // Delete.
  sleepLabel?: string;
  onResume?: () => void;
  resumeLabel?: string;
  onKill?: () => void;               // "Close" — shell/install only
  onHide?: () => void;              // hide / show back (§14.118)
  hideLabel?: string;
  onKeepAwake?: () => void;         // "Never on standby" on/off (§14.137)
  keepAwake?: boolean;
  onDelete?: () => void;
  deleteLabel?: string;
  onClose: () => void;
};

export default function SessionContextMenu({
  title, subtitle, children, x, y, currentColor, colorMixed = false, canKill = true, killLabel = 'Close',
  killDisabledReason, showDelete = true,
  showRename = true, showColor = true,
  onRename, onEditHandle, onColor,
  onSleep, sleepLabel = 'Sleep', onResume, resumeLabel = 'Resume',
  onKill, onHide, hideLabel = 'Hide', onKeepAwake, keepAwake = false,
  onDelete, deleteLabel = 'Delete permanently', onClose,
}: Props) {
  useEffect(() => {
    // Ignore events in the first moments after open: on touch, the long-press
    // that opened this menu emits a trailing synthesized mousedown on the card
    // (outside the menu) that would otherwise self-close it. §11.
    const openedAt = Date.now();
    const onDoc = (e: MouseEvent | TouchEvent) => {
      if (Date.now() - openedAt < 350) return;
      const tgt = e.target as HTMLElement;
      if (!tgt.closest('.session-ctx-menu')) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('touchstart', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('touchstart', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // Reposition the menu to keep it inside the viewport: if it would
  // overflow at the bottom, flip it upward (anchor its bottom edge to
  // the click Y); same idea horizontally on the right edge.
  // First render is hidden; useLayoutEffect measures + commits the
  // final position before the browser paints → no flicker.
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const place = () => {
      const rect = el.getBoundingClientRect();
      setPos(positionContextMenu(
        x, y, rect.width, rect.height, window.innerWidth, window.innerHeight,
      ));
    };
    place();
    window.addEventListener('resize', place);
    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(place);
    observer?.observe(el);
    return () => {
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [x, y]);

  return (
    <div
      ref={menuRef}
      className="session-ctx-menu"
      style={{
        left: pos ? pos.left : x,
        top: pos ? pos.top : y,
        visibility: pos ? 'visible' : 'hidden',
      }}
      role="menu"
    >
      <div className="ctx-head">
        {title}
        {subtitle && <div className="ctx-subtitle">{subtitle}</div>}
      </div>
      {children}
      {showRename && onRename && (
        <button type="button" onClick={() => { onRename(); onClose(); }}>Rename</button>
      )}
      {onEditHandle && (
        <button type="button" onClick={() => { onEditHandle(); onClose(); }}>Change @handle</button>
      )}

      {/* Color palette — horizontal row of clickable swatches.
          Hidden for installs (no useful customization). */}
      {showColor && onColor && (
        <div className="ctx-color-row" role="group" aria-label="color">
          {ROW_COLORS.map((c) => {
            const selected = !colorMixed && (currentColor ?? null) === c.token;
            const isNone = c.token === null;
            return (
              <button
                key={c.token ?? 'none'}
                type="button"
                className={`ctx-color-dot${selected ? ' on' : ''}${isNone ? ' none' : ''}`}
                title={c.label}
                style={{ background: c.css }}
                onClick={() => { onColor(c.token); onClose(); }}
              >
                {isNone && <span className="x">∅</span>}
              </button>
            );
          })}
        </div>
      )}

      {/* The standby switch sits right above Sleep, its box always drawn:
          empty = the session may go on standby, ticked = it never does. */}
      {onKeepAwake && (
        <button type="button" role="menuitemcheckbox" aria-checked={keepAwake}
          onClick={() => { onKeepAwake(); onClose(); }}>
          <span className={`ctx-check${keepAwake ? ' on' : ''}`} aria-hidden />Never on standby
        </button>
      )}
      {/* Sleep — for active Claude sessions. Placed above the destructive
          Delete button so the user going down the menu finds the reversible
          action first. */}
      {onSleep && (
        <button
          type="button"
          onClick={() => { onSleep(); onClose(); }}
        >{sleepLabel}</button>
      )}
      {onResume && (
        <button type="button" onClick={() => { onResume(); onClose(); }}>
          {resumeLabel}
        </button>
      )}
      {onHide && (
        <button type="button" onClick={() => { onHide(); onClose(); }}>
          {hideLabel}
        </button>
      )}
      {onKill && (
        <button
          type="button"
          onClick={() => { onKill(); onClose(); }}
          disabled={!canKill}
        >
          {killLabel}
          {!canKill && killDisabledReason && <span className="ctx-hint"> · {killDisabledReason}</span>}
        </button>
      )}
      {showDelete && onDelete && (
        <button
          type="button"
          className="danger"
          onClick={() => { onDelete(); onClose(); }}
        >{deleteLabel}</button>
      )}
    </div>
  );
}

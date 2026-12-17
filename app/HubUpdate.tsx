'use client';
// A newer Charon than this hub (hubRelease.ts): an arrow on the logo, on the
// phone (no logo there) on ⋮ and the first row of its menu. It says so and
// gives the command; the owner runs it when it suits them, so nothing here
// restarts anything, and the arrow stays until it is done.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { HubRelease } from '@/lib/types/api';
import { claimHeaderPopover, releaseHeaderPopover } from './HeaderSessionNav';
import { BrandLogo, IconArrowUp, IconBoxArrowUpRight, IconCheck, IconClipboard } from './icons';
import { copyText } from './terminalClipboard';

const READ_EVERY_MS = 30 * 60_000;   // the hub itself asks GitHub once an hour

export function useHubRelease(): HubRelease | null {
  const [release, setRelease] = useState<HubRelease | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      api.getHubRelease()
        .then((r) => { if (live) setRelease((prev) => (prev && r && prev.latest === r.latest && prev.version === r.version ? prev : r)); })
        .catch(() => { /* next tick */ });
    };
    read();
    const timer = setInterval(read, READ_EVERY_MS);
    return () => { live = false; clearInterval(timer); };
  }, []);
  return release;
}

/** Open/close, one header popover at a time. A CLICK outside closes, not a
 *  press: on the phone it unfolds in a drawer that scrolls. */
function useUpdatePopover() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [id] = useState(() => ({}));
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    claimHeaderPopover(id, close);
    const onClick = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('click', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
      releaseHeaderPopover(id);
    };
  }, [open, id, close]);
  return { open, toggle: () => setOpen((v) => !v), wrapRef };
}

function UpdatePopover({ release }: { release: HubRelease }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="hub-up-pop pop-kit" role="dialog" aria-label={`Charon ${release.latest}`}>
      <div className="pop-head">
        <span className="pop-title">Charon {release.latest}</span>
        <a className="pop-action" href={release.notesUrl} target="_blank" rel="noopener noreferrer">What’s new <IconBoxArrowUpRight /></a>
      </div>
      <div className="pop-sub">you have {release.version}</div>
      <div className="pop-tile hub-up-cmd">
        <code>{release.command}</code>
        <button type="button" className="pop-icon-btn" aria-label={copied ? 'copied' : 'copy the command'} title={copied ? 'copied' : 'copy'}
          onClick={() => { void copyText(release.command).then((ok) => { if (ok) setCopied(true); }); }}>
          {copied ? <IconCheck /> : <IconClipboard />}
        </button>
      </div>
      {release.thenRestart && <div className="pop-sub hub-up-then">then restart Charon</div>}
    </div>
  );
}

/** The arrow; its parent places it. */
export function HubUpdateBadge() {
  return <span className="hub-up-badge" aria-hidden="true"><IconArrowUp /></span>;
}

/** The header's logo and name, one button while a newer Charon is out. */
export function HubBrand({ release }: { release: HubRelease | null }) {
  const { open, toggle, wrapRef } = useUpdatePopover();
  return (
    <div className="hub-brand" ref={wrapRef}>
      <span className="hub-brand-logo">
        <BrandLogo className="brand-logo" />
        {release && <HubUpdateBadge />}
      </span>
      <h1>CHARON</h1>
      {release && (
        <button type="button" className={`hub-brand-btn${open ? ' is-open' : ''}`} onClick={toggle} aria-expanded={open}
          title={`Charon ${release.latest} is out`} aria-label={`Charon ${release.latest} is out`} />
      )}
      {release && open && <UpdatePopover release={release} />}
    </div>
  );
}

/** The phone's: the ⋮ menu's first row, unfolding in place. */
export function HubUpdateRow({ release }: { release: HubRelease }) {
  const { open, toggle, wrapRef } = useUpdatePopover();
  return (
    <div className="hub-up-row" ref={wrapRef}>
      <button type="button" className="head-btn toggle-btn is-on" onClick={toggle} aria-expanded={open}
        aria-label={`Charon ${release.latest} is out`} data-label={`Charon ${release.latest} is out`}>
        <IconArrowUp />
      </button>
      {open && <UpdatePopover release={release} />}
    </div>
  );
}

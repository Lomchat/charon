'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { HubRelease } from '@/lib/types/api';

/** A newer Charon, on a computer set up by the installer (hubRelease.ts). */
export default function HubUpdateNotice() {
  const [release, setRelease] = useState<HubRelease | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const updating = release?.updating ?? false;
  useEffect(() => {
    let live = true;
    const read = () => { api.getHubRelease().then((r) => { if (live) setRelease(r); }).catch(() => { /* next tick */ }); };
    if (!updating) read();
    // While it updates, follow it: the page reloads on the new build, except
    // one holding an unsent message.
    const timer = setInterval(read, updating ? 3_000 : 6 * 3600_000);
    return () => { live = false; clearInterval(timer); };
  }, [updating]);

  if (!release?.latest || dismissed) return null;
  function update() {
    setErr(null);
    setRelease((r) => (r ? { ...r, updating: true } : r));
    api.updateHub().catch((e: Error) => { setErr(e.message); setRelease((r) => (r ? { ...r, updating: false } : r)); });
  }
  return (
    <div className="cs-agent-bar update cs-notice" role="status">
      <span className="cs-notice-who">Charon {release.latest}</span>
      <button type="button" className="cs-notice-close" aria-label="dismiss" title="dismiss" onClick={() => setDismissed(true)}>✕</button>
      <span className="cs-agent-meta cs-notice-text">{err ?? (release.updating ? 'updating…' : `you have ${release.version}`)}</span>
      <button type="button" className="cs-agent-btn update cs-notice-act" onClick={update} disabled={release.updating}>{release.updating ? '…' : 'update'}</button>
    </div>
  );
}

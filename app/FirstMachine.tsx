'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { Vps } from '@/lib/db/schema';

// What an empty hub shows in its sidebar: the two ways in. This computer needs
// no address and no key, so it is one click (§14.139).
export default function FirstMachine({ onAddServer, onUseThisComputer }: {
  onAddServer: () => void;
  onUseThisComputer: (v: Vps) => void;
}) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.getLocalMachine()
      .then((m) => { if (live) setAvailable(!m.unavailable && !m.machineId); })
      .catch(() => { /* the SSH way stays */ });
    return () => { live = false; };
  }, []);

  function use() {
    setBusy(true);
    setErr(null);
    api.createVps({ name: 'This computer', transport: 'local' })
      .then(onUseThisComputer)
      .catch((e: Error) => { setErr(e.message); setBusy(false); });
  }

  return (
    <div className="cs-first">
      {available && <button type="button" className="primary" onClick={use} disabled={busy}>Use this computer</button>}
      <button type="button" onClick={onAddServer}>Add a server</button>
      {err && <div className="cs-first-err">{err}</div>}
    </div>
  );
}

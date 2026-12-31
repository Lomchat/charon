'use client';
import { useCallback, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import type { AccountUsage } from '@/lib/server/hub/types';
import type { EndpointAccount } from '@/lib/providerAccounts';
import { putEndpointUsage } from './usageStore';

// An OpenCode Go key's limits (app/usageStore.ts § putEndpointUsage), asked
// for by what shows them: the open session on that key, and its account's
// header button. The hub reads a key at most once a minute, whoever asks.

const EVERY_MS = 2 * 60_000;

function put(answer: Promise<{ keyId: string | null; usage: AccountUsage | null }>): void {
  answer.then((r) => { if (r.keyId) putEndpointUsage(r.keyId, r.usage); }).catch(() => {});
}
export const refreshEndpointAccountUsage = (id: string, force = false) => put(api.openCodeAccountUsage(id, force));

/** Now, every two minutes, and when the tab comes back. */
function keepFresh(load: () => void): () => void {
  load();
  const visible = () => { if (!document.hidden) load(); };
  const timer = setInterval(visible, EVERY_MS);
  document.addEventListener('visibilitychange', visible);
  return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
}

/** The open session's: also at the end of each turn. Returns the forced
 *  refresh. No `keyId` = an endpoint that publishes no limits: nothing asked. */
export function useEndpointUsageFeed(sessionId: string, keyId: string | null | undefined, working: boolean): () => void {
  const load = useCallback((force = false) => put(api.getSessionEndpointUsage(sessionId, force)), [sessionId]);
  useEffect(() => (keyId ? keepFresh(load) : undefined), [keyId, load]);
  const worked = useRef(false);
  useEffect(() => {
    if (keyId && worked.current && !working) load(true);
    worked.current = working;
  }, [keyId, working, load]);
  return useCallback(() => load(true), [load]);
}

/** The accounts on screen: the header's buttons, the Accounts window. */
export function useEndpointAccountsFeed(accounts: readonly EndpointAccount[]): void {
  const ids = accounts.map((a) => a.id).join('\n');
  useEffect(() => (ids ? keepFresh(() => { for (const id of ids.split('\n')) refreshEndpointAccountUsage(id); }) : undefined), [ids]);
}

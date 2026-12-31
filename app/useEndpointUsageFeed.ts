'use client';
import { useCallback, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { isOpenCodeGo } from '@/lib/opencodeModels';
import { putEndpointUsage } from './usageStore';

const EVERY_MS = 2 * 60_000;

/** Keep the limits of a session's custom endpoint fresh while it is on screen:
 *  on opening, at the end of each turn, then every two minutes (the hub reads
 *  a key at most once a minute, whoever asks). Returns the forced refresh.
 *  Nothing is asked for an endpoint that publishes no limits. */
export function useEndpointUsageFeed(sessionId: string, baseUrl: string | null | undefined, working: boolean): () => void {
  const publishes = !!baseUrl && isOpenCodeGo(baseUrl);
  const load = useCallback((force = false) => {
    api.getSessionEndpointUsage(sessionId, force).then((r) => putEndpointUsage(sessionId, r.usage)).catch(() => {});
  }, [sessionId]);
  useEffect(() => {
    if (!publishes) return;
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, EVERY_MS);
    return () => clearInterval(timer);
  }, [publishes, baseUrl, load]);
  const worked = useRef(false);
  useEffect(() => {
    if (publishes && worked.current && !working) load(true);
    worked.current = working;
  }, [publishes, working, load]);
  return useCallback(() => load(true), [load]);
}

'use client';
import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { backgroundWorkText as text } from '@/lib/providerText';
import { IconSearch } from './icons';
import { clock, isFailure, KindIcon, short, STATUS, type Item } from './bgParts';
import { fmtMoment } from './taskTime';
import { nativeName } from './BgDetail';
import type { useBgSessionAgents } from './useBgSessionAgents';
import { NATIVE } from './bgParts';

// ── BgFinished ───────────────────────────────────────────────────────────────
// What is over, out of the way until asked for: a drawer over the wall, newest
// first, by hour, searchable.

export type FinishedTab = 'all' | 'failed' | 'agents';
const PAGE = 150;

export default function BgFinished({ items, olderEnded, unseen, tab, setTab, at, selected, onSelect, onSeeAll, inventory, agentLabels, withAgents, nowMs }: {
  /** Ended items, any order. */
  items: Item[];
  /** Older than the hub's history: counted, not listed. */
  olderEnded: number;
  unseen: ReadonlySet<string>;
  tab: FinishedTab; setTab: (tab: FinishedTab) => void;
  /** Scrolled to at opening. */
  at: string | null;
  selected: string | null; onSelect: (key: string) => void; onSeeAll: () => void;
  inventory: ReturnType<typeof useBgSessionAgents>; agentLabels: ReadonlyMap<string, string>;
  /** The provider keeps its sub-agents' transcripts. */
  withAgents: boolean;
  nowMs: number;
}) {
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const needle = useDeferredValue(query).trim().toLowerCase();
  const found = items.filter((i) => (tab !== 'failed' || isFailure(i.st)) && (!needle || i.title.toLowerCase().includes(needle)))
    .sort((a, b) => b.end! - a.end!);
  // An item asked for is listed however old it is.
  const count = Math.max(shown, at ? found.findIndex((i) => i.key === at) + 20 : 0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (at) list.current?.querySelector(`[data-key="${CSS.escape(at)}"]`)?.scrollIntoView({ block: 'center' });
  }, [at]);
  const hour = (ms: number) => `${fmtMoment(ms, nowMs).replace(/^today /, '').slice(0, -2)}00`;
  return <aside className="bgw-done" aria-label={text.finished}>
    <div className="bgw-done-head">
      <label className="st-search"><IconSearch /><input className="st-input" value={query} placeholder="Search" aria-label="Search finished work"
        onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }} /></label>
      <div className="st-seg" role="radiogroup" aria-label={text.finished}>
        {(['all', 'failed', ...(withAgents ? ['agents' as const] : [])] as const).map((id) => <button type="button" key={id} role="radio" aria-checked={tab === id}
          className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{text.finishedTabs[id]}</button>)}
      </div>
    </div>
    <div className="bgw-done-list" ref={list}>
      {tab === 'agents' ? <>
        {inventory.loading && <p className="bgs-none">{text.inventoryLoading}</p>}
        {inventory.error && <p className="tm-error">{inventory.error}</p>}
        {!inventory.loading && !inventory.error && !inventory.agents.length && <p className="bgs-none">{text.noAgents}</p>}
        {inventory.agents.map((a) => ({ id: a.id, name: nativeName(a, agentLabels) })).filter((a) => !needle || a.name.toLowerCase().includes(needle)).map((a) =>
          <button type="button" key={a.id} className={`bgw-done-row${selected === NATIVE + a.id ? ' on' : ''}`} onClick={() => onSelect(NATIVE + a.id)}>
            <KindIcon kind="agent" /><b title={a.name}>{a.name}</b></button>)}
      </> : <>
        {tab === 'failed' && unseen.size > 0 && <button type="button" className="st-link bgw-done-seen" onClick={onSeeAll}>{text.seeAll}</button>}
        {!found.length && <p className="bgs-none">{needle ? text.nothingFound : text.nothing}</p>}
        {found.slice(0, count).map((i, n) => {
          const h = hour(i.end!);
          return [(n === 0 || hour(found[n - 1].end!) !== h) && <h4 key={`h${h}`}>{h}</h4>,
            <button type="button" key={i.key} data-key={i.key} className={`bgw-done-row ${i.st}${unseen.has(i.key) ? ' fresh' : ''}${selected === i.key ? ' on' : ''}`}
              title={`${i.title} · ${STATUS[i.st].label}`} onClick={() => onSelect(i.key)}>
              <i aria-hidden /><KindIcon kind={i.kind} /><b>{i.title}</b><small>{short(i.end! - i.start)}</small><time>{clock(i.end!)}</time></button>];
        })}
        {found.length > count && <button type="button" className="st-link bgw-done-seen" onClick={() => setShown(count + PAGE)}>{text.showMore}</button>}
        {found.length <= count && olderEnded > 0 && tab === 'all' && !needle && <p className="bgs-none">{text.olderNotKept(olderEnded)}</p>}
      </>}
    </div>
  </aside>;
}

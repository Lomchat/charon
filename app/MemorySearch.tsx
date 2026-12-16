'use client';
// The Memory tab's search: every word typed, in any order, case and accents
// ignored, across this project's notes or every project's (agent
// claude_memory.py § search). Results replace the note list while a query is
// there; a matched line opens the note AT that line.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type {
  ClaudeMemorySearchResponse, MemoryNoteType, MemorySearchHit, MemorySearchScope,
} from '@/lib/types/api';
import { ago } from './relativeTime';
import { outcome } from './outcome';
import { IconSearch } from './icons';

type Found = Extract<ClaudeMemorySearchResponse, { ok: true }>;

const SEARCH_DEBOUNCE_MS = 220;

/** One character lowercased without its accent, kept ONE character so the
 *  offsets of the folded text are those of the original (the agent's rule). */
function foldChar(ch: string): string {
  const base = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  if (ch === '’' || ch === '‘' || ch === '`' || ch === '´') return '\'';
  return base.length === 1 ? base : ch.toLowerCase().length === 1 ? ch.toLowerCase() : ch;
}
function fold(text: string): string {
  let out = '';
  for (const ch of text) out += foldChar(ch);
  return out;
}

/** Words of the query and "quoted phrases", folded: what the agent matches. */
export function memoryQueryTerms(query: string): string[] {
  const out: string[] = [];
  for (const m of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = fold((m[1] ?? m[2] ?? '').trim());
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 12);
}

function spansOf(text: string, terms: string[]): Array<[number, number]> {
  // Offsets are code points, like the agent's; past the BMP a UTF-16 index
  // is not one, so such a name or description is shown unmarked.
  if (!terms.length || /[\uD800-\uDFFF]/.test(text)) return [];
  const folded = Array.from(text, foldChar).join('');
  if (folded.length !== text.length) return [];
  const spans: Array<[number, number]> = [];
  for (const t of terms) {
    for (let at = folded.indexOf(t); at >= 0; at = folded.indexOf(t, at + t.length)) spans.push([at, at + t.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/** `text` with its `ranges` (code-point offsets) marked. */
function Marked({ text, ranges }: { text: string; ranges: Array<[number, number]> }) {
  if (!ranges.length) return <>{text}</>;
  const chars = Array.from(text);
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    if (s > at) parts.push(chars.slice(at, s).join(''));
    parts.push(<mark key={i}>{chars.slice(s, e).join('')}</mark>);
    at = Math.max(at, e);
  });
  if (at < chars.length) parts.push(chars.slice(at).join(''));
  return <>{parts}</>;
}

// The query outlives the panel: opening a hit swaps the session's panel for
// the editor's, and the way back must find the same results (one per
// workspace folder, this browser tab only; §14.106).
const g = globalThis as unknown as { __charonMemorySearch?: Map<string, { query: string; scope: MemorySearchScope }> };
const remembered = (g.__charonMemorySearch ??= new Map());

export function useRememberedMemorySearch(vpsId: string | null, cwd: string | null): {
  query: string; scope: MemorySearchScope;
  setQuery: (q: string) => void; setScope: (s: MemorySearchScope) => void;
} {
  const key = `${vpsId ?? ''}\0${cwd ?? ''}`;
  const [state, setState] = useState(() => remembered.get(key) ?? { query: '', scope: 'project' as MemorySearchScope });
  const write = (next: { query: string; scope: MemorySearchScope }) => {
    remembered.delete(key);
    if (next.query || next.scope !== 'project') remembered.set(key, next);
    while (remembered.size > 50) remembered.delete(remembered.keys().next().value!);
    setState(next);
  };
  return {
    query: state.query, scope: state.scope,
    setQuery: (query) => write({ ...state, query }),
    setScope: (scope) => write({ ...state, scope }),
  };
}

export function useMemorySearch(
  vpsId: string | null, cwd: string | null, sessionId: string | null,
  query: string, scope: MemorySearchScope, reloadKey: string,
): { found: Found | null; error: string | null; loading: boolean } {
  const [state, setState] = useState<{ found: Found | null; error: string | null; loading: boolean }>(
    { found: null, error: null, loading: false });
  const asked = query.trim();
  useEffect(() => {
    if (!vpsId || !cwd || !asked) { setState({ found: null, error: null, loading: false }); return; }
    const ac = new AbortController();
    setState((s) => ({ ...s, loading: true }));
    const timer = setTimeout(async () => {
      const r = await outcome(api.searchClaudeMemory(vpsId, { cwd, query: asked, scope, sessionId }, ac.signal));
      if (ac.signal.aborted) return;
      if (!r.ok) setState((s) => ({ ...s, error: r.message, loading: false }));
      else if (!r.value.ok) setState({ found: null, error: r.value.ok ? null : r.value.error, loading: false });
      else setState({ found: r.value, error: null, loading: false });
    }, SEARCH_DEBOUNCE_MS);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [vpsId, cwd, sessionId, asked, scope, reloadKey]);
  return state;
}

export function MemorySearchBar({ query, scope, onQuery, onScope }: {
  query: string;
  scope: MemorySearchScope;
  onQuery: (q: string) => void;
  onScope: (s: MemorySearchScope) => void;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <div className="mem-search">
      <label className="mem-search-field">
        <IconSearch className="mem-search-ico" />
        <input
          ref={input}
          type="search"
          value={query}
          placeholder="search the memory…"
          spellCheck={false}
          aria-label="search the memory"
          title={'Every word, in any order; case and accents ignored.\n"Quotes" keep words together.'}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); onQuery(''); }
          }}
        />
      </label>
      <div className="mem-scope-switch" role="radiogroup" aria-label="where to search">
        {(['project', 'all'] as const).map((s) => (
          <button key={s} type="button" role="radio" aria-checked={scope === s}
            className={scope === s ? 'on' : undefined}
            title={s === 'project' ? 'The notes of this project' : 'The notes of every project on this machine'}
            onClick={() => { onScope(s); input.current?.focus(); }}>
            {s === 'project' ? 'this project' : 'all projects'}
          </button>
        ))}
      </div>
    </div>
  );
}

const TYPE_LABEL: Record<MemoryNoteType, string> = {
  user: 'user', feedback: 'feedback', project: 'project', reference: 'reference',
};

export function MemorySearchResults({ query, scope, found, error, loading, onOpen }: {
  query: string;
  scope: MemorySearchScope;
  found: Found | null;
  error: string | null;
  loading: boolean;
  /** Open a hit's note, at `line` when given. */
  onOpen: (hit: MemorySearchHit, pin: boolean, line?: number) => void;
}) {
  const terms = useMemo(() => memoryQueryTerms(query), [query]);
  if (error) return <div className="mem-warn">{error}</div>;
  if (!found) return <div className="tp-empty">{loading ? 'searching…' : ''}</div>;
  const n = found.hits.length;
  return (
    <section className={`mem-section mem-results${loading ? ' stale' : ''}`} aria-busy={loading || undefined}>
      <div className="mem-results-sum">
        {n === 0 ? 'no note matches' : `${n} note${n === 1 ? '' : 's'}`}
        <span className="mem-n">
          {' '}· {found.scanned} read{scope === 'all' ? ` in ${found.folders} project${found.folders === 1 ? '' : 's'}` : ''}
          {found.truncated ? ' · stopped early' : ''}
        </span>
      </div>
      {n === 0 && scope === 'project' && (
        <div className="tp-empty-hint">Nothing here — try “all projects”.</div>
      )}
      <ul className="mem-notes">
        {found.hits.map((h) => (
          <li key={`${h.dir}/${h.file}`} className="mem-note mem-hit">
            <button type="button" className="mem-note-main"
              onClick={() => onOpen(h, false, h.snippets[0]?.line)}
              onDoubleClick={() => onOpen(h, true, h.snippets[0]?.line)}
              title={`${h.dir}/${h.file}\n\nclick: open · double-click: keep the tab`}>
              <span className="mem-note-top">
                {h.type && <span className={`mem-type t-${h.type}`}>{TYPE_LABEL[h.type]}</span>}
                <span className="mem-note-name"><Marked text={h.name ?? h.file.replace(/\.md$/i, '')} ranges={spansOf(h.name ?? h.file.replace(/\.md$/i, ''), terms)} /></span>
                <span className="mem-note-age">{ago(h.mtime * 1000)}</span>
              </span>
              {!h.current && <span className="mem-hit-project" title={h.dir}>{h.project}</span>}
              {h.description && (
                <span className="mem-note-desc"><Marked text={h.description} ranges={spansOf(h.description, terms)} /></span>
              )}
            </button>
            {h.snippets.length > 0 && (
              <ol className="mem-snippets">
                {h.snippets.map((s) => (
                  <li key={s.line}>
                    <button type="button" onClick={() => onOpen(h, false, s.line)} onDoubleClick={() => onOpen(h, true, s.line)}
                      title={`open at line ${s.line}`}>
                      <span className="mem-snip-line">{s.line}</span>
                      <span className="mem-snip-text"><Marked text={s.text} ranges={s.ranges} /></span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

'use client';
// The Memory tab: what Claude remembers of this project (its auto-memory
// folder, `claude_memory.py`) and the instruction files a session here loads.
//
// - The notes are cards (type, name, description, age, the session that wrote
//   it); a click opens the file in THIS workspace's tab group, like a chat
//   link to it (fileTabs.ts), to read or edit.
// - The folder is the explorer root shown (ExplorerRootTabs): another one
//   lists ITS memory, with the session's account; what is the session's own
//   (its writes elsewhere, which rules it loads) then stays out.
// - Forget = delete the note AND its MEMORY.md line, on the VPS, in one call.
// - What THIS session wrote there is shown as diffs, the session edits tab's
//   own cards; the ones not seen yet carry the tab's dot (memorySeen.ts).
// - The index meter says how much of MEMORY.md a session actually reads
//   (the CLI cuts it at 200 lines / 25 000 bytes).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import {
  MEMORY_NOTE_TYPES,
  type ClaudeMemoryResponse, type MemoryNote, type MemoryNoteType, type MemoryRule,
} from '@/lib/types/api';
import { EditCard } from './EditCard';
import SplitDiffModal from './SplitDiffModal';
import ConfirmModal from './ConfirmModal';
import { ago } from './relativeTime';
import { openFileInGroup } from './fileTabs';
import { subscribeFsChanged } from './fsChangeBus';
import { memoryEditSig } from './memorySeen';
import { outcome } from './outcome';
import { IconArrowClockwise, IconTrash } from './icons';
import { MemorySearchBar, MemorySearchResults, useMemorySearch, useRememberedMemorySearch } from './MemorySearch';
import type { MemorySearchHit } from '@/lib/types/api';
import type { EditSnapshot } from './sessionTypes';
import type { AgentKind } from '@/lib/types/api';
import { providerText } from '@/lib/providerText';

type Props = {
  vpsId: string | null;
  /** The folder whose memory is listed: the explorer root shown. */
  cwd: string | null;
  /** The tab group's folder, where notes open. Absent: `cwd`. */
  group?: string | null;
  /** `cwd` is another explorer root than the workspace's own. */
  away?: boolean;
  sessionId: string | null;
  /** This session's writes to a memory folder (edit snapshots). */
  memoryEdits: EditSnapshot[];
  editsMissing: ReadonlySet<string>;
  onNeedEdits?: (paths: string[]) => void;
  /** Paths whose last write was not seen when the tab opened. */
  fresh: ReadonlySet<string>;
  kind: AgentKind;
  onOpenSession?: (sessionId: string) => void;
  onRevert: () => void;
};

type Loaded = Extract<ClaudeMemoryResponse, { ok: true }>;

const TYPE_LABEL: Record<MemoryNoteType, string> = {
  user: 'user', feedback: 'feedback', project: 'project', reference: 'reference',
};
const TYPE_HINT: Record<MemoryNoteType, string> = {
  user: 'Who you are: role, expertise, preferences',
  feedback: 'How you want it to work: corrections and confirmed approaches',
  project: 'Ongoing work, goals and constraints of the project',
  reference: 'Pointers to outside resources',
};
const SCOPE_LABEL: Record<MemoryRule['scope'], string> = {
  managed: 'server', user: 'user', project: 'project', local: 'local',
};

/** One fetch in flight per tab; a refresh asked meanwhile runs once after. */
function useMemoryListing(vpsId: string | null, cwd: string | null, sessionId: string | null) {
  const [state, setState] = useState<{ data: Loaded | null; error: string | null; loading: boolean }>(
    { data: null, error: null, loading: false });
  const inflight = useRef(false);
  const again = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const load = useCallback(async () => {
    if (!vpsId || !cwd) return;
    if (inflight.current) { again.current = true; return; }
    inflight.current = true;
    setState((s) => ({ ...s, loading: true }));
    let more = true;
    while (more && live.current) {
      again.current = false;
      const r = await outcome(api.claudeMemory(vpsId, cwd, sessionId));
      if (!live.current) break;
      // A failed refresh keeps the last listing, with the reason beside it.
      if (!r.ok) setState((s) => ({ ...s, error: r.message, loading: false }));
      else if (!r.value.ok) setState((s) => ({ ...s, error: r.value.ok ? null : r.value.error, loading: false }));
      else setState({ data: r.value, error: null, loading: false });
      more = again.current;
    }
    inflight.current = false;
  }, [vpsId, cwd, sessionId]);
  useEffect(() => { void load(); }, [load]);
  return { ...state, reload: load };
}

function under(dir: string, path: string): boolean {
  return path === dir || path.startsWith(`${dir.replace(/\/+$/, '')}/`);
}

function fmtBytes(n: number): string {
  return n < 1000 ? `${n} B` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} KB`;
}

export default function MemoryTab({
  vpsId, cwd, group = null, away = false, sessionId, memoryEdits: sessionEdits, editsMissing, onNeedEdits,
  fresh, kind, onOpenSession, onRevert,
}: Props) {
  const { data, error, loading, reload } = useMemoryListing(vpsId, cwd, sessionId);
  const [filter, setFilter] = useState<MemoryNoteType | 'all'>('all');
  const [forgetting, setForgetting] = useState<MemoryNote | null>(null);
  const [split, setSplit] = useState<EditSnapshot | null>(null);
  const [reverting, setReverting] = useState<EditSnapshot | null>(null);
  const { query, scope, setQuery, setScope } = useRememberedMemorySearch(vpsId, cwd);
  // A changed listing (a write, a forget) re-runs the search it may answer.
  const listingKey = data ? `${data.notes.length}:${data.notes.reduce((m, n) => Math.max(m, n.mtime), 0)}` : '';
  const search = useMemorySearch(vpsId, cwd, sessionId, query, scope, listingKey);
  const searching = query.trim() !== '';
  // Two views: the memory itself (default), and what THIS session wrote to
  // it, as diffs — out of sight until asked for. Only with a session.
  const [pane, setPane] = useState<'memory' | 'edited'>('memory');
  const edited = !!sessionId && pane === 'edited';

  // A session's write to a note — or anyone's, as the file activity feed
  // reports it (§14.88) — re-lists the folder.
  const dirs = useMemo(() => (data ? [data.dir, data.realDir] : []), [data]);
  // On another folder, only the session's writes to THAT folder's memory.
  const memoryEdits = useMemo(
    () => (away ? sessionEdits.filter((e) => dirs.some((d) => under(d, e.filePath))) : sessionEdits),
    [away, sessionEdits, dirs],
  );
  useEffect(() => {
    if (!vpsId || !dirs.length) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribeFsChanged((v, paths) => {
      if (v !== vpsId || !paths.some((p) => dirs.some((d) => under(d, p)))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void reload(); }, 400);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [vpsId, dirs, reload]);
  // This session's own writes, as their contents change.
  const editsKey = sessionEdits.map((e) => `${e.filePath}:${memoryEditSig(e) ?? ''}`).join('|');
  const firstKey = useRef(editsKey);
  useEffect(() => {
    if (firstKey.current === editsKey) return;
    firstKey.current = editsKey;
    void reload();
  }, [editsKey, reload]);

  // A note works from its memory folder, a rule from the folder shown if it
  // is there (fileTabs.ts finds the rest's checkout). Never a folder tab:
  // this tab is where the memory is.
  const open = useCallback((abs: string, pin: boolean, line?: number, home?: string) => {
    const tabGroup = group ?? cwd;
    if (!vpsId || !tabGroup) return;
    const homes: string[] = home ? [home] : [];
    if (data) homes.push(data.realDir, data.dir);
    if (cwd) homes.push(cwd);
    const root = homes.find((d) => under(d, abs) && d !== abs) ?? null;
    void openFileInGroup({ vpsId, group: tabGroup, abs, root, pin, ...(line ? { line } : { view: 'default' as const }) });
  }, [vpsId, cwd, group, data]);
  const openNote = useCallback((note: MemoryNote, pin: boolean) => {
    if (data) open(`${data.realDir}/${note.file}`, pin);
  }, [data, open]);
  // A hit of another project's memory works from ITS folder.
  const openHit = useCallback((hit: MemorySearchHit, pin: boolean, line?: number) => {
    open(`${hit.dir}/${hit.file}`, pin, line, hit.dir);
  }, [open]);

  const counts = useMemo(() => {
    const c: Record<MemoryNoteType | 'all', number> = { all: 0, user: 0, feedback: 0, project: 0, reference: 0 };
    for (const n of data?.notes ?? []) { c.all++; if (n.type) c[n.type]++; }
    return c;
  }, [data]);
  const notes = useMemo(
    () => (data?.notes ?? []).filter((n) => filter === 'all' || n.type === filter),
    [data, filter],
  );
  /** Notes of THIS folder the session rewrote unseen, by relative path. */
  const freshFiles = useMemo(() => {
    const out = new Set<string>();
    if (!data) return out;
    for (const p of fresh) {
      for (const d of [data.dir, data.realDir]) if (p.startsWith(`${d}/`)) out.add(p.slice(d.length + 1));
    }
    return out;
  }, [data, fresh]);

  const doForget = useCallback(async () => {
    if (!vpsId || !cwd || !forgetting) return;
    const r = await api.forgetClaudeMemory(vpsId, { cwd, sessionId, file: forgetting.file });
    if (!r.ok) throw new Error(r.error);
    setForgetting(null);
    void reload();
  }, [vpsId, cwd, sessionId, forgetting, reload]);

  const doRevert = useCallback(async () => {
    if (!sessionId || !reverting) return;
    await api.revertSessionEdit(sessionId, reverting.filePath);
    setReverting(null);
    onRevert();
    void reload();
  }, [sessionId, reverting, onRevert, reload]);

  if (!vpsId || !cwd) return <div className="tp-empty">no workspace</div>;
  if (!data) {
    return (
      <div className="tp-empty">
        {error ? <>memory unavailable<br /><span className="tp-empty-hint">{error}</span></> : 'reading memory…'}
        {error && <div><button type="button" className="tp-more" onClick={() => void reload()}>retry</button></div>}
      </div>
    );
  }

  const index = data.index;
  const overLines = index.lines > index.maxLines;
  const overBytes = index.bytes > index.maxBytes;
  const projectName = data.project.split('/').filter(Boolean).pop() ?? data.project;

  return (
    <div className="mem-tab">
      <header className="mem-head">
        <div className="mem-title">
          <span className="mem-project" title={data.project}>{projectName}</span>
          <button type="button" className="mem-refresh" onClick={() => void reload()} disabled={loading}
            title="Read the memory folder again" aria-label="refresh">
            <IconArrowClockwise className={loading ? 'spin' : undefined} />
          </button>
        </div>
        <button type="button" className="mem-dir" title={`${data.dir}\n\nopen the folder's index`}
          onClick={() => index.exists && open(`${data.realDir}/MEMORY.md`, false)}>
          {data.realDir}
        </button>
        {!data.enabled && <div className="mem-warn">{providerText.memoryOff(kind)}</div>}
        {error && <div className="mem-warn">{error}</div>}
      </header>

      {sessionId && (
        <div className="mem-panes" role="tablist" aria-label="memory view">
          <button type="button" role="tab" aria-selected={!edited} className={edited ? undefined : 'on'}
            title="The notes, their index and the CLAUDE.md files" onClick={() => setPane('memory')}>
            memory <span className="mem-n">{data.notes.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={edited} className={edited ? 'on' : undefined}
            title="What this session wrote to the memory, as diffs" onClick={() => setPane('edited')}>
            edited <span className="mem-n">{memoryEdits.length}</span>
            {!edited && memoryEdits.some((e) => fresh.has(e.filePath)) && <span className="mem-pane-dot" aria-label="new writes" />}
          </button>
        </div>
      )}

      {edited ? (
        memoryEdits.length > 0 ? (
          <section className="mem-section">
            {memoryEdits.map((e) => (
              <div key={e.filePath} className={`mem-edit${fresh.has(e.filePath) ? ' fresh' : ''}`}>
                <EditCard edit={e} label={e.filePath.split('/').pop() ?? e.filePath} isPair
                  missing={editsMissing.has(e.filePath)} onNeed={onNeedEdits}
                  busy={reverting?.filePath === e.filePath} onSplit={setSplit}
                  onRevert={() => setReverting(e)} />
              </div>
            ))}
          </section>
        ) : <div className="tp-empty">this session has not written to the memory</div>
      ) : (<>
      <MemorySearchBar query={query} scope={scope} onQuery={setQuery} onScope={setScope} />
      {searching && (
        <MemorySearchResults query={query} scope={scope} found={search.found} error={search.error}
          loading={search.loading} onOpen={openHit} />
      )}

      {searching ? null : !data.exists ? (
        <div className="tp-empty">
          no memory for this project yet
          <br />
          <span className="tp-empty-hint">{providerText.memoryEmpty(kind)}</span>
        </div>
      ) : (
        <section className="mem-section">
          <div className="mem-index">
            <button type="button" className="mem-index-name" onClick={() => open(`${data.realDir}/MEMORY.md`, false)}
              title="The index: loaded into every session of this project">MEMORY.md</button>
            {index.exists ? (
              <>
                <IndexMeter label="lines" value={index.lines} max={index.maxLines} />
                <IndexMeter label="size" value={index.bytes} max={index.maxBytes} fmt={fmtBytes} />
              </>
            ) : <span className="mem-warn-inline">missing: no note is announced to sessions</span>}
          </div>
          {(overLines || overBytes) && (
            <div className="mem-warn">
              The index is past what a session reads ({overLines ? `${index.maxLines} lines` : fmtBytes(index.maxBytes)}): its last entries are never loaded.
            </div>
          )}
          {index.dangling.length > 0 && (
            <div className="mem-warn">
              MEMORY.md points at {index.dangling.length === 1 ? 'a note that is gone' : `${index.dangling.length} notes that are gone`}: {index.dangling.join(', ')}
            </div>
          )}

          <div className="mem-filters" role="tablist" aria-label="note type">
            {(['all', ...MEMORY_NOTE_TYPES] as const).map((t) => (counts[t] > 0 || t === 'all') && (
              <button key={t} type="button" role="tab" aria-selected={filter === t}
                className={`mem-chip t-${t}${filter === t ? ' on' : ''}`}
                title={t === 'all' ? 'Every note' : TYPE_HINT[t]}
                onClick={() => setFilter(t)}>
                {t === 'all' ? 'all' : TYPE_LABEL[t]} <span className="mem-n">{counts[t]}</span>
              </button>
            ))}
          </div>

          <ul className="mem-notes">
            {notes.map((n) => (
              <NoteCard key={n.file} note={n} fresh={freshFiles.has(n.file)}
                currentSessionId={sessionId}
                onOpen={openNote} onForget={setForgetting} onOpenSession={onOpenSession} />
            ))}
          </ul>
          {data.truncated && <div className="tp-empty-hint">only the first {data.notes.length} notes are listed</div>}
        </section>
      )}

      {!searching && data.rules.length > 0 && (
        <section className="mem-section">
          <h4 className="mem-h" title="Instruction files: written by you, loaded whole at every start">Rules · CLAUDE.md</h4>
          <ul className="mem-rules">
            {data.rules.map((r) => (
              <li key={r.path}>
                <button type="button" onClick={() => open(r.path, false)} onDoubleClick={() => open(r.path, true)}
                  title={r.loaded === false && !away ? 'Not loaded by this session (its setting sources leave it out)' : r.path}>
                  <span className={`mem-scope s-${r.scope}`}>{SCOPE_LABEL[r.scope]}</span>
                  <span className="mem-rule-path">{r.path}</span>
                  {r.loaded === false && !away && <span className="mem-off">not loaded</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      </>)}

      {forgetting && (
        <ConfirmModal
          title="Forget this memory?"
          confirmLabel="forget"
          busyLabel="forgetting…"
          icon={<IconTrash />}
          onConfirm={doForget}
          onClose={() => setForgetting(null)}
        >
          <div className="confirm-target">
            <span className="ct-name">{forgetting.name ?? forgetting.file}</span>
            <span className="ct-sub" title={forgetting.description ?? undefined}>{forgetting.description ?? forgetting.file}</span>
          </div>
          <p className="confirm-text">
            The note is deleted on the machine{forgetting.inIndex ? ' and its line removed from MEMORY.md' : ''}. {providerText.memoryForgetEffect(kind)}
          </p>
        </ConfirmModal>
      )}
      {reverting && (
        <ConfirmModal
          title="Undo this session’s write?"
          confirmLabel="revert"
          busyLabel="reverting…"
          onConfirm={doRevert}
          onClose={() => setReverting(null)}
        >
          <div className="confirm-target">
            <span className="ct-name">{reverting.filePath.split('/').pop()}</span>
            <span className="ct-sub" title={reverting.filePath}>{reverting.filePath}</span>
          </div>
          <p className="confirm-text">
            It goes back to what it held before this session wrote it{reverting.before == null ? ' — it did not exist, so it is deleted' : ''}.
          </p>
        </ConfirmModal>
      )}
      {split && (
        <SplitDiffModal filePath={split.filePath} before={split.before} after={split.after} onClose={() => setSplit(null)} />
      )}
    </div>
  );
}

function IndexMeter({ label, value, max, fmt = String }: {
  label: string; value: number; max: number; fmt?: (n: number) => string;
}) {
  const ratio = Math.min(1, value / max);
  const level = value > max ? 'over' : ratio > 0.8 ? 'near' : 'ok';
  return (
    <span className={`mem-meter ${level}`} title={`${fmt(value)} of the ${fmt(max)} a session reads`}>
      <span className="mem-meter-bar"><span style={{ transform: `scaleX(${ratio})` }} /></span>
      <span className="mem-meter-txt">{fmt(value)} / {fmt(max)} {label}</span>
    </span>
  );
}

function NoteCard({ note: n, fresh, currentSessionId, onOpen, onForget, onOpenSession }: {
  note: MemoryNote;
  fresh: boolean;
  currentSessionId: string | null;
  onOpen: (note: MemoryNote, pin: boolean) => void;
  onForget: (note: MemoryNote) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const by = n.origin;
  return (
    <li className={`mem-note${fresh ? ' fresh' : ''}`}>
      <button type="button" className="mem-note-main" onClick={() => onOpen(n, false)} onDoubleClick={() => onOpen(n, true)}
        title={`${n.file}\n\nclick: open · double-click: keep the tab`}>
        <span className="mem-note-top">
          {n.type && <span className={`mem-type t-${n.type}`}>{TYPE_LABEL[n.type]}</span>}
          <span className="mem-note-name">{n.name ?? n.file.replace(/\.md$/i, '')}</span>
          <span className="mem-note-age">{ago(n.mtime * 1000)}</span>
        </span>
        {(n.description || n.excerpt) && <span className="mem-note-desc">{n.description ?? n.excerpt}</span>}
      </button>
      <button type="button" className="mem-forget" onClick={() => onForget(n)} title="Forget: delete the note and its index line" aria-label="forget">
        <IconTrash />
      </button>
      {(!n.inIndex || by) && (
        <span className="mem-note-foot">
          {!n.inIndex && <span className="mem-flag" title="MEMORY.md does not link to it: sessions are not told it exists">not in index</span>}
          {by && (by.sessionId === currentSessionId
            ? <span className="mem-by">by this session</span>
            : <button type="button" className="mem-by" onClick={() => onOpenSession?.(by.sessionId)}
              title="Open the session that wrote it">by {by.name || 'a session'}</button>)}
        </span>
      )}
    </li>
  );
}

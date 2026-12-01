'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { outcome } from './outcome';
import { IconArrowCounterclockwise, IconGitBranch, IconTrash, IconWrench } from './icons';

/**
 * The history editor (§14.133): every message the model reads on resume —
 * since the last compaction — straight from the provider's own transcript.
 * Edit or delete messages, delete reasoning, and save: the session sleeps,
 * the transcript is rewritten, it resumes with the new history. Or save as
 * a new session, the source untouched.
 */

export type HistoryItem = {
  id: string;
  role: 'user' | 'assistant' | 'thinking' | 'tool' | 'summary';
  text?: string;
  ts?: number | null;
  editable: boolean;
  deletable: boolean;
  clipped?: boolean;
  encrypted?: boolean;
  name?: string;
  input?: string;
  result?: string;
  resultClipped?: boolean;
  isError?: boolean;
};

type HistoryRead = {
  ok: true; kind: string; version: unknown; items: HistoryItem[];
  compacted: boolean; truncated: boolean; status?: string;
};

export type HistorySaved =
  | { asNew: false; unmatched: number }
  | { asNew: true; session: { id: string; vpsId: string; cwd?: string | null } };

async function readHistory(sessionId: string): Promise<HistoryRead> {
  const r = await fetch(`/api/sessions/${sessionId}/history`);
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.ok) throw new Error(j?.error || 'the history could not be read');
  return j as HistoryRead;
}

async function saveHistory(sessionId: string, body: Record<string, unknown>): Promise<any> {
  const r = await fetch(`/api/sessions/${sessionId}/history`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.ok) throw new Error(j?.error || 'the history could not be saved');
  return j;
}

function fmtTime(ts?: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** The text an edit starts from (a tool's is its result). */
const baseText = (it: HistoryItem) => (it.role === 'tool' ? it.result : it.text) ?? '';

/** A message another Charon session sent (`<charon-peer-message>`) or its
 *  answer to ours (`<charon-peer-reply>`): the model reads the envelope, the
 *  user edits only what is inside it. `head`/`tail` are kept byte for byte. */
type PeerParts = { from: string; reply: boolean; head: string; tail: string };
const PEER_RE = /^(<(charon-peer-message|charon-peer-reply)\b([^>]*)>\n)([\s\S]*?)(\n<\/\2>[\s\S]*)$/;

function peerParts(text: string): PeerParts | null {
  const m = PEER_RE.exec(text);
  if (!m) return null;
  const from = /\bfrom="([^"]*)"/.exec(m[3])?.[1] ?? 'peer';
  return { from: from.startsWith('@') ? from : `@${from}`, reply: m[2] === 'charon-peer-reply', head: m[1], tail: m[5] };
}

/** Where a click landed in a text block: its caret offset, or null when the
 *  click made a selection (the reader is copying, not editing). */
function clickOffset(el: HTMLElement, length: number): number | null | 'selecting' {
  const sel = window.getSelection();
  if (!sel || !sel.anchorNode || !el.contains(sel.anchorNode)) return null;
  if (!sel.isCollapsed) return 'selecting';
  return sel.anchorNode === el ? (sel.anchorOffset === 0 ? 0 : length) : Math.min(sel.anchorOffset, length);
}

export default function HistoryEditModal({ sessionId, sessionName, provider, onClose, onSaved }: {
  sessionId: string;
  sessionName: string;
  /** Provider DISPLAY name (agentKindLabel). */
  provider: string;
  onClose: () => void;
  onSaved: (saved: HistorySaved) => void;
}) {
  const [data, setData] = useState<HistoryRead | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showTools, setShowTools] = useState(false);
  const [edits, setEdits] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [deletes, setDeletes] = useState<ReadonlySet<string>>(() => new Set());
  // ONE editor at a time: a click on a text opens it there, leaving closes it.
  const [editing, setEditing] = useState<string | null>(null);
  const caretRef = useRef<number | null>(null);
  const [saving, setSaving] = useState<null | 'save' | 'new'>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void outcome(readHistory(sessionId)).then((r) => {
      if (!live) return;
      if (r.ok) setData(r.value); else setLoadError(r.message);
    });
    return () => { live = false; };
  }, [sessionId]);

  const dirty = edits.size + deletes.size > 0;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Escape in an editor leaves the editor, not the modal.
      if (e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Escape' && !saving && !dirty) onClose();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [saving, dirty, onClose]);

  const items = useMemo(() => data?.items ?? [], [data]);
  const toolCount = useMemo(() => items.filter((it) => it.role === 'tool').length, [items]);
  const shown = useMemo(() => (showTools ? items : items.filter((it) => it.role !== 'tool')), [items, showTools]);

  const startEdit = (it: HistoryItem, el: HTMLElement | null, text: string) => {
    if (!it.editable || deletes.has(it.id) || saving) return;
    const at = el ? clickOffset(el, text.length) : null;
    if (at === 'selecting') return;
    caretRef.current = at ?? text.length;
    setEditing(it.id);
  };
  const editKey = (it: HistoryItem, text: string) => (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startEdit(it, null, text); }
  };
  const setText = (it: HistoryItem, text: string) => setEdits((prev) => {
    const next = new Map(prev);
    if (text === baseText(it)) next.delete(it.id); else next.set(it.id, text);
    return next;
  });
  const toggleDelete = (id: string) => {
    setDeletes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    setEdits((prev) => { if (!prev.has(id)) return prev; const next = new Map(prev); next.delete(id); return next; });
    setEditing((cur) => (cur === id ? null : cur));
  };

  const save = async (asNew: boolean) => {
    if (!data || !dirty || saving) return;
    setSaving(asNew ? 'new' : 'save');
    setError(null);
    const r = await outcome(saveHistory(sessionId, {
      version: data.version,
      edits: [...edits].map(([id, text]) => ({ id, text })),
      deletes: [...deletes],
      asNew,
      ...(asNew ? { name: `${sessionName || 'session'} (edited)` } : {}),
    }));
    setSaving(null);
    if (!r.ok) { setError(r.message); return; }
    onSaved(asNew ? { asNew: true, session: r.value.session } : { asNew: false, unmatched: Number(r.value.unmatched) || 0 });
  };

  const label = (it: HistoryItem) =>
    it.role === 'user' ? 'you' : it.role === 'assistant' ? provider.toLowerCase()
      : it.role === 'thinking' ? 'reasoning' : it.role === 'summary' ? 'summary' : it.name ?? 'tool';

  const body = (
    <div className="app-modal-bg" onClick={(e) => { if (e.target === e.currentTarget && !saving && !dirty) onClose(); }}>
      <div className="app-modal history-edit" role="dialog" aria-modal="true" aria-labelledby="he-title">
        <div className="he-head">
          <div className="he-title">
            <h2 id="he-title">Edit history</h2>
            <p>{sessionName}{data?.compacted ? ' · since the last compaction' : ''}</p>
          </div>
          {toolCount > 0 && (
            <label className="cs-chip" title={showTools ? 'Hide tool calls' : `Show ${toolCount} tool calls`}>
              <input type="checkbox" checked={showTools} onChange={() => setShowTools((v) => !v)} aria-label="Show tool calls" />
              <span className="cs-chip-face"><IconWrench /></span>
            </label>
          )}
          <button type="button" className="pc-close" disabled={!!saving} onClick={onClose} aria-label="Close">×</button>
        </div>
        {/* Bottom-origin like the chat: opens on the newest message, and stays
            anchored there while rows above take their real height. */}
        <div className="he-list"><div className="he-stack">
          {!data && !loadError && <p className="he-empty">Reading the transcript…</p>}
          {loadError && <p className="confirm-err">{loadError}</p>}
          {data?.truncated && <p className="he-note">Older messages are not shown.</p>}
          {data && shown.length === 0 && <p className="he-empty">No message to edit.</p>}
          {shown.map((it) => {
            const deleted = deletes.has(it.id);
            const edited = edits.has(it.id);
            const isOpen = editing === it.id && !deleted;
            const peer = it.role === 'user' ? peerParts(baseText(it)) : null;
            const full = edits.get(it.id) ?? baseText(it);
            // A peer message shows (and edits) what is inside its envelope.
            const text = peer ? full.slice(peer.head.length, full.length - peer.tail.length) : full;
            const write = (next: string) => setText(it, peer ? peer.head + next + peer.tail : next);
            const canEdit = it.editable && !deleted && !saving;
            return (
              <div key={it.id} className={`he-item role-${it.role}${peer ? ' is-peer' : ''}${deleted ? ' is-deleted' : ''}${edited ? ' is-edited' : ''}`}>
                <div className="he-item-head">
                  <span className="he-tag" title={peer ? (peer.reply ? 'Answer from another session' : 'Sent by another session') : undefined}>
                    {peer ? `${peer.from}${peer.reply ? ' ↩' : ''}` : label(it)}
                  </span>
                  {it.role === 'tool' && it.input && <code className="he-input">{it.input}</code>}
                  {edited && <span className="he-flag">edited</span>}
                  <time>{fmtTime(it.ts)}</time>
                  <span className="he-actions">
                    {it.deletable && (
                      <button type="button" className={deleted ? 'on' : 'danger'} onClick={() => toggleDelete(it.id)}
                        title={deleted ? 'Keep' : it.role === 'tool' ? 'Delete the call and its result' : 'Delete'}
                        aria-label={deleted ? 'Keep' : 'Delete'}>
                        {deleted ? <IconArrowCounterclockwise /> : <IconTrash />}
                      </button>
                    )}
                  </span>
                </div>
                {isOpen ? (
                  <textarea className="he-textarea" value={text} spellCheck={false} autoFocus
                    rows={Math.min(20, text.split('\n').length + 1)}
                    onFocus={(e) => {
                      const at = caretRef.current;
                      caretRef.current = null;
                      if (at != null) e.currentTarget.setSelectionRange(at, at);
                    }}
                    onBlur={() => setEditing((cur) => (cur === it.id ? null : cur))}
                    onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.blur(); }}
                    onChange={(e) => write(e.target.value)} />
                ) : it.encrypted ? (
                  <div className="he-text is-muted">encrypted</div>
                ) : text || canEdit ? (
                  <div className={`he-text${canEdit ? ' is-editable' : ''}${it.role === 'tool' || it.role === 'thinking' ? ' is-muted' : ''}${it.isError ? ' is-error' : ''}${text ? '' : ' is-empty'}`}
                    role={canEdit ? 'textbox' : undefined} tabIndex={canEdit ? 0 : undefined}
                    aria-label={canEdit ? `Edit ${peer ? peer.from : label(it)}` : undefined}
                    onClick={canEdit ? (e) => startEdit(it, e.currentTarget, text) : undefined}
                    onKeyDown={canEdit ? editKey(it, text) : undefined}>{text || 'empty'}</div>
                ) : it.role === 'thinking' ? (
                  <div className="he-text is-muted">hidden</div>
                ) : null}
                {isOpen && (it.clipped || it.resultClipped) && <p className="he-note">Cut here: saving replaces the whole text.</p>}
              </div>
            );
          })}
        </div></div>
        <div className="he-foot">
          {error && <p className="confirm-err">{error}</p>}
          <div className="he-foot-row">
            <span className="he-count">
              {edits.size > 0 && <span>{edits.size} edited</span>}
              {deletes.size > 0 && <span>{deletes.size} deleted</span>}
            </span>
            <div className="confirm-actions">
              <button type="button" className="confirm-btn ghost" onClick={onClose} disabled={!!saving}>Cancel</button>
              <button type="button" className="confirm-btn ghost he-new" onClick={() => void save(true)}
                disabled={!dirty || !!saving} title="Save as a new session">
                <IconGitBranch />{saving === 'new' ? 'Creating…' : 'New session'}
              </button>
              <button type="button" className="confirm-btn primary" onClick={() => void save(false)}
                disabled={!dirty || !!saving} title="Pause, rewrite the history, resume">
                {saving === 'save' ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? null : createPortal(body, document.body);
}

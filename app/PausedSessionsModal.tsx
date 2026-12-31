'use client';
// Paused-sessions cleanup — the trash beside the sidebar's "show paused".
//
// Lists every paused session of the fleet in the sidebar's own tree (folder →
// VPS → path), each with the day and time of its last message, and deletes
// whatever is ticked in ONE request (`/api/sessions/bulk-delete`).
// Order, filters and the meaning of a group checkbox live in
// `pausedCleanup.ts`; this file only draws them.
//
// Deliberate choices:
// - A group checkbox acts on the rows the FILTER shows, never on hidden ones:
//   "select this VPS" after typing a query means what is on screen. A
//   selection made before a filter change survives it, and the footer says how
//   much of it is out of sight, so nothing is deleted unseen by accident.
// - The confirmation is a second step IN the footer, not a stacked dialog.
// - The server re-checks "still paused" at deletion time: a session that woke
//   up after the list was drawn is kept and reported, not deleted.
import { useEffect, useMemo, useRef, useState } from 'react';
import Modal, { ModalError } from './Modal';
import { Segmented } from './SettingsKit';
import type { Vps, VpsFolder } from '@/lib/db/schema';
import type { BulkDeleteSessionsResponse, SessionListItem, AgentKind } from '@/lib/types/api';
import AgentLogo from './AgentLogo';
import { IconSearch, IconTrash } from './icons';
import { DeleteWarnings } from './DeleteSessionsModal';
import { deleteRisk } from './deleteRisk';
import HoldButton from './HoldButton';
import {
  buildPausedTree, formatAgo, formatStamp, groupCheckState, sessionHeadline,
  toggleGroup, toggleRow, type CheckState,
} from './pausedCleanup';

type Props = {
  sessions: SessionListItem[];
  vpsList: Vps[];
  vpsFolders: VpsFolder[];
  deletingSessionIds: ReadonlySet<string>;
  /** Resolves with the server's verdict; throws on a transport failure. */
  onDelete: (ids: string[]) => Promise<BulkDeleteSessionsResponse>;
  onClose: () => void;
  /** The sidebar's hidden switch was on: these are hidden sessions (§14.118).
   *  The caller filters `sessions`; this only names them. */
  hidden?: boolean;
  /** Every session: a deleted one takes its sub-sessions along (§14.93). */
  allSessions?: SessionListItem[];
};

const DAY = 86_400_000;
const AGE_FILTERS: { key: string; label: string; ms: number }[] = [
  { key: 'any', label: 'Any age', ms: 0 },
  { key: '1d', label: '> 1 d', ms: DAY },
  { key: '7d', label: '> 7 d', ms: 7 * DAY },
  { key: '30d', label: '> 30 d', ms: 30 * DAY },
  { key: '90d', label: '> 90 d', ms: 90 * DAY },
];

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** A checkbox that can also say "some". Purely visual: the row around it owns
 *  the click and the keyboard, so shift-click can reach the range logic. */
function TriCheck({ state }: { state: CheckState }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === 'some'; }, [state]);
  return (
    <input ref={ref} type="checkbox" className="pc-check" checked={state === 'all'}
      readOnly tabIndex={-1} aria-hidden="true" />
  );
}

/** Keyboard + pointer contract of every clickable checkbox row. */
function checkRowProps(state: CheckState, disabled: boolean, onToggle: (range: boolean) => void) {
  return {
    role: 'checkbox' as const,
    'aria-checked': state === 'some' ? ('mixed' as const) : state === 'all',
    'aria-disabled': disabled || undefined,
    tabIndex: disabled ? -1 : 0,
    // Shift-click would otherwise select the text between two rows.
    onMouseDown: (e: React.MouseEvent) => { if (e.shiftKey) e.preventDefault(); },
    onClick: (e: React.MouseEvent) => { if (!disabled) onToggle(e.shiftKey); },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (disabled || (e.key !== ' ' && e.key !== 'Enter')) return;
      e.preventDefault();
      onToggle(e.shiftKey);
    },
  };
}

export default function PausedSessionsModal({
  sessions, vpsList, vpsFolders, deletingSessionIds, onDelete, onClose, hidden = false, allSessions,
}: Props) {
  const [query, setQuery] = useState('');
  const [age, setAge] = useState('any');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // "3 h ago" must not freeze while the dialog stays open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Desktop only: on a phone the keyboard would cover the list it filters.
    if (window.matchMedia?.('(pointer: coarse)').matches) return;
    searchRef.current?.focus();
  }, []);

  const minIdleMs = AGE_FILTERS.find((f) => f.key === age)?.ms ?? 0;
  const everything = useMemo(
    () => buildPausedTree(sessions, vpsList, vpsFolders),
    [sessions, vpsList, vpsFolders],
  );
  const tree = useMemo(
    () => buildPausedTree(sessions, vpsList, vpsFolders, { query, minIdleMs, now }),
    [sessions, vpsList, vpsFolders, query, minIdleMs, now],
  );

  // A selected session that left the list (woke up, deleted elsewhere) leaves
  // the selection too: the count on the button is what gets deleted. A row
  // merely BEING deleted stays — that is this dialog's own request running.
  const pausedIds = useMemo(() => new Set(everything.ids), [everything]);
  useEffect(() => {
    setSelected((current) => {
      const next = new Set([...current].filter((id) => pausedIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [pausedIds]);

  const selectable = (ids: readonly string[]) => ids.filter((id) => !deletingSessionIds.has(id));
  const visible = useMemo(() => new Set(tree.ids), [tree]);
  const selectedIds = everything.ids.filter((id) => selected.has(id));
  const hiddenSelected = selectedIds.filter((id) => !visible.has(id)).length;
  // Paused is not harmless: a reminder still wakes it, a sub-session may work.
  const risk = deleteRisk(sessions.filter((s) => selected.has(s.id)), allSessions ?? sessions, now);
  const deleteLabel = busy ? 'Deleting…' : risk.subs.length ? `Delete ${selectedIds.length + risk.subs.length} permanently` : 'Delete permanently';
  const order = selectable(tree.ids);

  function edit(next: Set<string>) {
    setSelected(next);
    setConfirming(false);
    setNotice(null);
  }
  function toggleIds(ids: readonly string[]) {
    anchor.current = null;
    edit(toggleGroup(selectable(ids), selected));
  }
  function onRow(id: string, range: boolean) {
    edit(toggleRow(order, selected, id, anchor.current, range));
    anchor.current = id;
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || busy) return;
    // Inside a non-empty filter, Escape empties it first; then it withdraws
    // the confirmation; then the frame closes.
    if (e.target === searchRef.current && query) { e.preventDefault(); setQuery(''); }
    else if (confirming) { e.preventDefault(); setConfirming(false); }
  };

  async function runDelete() {
    if (busy || selectedIds.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await onDelete(selectedIds);
      const done = new Set([...r.deleted, ...r.missing, ...r.notPaused]);
      setSelected((current) => new Set([...current].filter((id) => !done.has(id))));
      setConfirming(false);
      if (r.failed.length === 0 && r.notPaused.length === 0) { onClose(); return; }
      const parts = [`${plural(r.deleted.length + r.missing.length, 'session')} deleted.`];
      if (r.notPaused.length) {
        parts.push(`${plural(r.notPaused.length, 'session')} kept: running again since the list was drawn.`);
      }
      if (r.failed.length) setError(`${plural(r.failed.length, 'session')} could not be deleted: ${r.failed[0].error}`);
      setNotice(parts.join(' '));
    } catch (e: unknown) {
      // Ambiguous (a timeout can land after the server finished): the list
      // refresh the parent runs either way shows what is really left.
      setError(e instanceof Error ? e.message : String(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  const allState = groupCheckState(order, selected);
  const vpsCount = everything.folders.reduce((n, f) => n + f.vps.length, 0);
  // Folder headings only earn their line when they say something: a fleet
  // whose paused sessions all sit in the default folder gets no "No folder".
  const showFolders = tree.folders.length > 1 || (tree.folders[0] && tree.folders[0].key !== 'default');

  return (
    <Modal title={hidden ? 'Paused hidden sessions' : 'Paused sessions'} icon={<IconTrash />} tone="danger" size="md" fill bare
      className="paused-cleanup" locked={busy} onKey={onKey} onClose={onClose}
      sub={everything.ids.length === 0 ? 'Nothing is paused'
        : `${plural(everything.ids.length, hidden ? 'paused hidden session' : 'paused session')} on ${plural(vpsCount, 'machine')}`}
      note={confirming ? (
        <span className="pc-warn">
          Permanently delete <b>{plural(selectedIds.length, 'session')}</b> and their whole
          history{hiddenSelected ? <> — <b>{hiddenSelected}</b> of them hidden by the filter</> : null}?
          {risk.idle.length > 0 && (
            <span role="alert">
              {' '}<b>{plural(risk.idle.length, `${risk.working.length ? 'other ' : ''}sub-session`)}</b> deleted with {selectedIds.length === 1 ? 'it' : 'them'}: {risk.idle
                .map((s) => s.name || (s.handle ? `@${s.handle}` : s.id.slice(0, 8))).join(', ')}.
            </span>
          )}
        </span>
      ) : <>
        {selectedIds.length === 0 ? 'Nothing selected' : `${selectedIds.length} selected`}
        {hiddenSelected > 0 && <span className="pc-hidden"> · {hiddenSelected} hidden by the filter</span>}
        {selectedIds.length > 0 && <> · <button type="button" className="st-link" onClick={() => { anchor.current = null; edit(new Set()); }}>Clear</button></>}
      </>}
      foot={confirming ? <>
        <button type="button" className="st-btn" autoFocus disabled={busy} onClick={() => setConfirming(false)}>Back</button>
        {risk.grave
          ? <HoldButton disabled={busy} icon={<IconTrash />} onClick={() => { void runDelete(); }}>{deleteLabel}</HoldButton>
          : <button type="button" className="st-btn danger" disabled={busy || selectedIds.length === 0} onClick={() => { void runDelete(); }}>{deleteLabel}</button>}
      </> : <>
        <button type="button" className="st-btn" onClick={onClose}>Close</button>
        <button type="button" className="st-btn danger" disabled={selectedIds.length === 0}
          onClick={() => { setError(null); setConfirming(true); }}>
          <IconTrash />Delete{selectedIds.length ? ` ${selectedIds.length}` : ''}
        </button>
      </>}>
        <div className="st-bar pc-tools">
          <div className="st-search">
            <IconSearch />
            <input
              ref={searchRef}
              className="st-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Name, message, path, machine, @handle"
              aria-label="Filter paused sessions"
            />
          </div>
          <Segmented label="Last message older than" value={age} onChange={setAge}
            options={AGE_FILTERS.map((f) => ({ id: f.key, label: f.label }))} />
        </div>

        <div className="pc-all" {...checkRowProps(allState, order.length === 0, () => toggleIds(tree.ids))}>
          <TriCheck state={allState} />
          <span className="pc-all-label">
            {query.trim() || minIdleMs ? 'Select everything shown' : 'Select all'}
          </span>
          <span className="pc-count">{tree.ids.length}</span>
        </div>

        <div className="pc-body">
          {tree.ids.length === 0 && (
            <p className="am-empty">
              {everything.ids.length === 0 ? 'No paused session' : 'No paused session matches the filter'}
            </p>
          )}
          {tree.folders.map((folder) => (
            <section key={folder.key} className="pc-folder">
              {showFolders && (() => {
                const st = groupCheckState(selectable(folder.ids), selected);
                return (
                  <div className="pc-folder-head" {...checkRowProps(st, selectable(folder.ids).length === 0, () => toggleIds(folder.ids))}>
                    <TriCheck state={st} />
                    <span className="pc-folder-name">{folder.name}</span>
                    <span className="pc-count">{folder.ids.length}</span>
                  </div>
                );
              })()}
              {folder.vps.map((v) => {
                const vst = groupCheckState(selectable(v.ids), selected);
                return (
                  <section key={v.key} className="pc-vps">
                    <div className="pc-vps-head" {...checkRowProps(vst, selectable(v.ids).length === 0, () => toggleIds(v.ids))}>
                      <TriCheck state={vst} />
                      <span className="pc-vps-name">{v.name}</span>
                      {v.host && <span className="pc-vps-host">{v.host}</span>}
                      <span className="pc-count">{v.ids.length}</span>
                    </div>
                    {v.paths.map((p) => {
                      const pst = groupCheckState(selectable(p.ids), selected);
                      return (
                        <div key={p.key} className="pc-path">
                          <div className="pc-path-head" title={p.path}
                            {...checkRowProps(pst, selectable(p.ids).length === 0, () => toggleIds(p.ids))}>
                            <TriCheck state={pst} />
                            <span className="pc-path-name">{p.path === '~' ? '~ (home)' : p.path}</span>
                            <span className="pc-count">{p.ids.length}</span>
                          </div>
                          {p.sessions.map((s) => (
                            <SessionLine key={s.id} s={s} now={now}
                              checked={selected.has(s.id)}
                              deleting={deletingSessionIds.has(s.id)}
                              onToggle={(range) => onRow(s.id, range)} />
                          ))}
                        </div>
                      );
                    })}
                  </section>
                );
              })}
            </section>
          ))}
        </div>

        {confirming && risk.grave && <div className="pc-messages pc-risk"><DeleteWarnings risk={risk} now={now} /></div>}
        {(notice || error) && (
          <div className="pc-messages">
            {notice && <p className="pc-notice">{notice}</p>}
            {error && <ModalError>{error}</ModalError>}
          </div>
        )}
    </Modal>
  );
}

function SessionLine({ s, now, checked, deleting, onToggle }: {
  s: SessionListItem;
  now: number;
  checked: boolean;
  deleting: boolean;
  onToggle: (range: boolean) => void;
}) {
  const headline = sessionHeadline(s);
  const preview = (s.firstUserMessage ?? '').replace(/\s+/g, ' ').trim();
  const showPreview = !!preview && !headline.startsWith(preview.slice(0, 30));
  const last = s.lastActivityMs ?? null;
  const created = s.createdAt ? s.createdAt * 1000 : null;
  const full = last ? new Date(last).toLocaleString() : null;
  return (
    <div
      className={`pc-row${checked ? ' checked' : ''}${deleting ? ' deleting' : ''}`}
      title={[headline, s.cwd, full ? `last message: ${full}` : 'no message yet',
        created ? `created: ${new Date(created).toLocaleString()}` : null].filter(Boolean).join('\n')}
      {...checkRowProps(checked ? 'all' : 'none', deleting, onToggle)}
    >
      <TriCheck state={checked ? 'all' : 'none'} />
      <AgentLogo kind={(s.kind as AgentKind) ?? 'claude'} size={15} endpointName={s.endpoint?.active?.name} />
      <span className="pc-main">
        <span className="pc-name">{headline}</span>
        {(showPreview || s.handle) && (
          <span className="pc-sub">
            {s.handle && <span className="pc-handle">@{s.handle}</span>}
            {showPreview && <span className="pc-preview">{preview}</span>}
          </span>
        )}
      </span>
      <span className="pc-when">
        {deleting ? (
          <span className="pc-stamp">deleting…</span>
        ) : last ? (
          <>
            <span className="pc-stamp">{formatStamp(last, now)}</span>
            <span className="pc-ago">{formatAgo(last, now)}</span>
          </>
        ) : (
          <>
            <span className="pc-stamp muted">no message</span>
            {created && <span className="pc-ago">created {formatAgo(created, now)}</span>}
          </>
        )}
      </span>
    </div>
  );
}

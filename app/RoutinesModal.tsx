'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import PickerControl from './PickerControl';
import Switch from './Switch';
import Modal, { ModalError, ModalNavGroup, ModalSplit } from './Modal';
import { useEffortLadder } from './effortOptions';
import { Ladder, SetCard, SetChip, SetHeader, SetRow } from './SettingsKit';
import { askConfirm } from './dialogs';
import { IconAlarm, IconClockHistory, IconPlus, IconTrash } from './icons';
import { PROVIDER_CATALOGS } from './modelPickers';
import { fmtCountdown, fmtMoment } from './taskTime';
import { api } from '@/lib/api';
import { MODE_LABELS, providerName } from '@/lib/providerText';
import { SESSION_PROVIDERS, hasEffortAxis, sessionModes, type SessionProvider } from '@/lib/sessionCapabilities';
import { describeSchedule, isValidSchedule, nextRunAt } from '@/lib/routineSchedule';
import type { RoutineInput, RoutineRun, RoutineView, SessionListItem } from '@/lib/types/api';
import type { Vps, VpsPath } from '@/lib/db/schema';
import PathChooser, { knownPathsFor, type KnownPath } from './PathChooser';

// ── RoutinesModal ────────────────────────────────────────────────────────────
// The routines (CLAUDE.md §14.120), in the Settings modal's shape: the left
// nav lists them (plus a new one and the run history), the pane edits the
// selected one. A run is a real session: "open" jumps to it.

type Draft = Required<Omit<RoutineInput, 'model' | 'effort' | 'permissionMode'>> & {
  model: string; effort: string; permissionMode: string;
};

/** Weekdays in display order, Monday first; values stay 0 = Sunday. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const DAY_LABEL = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function browserZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function blankDraft(vpsList: Vps[]): Draft {
  return {
    name: '', enabled: true, days: [0], time: '09:00', timezone: browserZone(),
    vpsId: vpsList[0]?.id ?? '', cwd: '', kind: 'claude',
    // The newest Opus, whatever it is the day the routine runs.
    model: 'opus', effort: '', permissionMode: '', prompt: '', keepRuns: 4,
  };
}

function draftOf(r: RoutineView): Draft {
  return {
    name: r.name, enabled: r.enabled, days: r.days, time: r.time, timezone: r.timezone,
    vpsId: r.vpsId, cwd: r.cwd, kind: r.kind, model: r.model ?? '', effort: r.effort ?? '',
    permissionMode: r.permissionMode ?? '', prompt: r.prompt, keepRuns: r.keepRuns,
  };
}

function inputOf(d: Draft): RoutineInput {
  return {
    ...d, name: d.name.trim(), cwd: d.cwd.trim(), prompt: d.prompt,
    model: d.model || null, effort: d.effort || null, permissionMode: d.permissionMode || null,
  };
}

/** The pill a run's status reads as (shared `.tm-pill` palette). */
function statusTone(status: string | null): string {
  if (!status) return 'paused';
  if (['thinking', 'starting', 'background'].includes(status)) return 'running';
  if (status === 'active' || status === 'sleeping') return 'completed';
  if (status === 'error' || status === 'failed') return 'failed';
  return 'paused';
}
function statusLabel(status: string | null): string {
  if (!status) return '—';
  if (status === 'active' || status === 'sleeping') return 'done';
  if (status === 'thinking' || status === 'background') return 'working';
  return status;
}

const LAST_TONE: Record<string, string> = { completed: 'tone-ok', running: 'tone-info', failed: 'tone-err' };

export default function RoutinesModal({ onClose, vpsList, vpsPaths, sessions, onOpenSession, initial, selectId }: {
  onClose: () => void;
  /** Open on a NEW routine prefilled with these (the composer's `/routine`). */
  initial?: Pick<RoutineInput, 'vpsId' | 'cwd' | 'kind' | 'prompt'> | null;
  /** Open on this routine (the calendar's run), else the first one. */
  selectId?: string | null;
  vpsList: Vps[];
  vpsPaths: VpsPath[];
  /** For the folder suggestions: where sessions already run. */
  sessions: SessionListItem[];
  onOpenSession: (id: string) => void;
}) {
  const [routines, setRoutines] = useState<RoutineView[] | null>(null);
  const [runs, setRuns] = useState<RoutineRun[] | null>(null);
  const [sel, setSel] = useState<string>('new');
  const [draft, setDraft] = useState<Draft>(() => ({ ...blankDraft(vpsList), ...(initial ?? {}) }));
  const [dirty, setDirty] = useState(!!initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [pathOpen, setPathOpen] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [pathError, setPathError] = useState<string | null>(null);
  const [pathChecking, setPathChecking] = useState(false);

  const loadRuns = useCallback(() => {
    api.listRoutineRuns().then((r) => setRuns(r.runs)).catch(() => setRuns([]));
  }, []);
  useEffect(() => {
    api.listRoutines().then((r) => {
      setRoutines(r.routines);
      const first = r.routines.find((x) => x.id === selectId) ?? r.routines[0];
      if (first && !initial) { setSel(first.id); setDraft(draftOf(first)); }
    }).catch((e) => { setRoutines([]); setError(e instanceof Error ? e.message : String(e)); });
    loadRuns();
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [loadRuns]);

  const current = routines?.find((r) => r.id === sel) ?? null;
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => { setDraft((d) => ({ ...d, [k]: v })); setDirty(true); };

  function pick(id: string) {
    setError(null); setNotice(null); setDirty(false); setSel(id);
    if (id === 'new') setDraft(blankDraft(vpsList));
    else if (id !== 'runs') {
      const r = routines?.find((x) => x.id === id);
      if (r) setDraft(draftOf(r));
    } else loadRuns();
  }

  async function act(label: string, run: () => Promise<void>) {
    setBusy(label); setError(null); setNotice(null);
    try { await run(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); }
  }

  const save = () => act('save', async () => {
    if (sel === 'new') {
      const r = await api.createRoutine(inputOf(draft));
      setRoutines(r.routines); setSel(r.id);
      const created = r.routines.find((x) => x.id === r.id);
      if (created) setDraft(draftOf(created));
    } else {
      const r = await api.updateRoutine(sel, inputOf(draft));
      setRoutines(r.routines);
    }
    setDirty(false); setNotice('Saved');
  });
  const remove = async () => {
    if (!await askConfirm({ title: 'Delete routine', body: `“${current?.name ?? ''}” stops running. Its past sessions stay.`, confirmLabel: 'Delete' })) return;
    await act('delete', async () => {
      const r = await api.deleteRoutine(sel);
      setRoutines(r.routines);
      pick(r.routines[0]?.id ?? 'new');
    });
  };
  const runNow = () => act('run', async () => {
    const r = await api.runRoutine(sel);
    setRoutines(r.routines); loadRuns();
    setNotice('Started — the new session is in the sidebar.');
  });

  // The folder rows: the VPS's saved paths, then where its sessions run.
  const knownFolders = useMemo((): KnownPath[] => {
    const vps = vpsList.find((v) => v.id === draft.vpsId) ?? null;
    const rows = knownPathsFor(vps, vpsPaths);
    const seen = new Set(rows.map((r) => r.path));
    for (const cwd of [...new Set(sessions.filter((s) => s.vpsId === draft.vpsId).map((s) => s.cwd).filter(Boolean))].sort()) {
      if (!seen.has(cwd)) { seen.add(cwd); rows.push({ label: cwd.split('/').filter(Boolean).pop() || '/', path: cwd }); }
    }
    return rows;
  }, [vpsList, vpsPaths, sessions, draft.vpsId]);
  function openPath() { setPathDraft(draft.cwd); setPathError(null); setPathOpen(true); }
  async function submitPath() {
    const p = pathDraft.trim();
    if (!p) { setPathError('Enter a path'); return; }
    if (!p.startsWith('/')) { setPathError('An absolute path, starting with /'); return; }
    setPathChecking(true);
    try {
      const r = await api.checkSessionPath(draft.vpsId, p);
      if (!r.ok) { setPathError(r.error); return; }
      set('cwd', r.resolved ?? p);
      setPathOpen(false);
    } catch {
      setPathError('The directory could not be verified on the machine.');
    } finally { setPathChecking(false); }
  }
  const preview = isValidSchedule(draft) && draft.enabled ? nextRunAt(draft, now) : null;
  const kind = draft.kind as SessionProvider;
  const { Model, Effort } = PROVIDER_CATALOGS[kind];
  const efforts = useEffortLadder(kind, draft.vpsId, draft.model, draft.effort);
  const valid = !!draft.name.trim() && !!draft.prompt.trim() && draft.cwd.trim().startsWith('/')
    && !!draft.vpsId && isValidSchedule(draft);

  const machineName = vpsList.find((v) => v.id === draft.vpsId)?.name ?? 'the machine';

  return (
    <Modal label="Routines" size="lg" fill bare onClose={onClose}
      note={sel === 'runs' || routines == null ? undefined
        : error ? <span className="err" role="alert">{error}</span>
        : notice ? <span className="ok">{notice}</span>
        : <span className={`st-unsaved${dirty ? '' : ' clean'}`}><i />{dirty ? 'Unsaved changes' : sel === 'new' ? 'New routine' : 'No changes'}</span>}
      foot={<>
        <button type="button" className="st-btn" onClick={onClose}>Close</button>
        {sel !== 'runs' && routines != null && (
          <button type="button" className="st-btn primary" onClick={save} disabled={!!busy || !valid || (sel !== 'new' && !dirty)}>
            {busy === 'save' ? 'Saving…' : sel === 'new' ? 'Create' : 'Save'}
          </button>
        )}
      </>}>
      <ModalSplit icon={<IconAlarm />} title="Routines" onClose={onClose} nav={<>
        <ModalNavGroup>
          {routines?.map((r) => (
            <button key={r.id} type="button" className={sel === r.id ? 'on' : ''} onClick={() => pick(r.id)}>
              <IconAlarm />
              <span>{r.name}<small>{r.enabled ? describeSchedule(r) : 'Paused'}</small></span>
              <i className={`nav-state${r.enabled ? '' : ' off'}`} aria-hidden="true" />
            </button>
          ))}
          <button type="button" className={sel === 'new' ? 'on' : ''} onClick={() => pick('new')}>
            <IconPlus /><span>New routine</span>
          </button>
        </ModalNavGroup>
        <ModalNavGroup label="History">
          <button type="button" className={sel === 'runs' ? 'on' : ''} onClick={() => pick('runs')}>
            <IconClockHistory /><span>Runs</span>
            {!!runs?.length && <em className="nav-count">{runs.length}</em>}
          </button>
        </ModalNavGroup>
      </>}>
        {routines == null ? <p className="am-empty">Loading…</p> : sel === 'runs' ? <>
          <SetHeader icon={<IconClockHistory />} title="Runs" sub="Every routine, newest first" />
          {runs == null ? <p className="am-empty">Loading…</p> : runs.length === 0
            ? <p className="am-empty">No run yet</p>
            : <section className="st-card">
              {runs.map((run) => (
                <div key={run.sessionId} className={`rt-run${run.archived ? ' archived' : ''}`}>
                  <span className={`tm-pill ${statusTone(run.status)}`}><i aria-hidden />{statusLabel(run.status)}</span>
                  <span className="rt-run-text">
                    <b>{run.name || run.routineName || 'run'}</b>
                    <small>{run.routineName ?? 'deleted routine'} · {fmtMoment(run.startedAt, now)} · {providerName(run.kind)}</small>
                  </span>
                  {run.unread && <span className="rt-unread" title="Finished, not read yet" aria-label="unread" />}
                  <button type="button" className="st-btn sm" onClick={() => { onOpenSession(run.sessionId); onClose(); }}>Open</button>
                </div>
              ))}
            </section>}
        </> : <>
          <SetHeader icon={<IconAlarm />} title={current ? current.name : 'New routine'}
            sub={current ? undefined : 'A prompt sent to a new session, on a schedule'}
            chips={current ? <>
              <SetChip title={current.enabled && current.nextRunAt ? fmtCountdown(current.nextRunAt, now) : undefined}
                tone={current.enabled ? undefined : 'off'}>
                {current.enabled && current.nextRunAt ? `Next · ${fmtMoment(current.nextRunAt, now)}` : 'Paused'}
              </SetChip>
              {current.lastRunAt ? (
                current.lastSessionId && current.lastStatus !== 'archived' ? (
                  <button type="button" className={`st-chip ${LAST_TONE[statusTone(current.lastStatus ?? '')] ?? ''}`} title="Open this run"
                    onClick={() => { onOpenSession(current.lastSessionId!); onClose(); }}>
                    Last · {fmtMoment(current.lastRunAt, now)} · {statusLabel(current.lastStatus ?? '')}
                  </button>
                ) : <SetChip>Last · {fmtMoment(current.lastRunAt, now)}</SetChip>
              ) : <SetChip tone="off">Never ran</SetChip>}
            </> : undefined}
            right={<>
              {current && <>
                <button type="button" className="st-btn" onClick={runNow} disabled={!!busy || dirty}
                  title={dirty ? 'Save first' : undefined}>{busy === 'run' ? 'Starting…' : 'Run now'}</button>
                <button type="button" className="st-ib danger" title="Delete" aria-label="Delete this routine" onClick={() => void remove()} disabled={!!busy}><IconTrash /></button>
              </>}
              <div className="st-avail">Active
                <Switch size="sm" checked={draft.enabled} onChange={(v) => set('enabled', v)} label="Routine active" />
              </div>
            </>} />
          {current?.lastError && <ModalError>{current.lastError}</ModalError>}

          <SetCard title="Task">
            <SetRow label="Name">
              <input className="st-input" value={draft.name} maxLength={120} placeholder="SDK review" aria-label="Name" onChange={(e) => set('name', e.target.value)} />
            </SetRow>
            <SetRow label="Prompt" hint="Runs unattended: permissions and questions are refused" tall>
              <textarea className="st-input st-mono" value={draft.prompt} rows={4} placeholder="/sdk-review" aria-label="Prompt"
                onChange={(e) => set('prompt', e.target.value)} />
            </SetRow>
          </SetCard>

          <SetCard title="Schedule" aside={<>
            {draft.timezone}
            {draft.timezone !== browserZone() && <> · <button type="button" className="st-link" onClick={() => set('timezone', browserZone())}>use {browserZone()}</button></>}
          </>}>
            <SetRow label="When" hint={!isValidSchedule(draft) ? 'Pick at least one day' : preview != null ? `Next: ${fmtMoment(preview, now)}` : undefined}>
              <div className="st-seg" role="group" aria-label="Days">
                {DAY_ORDER.map((d) => {
                  const on = draft.days.includes(d);
                  return <button key={d} type="button" className={on ? 'on' : ''} aria-pressed={on}
                    onClick={() => set('days', on ? draft.days.filter((x) => x !== d) : [...draft.days, d])}>{DAY_LABEL[d]}</button>;
                })}
              </div>
              <input type="time" className="st-input st-mono rt-time" value={draft.time} required
                onChange={(e) => set('time', e.target.value)} aria-label="Time" />
            </SetRow>
            <SetRow label="Runs kept" hint="Older ones are archived">
              <div className="st-stepper" role="group" aria-label="Runs kept">
                <button type="button" aria-label="Keep fewer" disabled={draft.keepRuns <= 1}
                  onClick={() => set('keepRuns', Math.max(1, draft.keepRuns - 1))}>−</button>
                <span aria-live="polite">{draft.keepRuns}</span>
                <button type="button" aria-label="Keep more" disabled={draft.keepRuns >= 50}
                  onClick={() => set('keepRuns', Math.min(50, draft.keepRuns + 1))}>+</button>
              </div>
            </SetRow>
          </SetCard>

          <SetCard title="Session">
            <SetRow label="Machine">
              <PickerControl value={draft.vpsId} onValueChange={(v) => { set('vpsId', v); setPathOpen(false); }}>
                {vpsList.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </PickerControl>
            </SetRow>
            {/* The folder: the same chooser as the new-session wizard
                (known paths, then the server's real subdirectories). */}
            <SetRow label="Folder" hint={pathOpen ? `On ${machineName}` : undefined} tall={pathOpen}>
              {!pathOpen ? (
                <button type="button" className="picker-trigger" onClick={openPath}>
                  <span className="st-mono">{draft.cwd || 'Choose a folder…'}</span><span className="picker-chevron" aria-hidden="true">⌄</span>
                </button>
              ) : (
                <div className="rt-folder-chooser">
                  <PathChooser
                    vpsId={draft.vpsId}
                    known={knownFolders}
                    value={pathDraft}
                    onChange={(v) => { setPathDraft(v); setPathError(null); }}
                    onChoose={(p) => { set('cwd', p); setPathOpen(false); }}
                    onSubmit={() => void submitPath()}
                    busy={pathChecking}
                    status={pathError}
                    statusError={!!pathError}
                    error={pathError}
                  />
                  <button type="button" className="st-link" onClick={() => setPathOpen(false)}>Cancel</button>
                </div>
              )}
            </SetRow>
            <SetRow label="Agent" hint={kind === 'claude' && draft.model === 'opus' ? 'Always the latest Opus' : undefined}>
              <PickerControl value={draft.kind} aria-label="Agent" onValueChange={(v) => {
                setDraft((d) => ({ ...d, kind: v as SessionProvider, model: v === 'claude' ? 'opus' : '', effort: '', permissionMode: '' }));
                setDirty(true);
              }}>
                {SESSION_PROVIDERS.map((p) => <option key={p} value={p}>{providerName(p)}</option>)}
              </PickerControl>
              <Model vpsId={draft.vpsId} value={draft.model} onChange={(v) => set('model', v)}
                inheritPlaceholder="default for new sessions" />
            </SetRow>
            {hasEffortAxis(kind) && <SetRow label="Effort">
              {efforts
                ? <Ladder label="Effort" inheritLabel="default" value={draft.effort} onChange={(v) => set('effort', v)}
                    options={efforts.map((id) => ({ id, label: id }))} />
                : <Effort vpsId={draft.vpsId} value={draft.effort} modelId={draft.model} onChange={(v) => set('effort', v)}
                    inheritPlaceholder="default for new sessions" />}
            </SetRow>}
            <SetRow label="Mode">
              <PickerControl value={draft.permissionMode} aria-label="Mode" onValueChange={(v) => set('permissionMode', v)}>
                <option value="">Default for new sessions</option>
                {sessionModes(kind).map((m) => <option key={m} value={m}>{MODE_LABELS[m] ?? m}</option>)}
              </PickerControl>
            </SetRow>
          </SetCard>
        </>}
      </ModalSplit>
    </Modal>
  );
}

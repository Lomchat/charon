'use client';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { backgroundWorkText as text } from '@/lib/providerText';
import { sessionCapabilities } from '@/lib/sessionCapabilities';
import { bgTaskOwnAgent, codexTerminalProcessId, type BgAgent } from './bgTasks';
import AgentRunTag, { type AgentRun } from './AgentRunTag';
import TaskModal from './TaskModal';
import { askConfirm } from './dialogs';
import BgDetail, { commandPreview, SlowAlert, stopOf, workflowDone, WorkflowScreen, type BgContext } from './BgDetail';
import BgFinished, { type FinishedTab } from './BgFinished';
import BgStrip, { type StripGroup, type StripItem } from './BgStrip';
import { AgentScreen, CommandScreen } from './BgScreen';
import { isUnseenFailure, markAllBgSeen, markBgSeen, useBgSeen } from './bgSeen';
import { charonFriseStatus, friseKind, friseStatus, processSeenAt, terminalCommand, terminalId, type CodexTerminal, type FriseRange } from './bgFrise';
import { CHARON, isFailure, KIND_LABEL, KindIcon, Pill, SEP, short, taskTitle, type Item, type Row, type WorkflowAgents } from './bgParts';
import { useBgWorkflowAgents } from './useBgWorkflowAgents';
import { useBgSessionAgents } from './useBgSessionAgents';
import { workflowTimeline, type WorkflowTimeline } from './bgWorkflowTimeline';
import { MOTION_EASE, MOTION_MS, motionOK } from './motion';
import { IconBoxArrowUpRight, IconEye, IconEyeSlash, IconTick, IconTileFocus, IconTiles, IconXLg } from './icons';

// ── BgWall ───────────────────────────────────────────────────────────────────
// The "Background work" modal: a screen for each item that RUNS (`BgScreen`),
// one of them in front when chosen (`BgDetail`), the day packed on a strip at
// the foot (`BgStrip`). What is over stays out of the way: bars on the strip, a
// drawer (`BgFinished`); a failure keeps its name until it is opened.

/** An item that just ended keeps its place a moment: its last lines are read. */
const LINGER_MS = 6_000;
const MAX_FAILURES = 4;

/** Restores one workflow's saved agents (journal + run folder) and hands them up. */
function WorkflowAgentsLoader({ sessionId, taskId, running, onAgents }: {
  sessionId: string; taskId: string; running: boolean; onAgents: (id: string, value: WorkflowAgents) => void;
}) {
  const saved = useBgWorkflowAgents(sessionId, taskId, running);
  useEffect(() => { onAgents(taskId, saved); }, [saved, taskId, onAgents]);
  return null;
}

const STRIP_KEY = 'charon.bgStripFinished.v1';
function readStripFinished(): boolean { try { return localStorage.getItem(STRIP_KEY) !== '0'; } catch { return true; } }

/** Tiles glide to their new place when the wall is laid out again. */
function useGlide(layout: string) {
  const box = useRef<HTMLDivElement>(null);
  const places = useRef<Map<string, { x: number; y: number }> | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const from = el.getBoundingClientRect(), next = new Map<string, { x: number; y: number }>();
    const move = motionOK() && places.current;
    for (const tile of el.querySelectorAll<HTMLElement>('[data-tile]')) {
      const r = tile.getBoundingClientRect(), at = { x: r.left - from.left + el.scrollLeft, y: r.top - from.top + el.scrollTop };
      const was = places.current?.get(tile.dataset.tile!);
      next.set(tile.dataset.tile!, at);
      if (!move) continue;
      if (!was) tile.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MOTION_MS });
      else if (Math.abs(was.x - at.x) + Math.abs(was.y - at.y) > 1) {
        tile.animate([{ transform: `translate(${was.x - at.x}px, ${was.y - at.y}px)` }, { transform: 'none' }], { duration: MOTION_MS, easing: MOTION_EASE });
      }
    }
    places.current = next;
  }, [layout]);
  return box;
}

type Props = BgContext & {
  rows: Row[];
  terminals: CodexTerminal[];
  terminalError: string | null;
  /** Finished items older than the hub's history (counted, not listed). */
  olderEnded: number;
  nowS: number;
  icon: ReactNode;
  /** After the counts, in the title bar. */
  usage: string | null;
  onClose: () => void;
};

function BgWall(props: Props) {
  const { rows, terminals, terminalError, olderEnded, sessionId, vpsId, cwd, provider, nowS, runs, charon, onClose } = props;
  const nowMs = nowS * 1000;

  // Tasks and the Codex process registry merge by process id.
  const items = useMemo(() => {
    const byPid = new Map(terminals.map((term) => [terminalId(term), term] as const));
    const out: Item[] = rows.map((row) => {
      const { t, status } = row;
      const pid = codexTerminalProcessId(t.taskId);
      const terminal = pid ? byPid.get(pid) : undefined;
      if (pid) byPid.delete(pid);
      return {
        key: t.taskId, kind: friseKind(t), title: taskTitle(t), row, terminal,
        start: t.startedAt * 1000, end: status === 'running' ? null : (t.endedAt ?? t.startedAt) * 1000, st: friseStatus(t, status),
      };
    });
    for (const [pid, term] of byPid) {
      if (pid) out.push({ key: `proc:${pid}`, kind: 'process', title: terminalCommand(term), start: processSeenAt(sessionId, pid), end: null, st: 'running', terminal: term });
    }
    for (const a of charon) out.push({ key: `${CHARON}${a.id}`, kind: 'charon', title: a.name, start: a.startMs, end: a.endMs, st: charonFriseStatus(a.status), charon: a });
    return out.sort((a, b) => a.start - b.start);
  }, [rows, terminals, charon, sessionId]);
  const ended = useMemo(() => items.filter((i) => i.end != null), [items]);

  // ── what is worth a tile ──
  const seen = useBgSeen(sessionId);
  const failures = ended.filter((i) => isFailure(i.st) && isUnseenFailure(seen, i.key, i.end!, nowMs)).sort((a, b) => b.end! - a.end!);
  const unseenKey = failures.map((i) => i.key).join(SEP);
  const unseen = useMemo(() => new Set(unseenKey ? unseenKey.split(SEP) : []), [unseenKey]);
  const live = items.filter((i) => i.end == null || i.charon?.waiting);

  const liveKeys = live.map((i) => i.key).join(SEP);
  const [linger, setLinger] = useState<readonly string[]>([]);
  const wasLive = useRef(liveKeys);
  useLayoutEffect(() => {
    const on = new Set(liveKeys.split(SEP));
    const gone = wasLive.current.split(SEP).filter((k) => k && !on.has(k));
    wasLive.current = liveKeys;
    if (!gone.length) return;
    setLinger((l) => [...l, ...gone]);
    // Not cleared by the next change: each one leaves at its own time.
    setTimeout(() => setLinger((l) => l.filter((k) => !gone.includes(k))), LINGER_MS);
  }, [liveKeys]);

  const working = items.filter((i) => live.includes(i) || linger.includes(i.key));
  // What waits for you first; the others keep their place.
  const tiles = working.length ? [...working.filter((i) => i.charon?.waiting), ...working.filter((i) => !i.charon?.waiting)] : failures.slice(0, MAX_FAILURES);

  // ── selection ──
  const [chosen, setChosen] = useState<string | null>(() =>
    // Nothing runs and nothing failed: the last result is what one comes for.
    live.length || failures.length ? null : [...ended].sort((a, b) => b.end! - a.end!)[0]?.key ?? null);
  const selected = chosen ?? (tiles.length === 1 ? tiles[0].key : null);
  const [drawer, setDrawer] = useState<{ tab: FinishedTab; at: string | null } | null>(null);
  const select = useCallback((key: string) => { setChosen(key); markBgSeen(sessionId, key); }, [sessionId]);
  // A lone failure opens by itself: it is then seen, and stays in front.
  useEffect(() => {
    if (selected && unseen.has(selected)) { setChosen(selected); markBgSeen(sessionId, selected); }
  }, [selected, unseen, sessionId]);

  // ── workflows: their agents, while they matter ──
  const [wf, setWf] = useState<Record<string, WorkflowAgents>>({});
  const onAgents = useCallback((id: string, value: WorkflowAgents) => setWf((w) => (w[id] === value ? w : { ...w, [id]: value })), []);
  const selectedWorkflow = selected?.split(SEP)[0] ?? null;
  const loaders = provider === 'claude' ? items.filter((i) => i.kind === 'workflow' && (i.key === selectedWorkflow || tiles.includes(i))) : [];
  const agentsOf = (item: Item): BgAgent[] | null => wf[item.key]?.agents ?? item.row?.t.agents ?? null;
  // To ten seconds: the views tick the running ones themselves.
  const nowTen = Math.floor(nowS / 10) * 10_000;
  const timelines = useMemo(() => new Map(items.flatMap((i): Array<[string, WorkflowTimeline | null]> => {
    const agents = i.kind === 'workflow' ? wf[i.key]?.agents ?? i.row?.t.agents : null;
    return agents && i.row ? [[i.key, workflowTimeline(agents, i.row.t, i.row.status, nowTen)]] : [];
  })), [items, wf, nowTen]);
  const timelineOf = (item: Item) => timelines.get(item.key) ?? null;

  // Saved sub-agents the tasks do not name (foreground ones): read on demand.
  const withAgents = sessionCapabilities(provider).subagents !== 'none';
  const inventory = useBgSessionAgents(sessionId, provider, drawer?.tab === 'agents');

  // ── the strip ──
  const [range, setRange] = useState<FriseRange>('auto');
  const [stripFinished, setStripFinished] = useState(readStripFinished);
  const toggleFinished = () => {
    try { localStorage.setItem(STRIP_KEY, stripFinished ? '0' : '1'); } catch { /* this visit only */ }
    setStripFinished(!stripFinished);
  };
  const finishedShown = stripFinished || !live.length;
  const groups = useMemo(() => {
    const of = (kind: StripGroup['kind'], label: string, id: string = kind): StripGroup => ({ id, kind, label, items: [] });
    const command = of('command', text.stripGroups.command), agent = of('agent', text.stripGroups.agent);
    const flow = of('workflow', text.stripGroups.workflow), sub = of('charon', text.stripGroups.charon);
    const runs: StripGroup[] = [];
    for (const i of items) {
      const fresh = unseen.has(i.key);
      if (i.end != null && !finishedShown && !fresh) continue;
      const it: StripItem = { key: i.key, title: i.title, start: i.start, end: i.end, st: i.st, keep: isFailure(i.st), fresh };
      const agents = i.kind === 'workflow' && i.row ? wf[i.key]?.agents : null;
      const tl = agents && i.end == null ? workflowTimeline(agents, i.row!.t, i.row!.status, i.start) : null;
      if (tl) {
        // A running workflow shows where its time goes: its agents, packed.
        const g = of('workflow', i.row!.t.workflowName || i.title, i.key);
        g.items = tl.agents.map((a) => ({ key: `${i.key}${SEP}${a.id}`, title: a.agent.label || a.role, start: a.start,
          end: a.status === 'running' ? null : a.end, st: a.status, keep: false, fresh: false }));
        runs.push(g);
      } else (i.kind === 'workflow' ? flow : i.kind === 'agent' ? agent : i.kind === 'charon' ? sub : command).items.push(it);
    }
    return [command, agent, flow, ...runs, sub].filter((g) => g.items.length);
  }, [items, wf, unseen, finishedShown]);
  const openCluster = useCallback((key: string) => setDrawer({ tab: 'all', at: key }), []);

  // ── tiles ──
  const tile = (item: Item) => <Tile key={item.key} item={item} nowMs={nowMs} onSelect={select} ctx={props} fresh={unseen.has(item.key)}
    run={item.kind === 'agent' ? runs.get(item.key) : item.charon ? { model: item.charon.model, effort: item.charon.effort } : undefined}
    count={item.kind === 'workflow' ? countOf(agentsOf(item), timelineOf(item)) : null}>
    {screen(item)}
  </Tile>;
  const screen = (item: Item): ReactNode => {
    const running = item.end == null;
    if (item.charon) {
      const a = item.charon;
      return <AgentScreen source={{ sessionId: a.id, query: { agent: a.id }, identity: `${CHARON}${a.id}`, own: true }} cwd={null} running={a.running}
        top={a.waiting ? <p className="bgs-needs">{text.needsYou}{props.onOpenSession && <button type="button" className="st-btn sm primary"
          onClick={(e) => { e.stopPropagation(); props.onOpenSession!(a.id); }}>{text.open}</button>}</p> : undefined} />;
    }
    const t = item.row?.t;
    if (item.kind === 'workflow' && t) {
      const tl = timelineOf(item);
      return <><WorkflowScreen item={item} agents={agentsOf(item)} timeline={tl} nowMs={nowMs} state={wf[item.key]} sessionId={sessionId} cwd={cwd}
        provider={provider} select={select} />{tl?.slow && <SlowAlert timeline={tl} nowMs={nowMs} />}</>;
    }
    const own = t ? bgTaskOwnAgent(t, provider) : null;
    if (t && own) return <AgentScreen source={{ sessionId, query: { agent: own, activity: '1' }, identity: `${t.taskId}:${t.startedAt}` }}
      cwd={cwd} running={running} preview={t.summary} />;
    const term = item.terminal, cpu = term?.cpu_percent ?? term?.cpuPercent, rss = term?.rss_kb ?? term?.rssKb;
    return <CommandScreen sessionId={sessionId} taskId={t?.taskId} vpsId={vpsId} cwd={cwd} outputFile={t?.outputFile} command={t?.command ?? (term ? terminalCommand(term) : null)}
      startMs={item.start} endMs={item.end} running={running} preview={t ? commandPreview(t) : null}
      facts={term && (cpu != null || rss != null) ? <p className="bgs-none">{[cpu != null && `${cpu}% ${text.cpu}`, rss != null && `${Math.round(rss / 1024)} MB`].filter(Boolean).join(' · ')}</p> : undefined} />;
  };

  const others = tiles.filter((i) => i.key !== selected);
  const wall = useGlide(`${selected ?? ''}|${tiles.map((i) => i.key).join(SEP)}`);
  const hasFlow = tiles.some((i) => i.kind === 'workflow');

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    // One step back at a time: the drawer, the item in front, the modal.
    if (drawer) { e.preventDefault(); setDrawer(null); }
    else if (chosen && others.length) { e.preventDefault(); setChosen(null); }
  };
  const ranges = ['auto', '1h', '6h', 'all'] as const;
  const stops = live.flatMap((i) => { const s = stopOf(i, props); return s && s.state !== 'pending' ? [s.stop] : []; });
  const stopAll = async () => {
    if (await askConfirm({ title: text.stopAllTitle(stops.length), body: text.stopAllBody, confirmLabel: text.stopAll, tone: 'danger' })) {
      for (const stop of stops) stop();
    }
  };

  return <TaskModal wide tone="work" icon={props.icon} title="Background work" onClose={onClose} onKey={onKey}
    subtitle={<>{live.length ? text.nRunning(live.length) : text.nothingRunning}
      {failures.length > 0 && <> · <b className="bgw-bad">{text.nToCheck(failures.length)}</b></>}{props.usage && ` · ${props.usage}`}</>}
    actions={tiles.length > 1 || (chosen && others.length) ? <div className="st-seg bgw-mode" role="radiogroup" aria-label="Layout">
      <button type="button" role="radio" aria-checked={!selected} className={selected ? '' : 'on'} title="All" aria-label="All" onClick={() => setChosen(null)}><IconTiles /></button>
      <button type="button" role="radio" aria-checked={!!selected} className={selected ? 'on' : ''} title="One in front" aria-label="One in front"
        onClick={() => { if (!selected) select(tiles[tiles.length - 1].key); }}><IconTileFocus /></button>
    </div> : undefined}>
    {loaders.map((i) => <WorkflowAgentsLoader key={i.key} sessionId={sessionId} taskId={i.key} running={i.end == null} onAgents={onAgents} />)}
    <div className="bgw-stage">
      <div ref={wall} className={selected ? `bgw-wall focus${others.length ? ' has-side' : ''}` : `bgw-wall n${Math.min(tiles.length, 7)}${hasFlow ? ' has-flow' : ''}`}>
        {selected ? <>
          <div className="bgw-front" data-tile={selected}>
            <BgDetail {...props} items={items} selected={selected} select={select} agentsOf={agentsOf} timelineOf={timelineOf}
              wf={wf} inventory={inventory.agents} nowMs={nowMs} /></div>
          {others.length > 0 && <div className="bgw-side">{others.map(tile)}</div>}
        </> : tiles.length ? tiles.map(tile) : <p className="bgs-none">{text.nothing}</p>}
      </div>
      {drawer && <BgFinished items={ended} olderEnded={olderEnded} unseen={unseen} tab={drawer.tab} setTab={(tab) => setDrawer({ tab, at: null })} at={drawer.at}
        selected={selected} onSelect={select} onSeeAll={() => markAllBgSeen(sessionId)}
        inventory={inventory} agentLabels={props.agentLabels} withAgents={withAgents} nowMs={nowMs} />}
    </div>
    <footer className="bgw-foot">
      <div className="bgw-foot-bar">
        {working.length > 0 && failures.filter((i) => i.key !== selected).slice(0, 3).map((i) =>
          <button type="button" key={i.key} className="bgw-fail" title={i.title} onClick={() => select(i.key)}><b aria-hidden>!</b>{i.title}</button>)}
        {terminalError && <span className="tm-error">Process list refresh failed: {terminalError}</span>}
        <span className="bgw-spacer" />
        {stops.length > 1 && <button type="button" className="st-btn sm danger" onClick={() => void stopAll()}>{text.stopAll}</button>}
        <div className="st-seg" role="radiogroup" aria-label="Time range">
          {ranges.map((r) => <button type="button" key={r} role="radio" aria-checked={range === r} className={range === r ? 'on' : ''} onClick={() => setRange(r)}>{text.ranges[r]}</button>)}
        </div>
        {live.length > 0 && <button type="button" className="st-ib" aria-pressed={stripFinished} title={stripFinished ? text.hideFinished : text.showFinished}
          aria-label={stripFinished ? text.hideFinished : text.showFinished} onClick={toggleFinished}>{stripFinished ? <IconEye /> : <IconEyeSlash />}</button>}
        <button type="button" className={`bgw-count${drawer ? ' on' : ''}`} aria-expanded={!!drawer} title={text.finished}
          onClick={() => setDrawer(drawer ? null : { tab: 'all', at: null })}>
          <span className="ok"><IconTick />{ended.length + olderEnded - failures.length}</span>{failures.length > 0 && <span className="ko">! {failures.length}</span>}</button>
      </div>
      {groups.length > 0 && <BgStrip groups={groups} range={range} nowMs={nowMs} selected={selected} onSelect={select} onCluster={openCluster} />}
    </footer>
  </TaskModal>;
}

function countOf(agents: BgAgent[] | null, tl: WorkflowTimeline | null): string | null {
  return agents?.length ? `${workflowDone(agents, tl)}/${agents.length}` : null;
}

function Tile({ item, nowMs, run, count, fresh, ctx, onSelect, children }: {
  item: Item; nowMs: number; run?: AgentRun; count: string | null;
  /** A failure not opened yet. */
  fresh: boolean;
  ctx: BgContext; onSelect: (key: string) => void; children: ReactNode;
}) {
  const stop = stopOf(item, ctx);
  const title = item.kind === 'workflow' ? item.row?.t.workflowName || item.title : item.title;
  return <article className={`bgw-tile ${item.kind} ${item.st}${item.charon?.waiting ? ' needs' : ''}`} data-tile={item.key} onClick={() => onSelect(item.key)}>
    <header>
      <KindIcon kind={item.kind} />
      <h3><button type="button" title={`${KIND_LABEL[item.kind]} · ${item.title}`} onClick={(e) => { e.stopPropagation(); onSelect(item.key); }}>{title}</button></h3>
      {count && <small>{count}</small>}
      {run && <AgentRunTag {...run} />}
      {item.end != null && <Pill st={item.st} />}
      <time>{short((item.end ?? nowMs) - item.start)}</time>
      {item.charon && ctx.onOpenSession && <button type="button" className="st-ib" title={text.open} aria-label={`${text.open} ${item.title}`}
        onClick={(e) => { e.stopPropagation(); ctx.onOpenSession!(item.charon!.id); }}><IconBoxArrowUpRight /></button>}
      {stop && <button type="button" className="st-ib danger bgw-stop" disabled={stop.state === 'pending'} title={stop.hint ?? text.stopHint}
        aria-label={`${text.stop} ${item.title}`} onClick={(e) => { e.stopPropagation(); stop.stop(); }}><IconXLg /></button>}
      {fresh && <button type="button" className="st-ib" title={text.markSeen} aria-label={text.markSeen}
        onClick={(e) => { e.stopPropagation(); markBgSeen(ctx.sessionId, item.key); }}><IconTick /></button>}
    </header>
    {stop?.state && stop.state !== 'pending' && <div className="tm-error">Could not stop it: {stop.state}</div>}
    {children}
  </article>;
}

export default memo(BgWall);

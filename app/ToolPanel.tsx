'use client';
import { askConfirm, showNotice } from './dialogs';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import dynamic from '@/app/dynamic';
import { api } from '@/lib/api';
import type { AgentKind, SessionAttachment, ToolCallSummary } from '@/lib/types/api';
import type { TranscriptView } from '@/lib/transcriptRows';
import type { SessionContextUsage } from './sessionInsightState';
import SplitDiffModal from './SplitDiffModal';
import { EditCard } from './EditCard';
import { fmtSize } from './sessionAttachments';
import GitTab from './GitTab';
import InsightSection from './InsightSection';
import TreeTab from './TreeTab';
import MemoryTab from './MemoryTab';
import { isMemoryPath, markMemorySeen, reconcileMemorySeen, unseenMemoryEdits, useMemorySeen } from './memorySeen';
import ExplorerRootTabs from './ExplorerRootTabs';
import { useExplorerRoots } from './explorerRoots';
import SearchTab from './SearchTab';
import { peekGitWorkspace, useGitDirtyCount, workspaceRepos } from './gitStore';
import { IconTree } from './fileIcons';
import { workspaceScopeKey } from './workspaceScope';
import {
  readWorkspacePanelScroll,
  readWorkspacePanelTab,
  writeWorkspacePanelScroll,
  writeWorkspacePanelTab,
  type WorkspacePanelTab,
} from './workspacePanelState';
import {
  IconBrain, IconClipboard, IconDiff, IconDownload, IconEye, IconFileEarmark, IconGitBranch,
  IconPaperclip, IconPlusSquare, IconSearch, IconTools, IconTrash,
  IconArrowCounterclockwise,
} from './icons';
import { PROVIDERS, supportsSessionCapability } from '@/lib/sessionCapabilities';
import { providerText } from '@/lib/providerText';
import { isOsFileDrag, useOsFileDrag } from './fileDropZones';
import PanelResizer from './PanelResizer';
import { readPanelLayout, usePanelLayout, writePanelLayout } from './panelLayoutStore';
import { PANEL_BOUNDS, isPanelClosed } from './panelLayout';
import { useHoverTip, type HoverTipContent } from './HoverTip';

/** A file dragged over the "files" tab switches to the explorer after this. */
const TAB_SPRING_MS = 500;

// Shared desktop/mobile types defined in `./sessionTypes`. Re-exported here
// to preserve historical imports (`import { ToolCallEntry, EditSnapshot }
// from './ToolPanel'`).
export type { ToolCallEntry, EditSnapshot } from './sessionTypes';
import type { ToolCallEntry, EditSnapshot } from './sessionTypes';

type Props = {
  sessionId: string | null;
  /** Workspace-only surface for SSH shells: Files, Search and Git need only
   *  `(vpsId, cwd)`. Session edits, attachments and provider telemetry have
   *  no meaning without an agent session, so do not show empty tabs for them. */
  workspaceOnly?: boolean;
  // Backend of the session. Codex ships a ready-made UNIFIED DIFF (in the edit
  // snapshot's `after`, before=null) instead of a before/after pair — rendered
  // as a raw patch. cf. CLAUDE.md §14.59.
  kind?: AgentKind;
  toolCalls: ToolCallEntry[];
  /** `tool_use` rows of the whole session (window GET; null: unknown). */
  toolCallCount?: number | null;
  /** The transcript view: in `conversation` no tool row was fetched, so the
   *  calls tab pages `GET …/tool-calls` itself when it opens (§14.107). */
  transcriptView?: TranscriptView | null;
  edits: Map<string, EditSnapshot>;
  /** Edited files whose content the hub could not give. */
  editsMissing?: ReadonlySet<string>;
  /** The edits tab asks for the diff content of the cards it draws (§14.41). */
  onNeedEdits?: (paths: string[]) => void;
  onRevert: () => void; // refresh signal
  // Files the user attached to this session (drag & drop / paperclip). The
  // list is owned by SessionView so this panel and the input bar always
  // show the same thing. cf. app/sessionAttachments.ts.
  attachments?: SessionAttachment[];
  onRemoveAttachment?: (id: string) => void;
  // Re-insert a path into the message being composed.
  onInsertPath?: (path: string) => void;
  /** Jump to the session touching a file, from the explorer (§14.88). */
  onOpenSession?: (sessionId: string) => void;
  /** The explorer strip's ＋: ask for a folder of this VPS to open as a tab
   *  of the workspace `(vpsId, cwd)` (`explorerRoots.ts`). */
  onOpenFolder?: (vpsId: string, cwd: string) => void;
  /** The explorer's "New Session Here…": the wizard on that VPS and folder. */
  onNewSessionIn?: (vpsId: string, cwd: string) => void;
  // Source control (§14.76). Scoped to the REPO containing `cwd`, not to the
  // session — which is why it takes (vpsId, cwd) and not sessionId.
  vpsId?: string | null;
  cwd?: string | null;
  /** A session is mid-turn in this repo: warn before committing, never block. */
  repoBusy?: boolean;
  /** One-shot "open on this tab" request (from the header's dirty chip). */
  requestedTab?: Tab | null;
  onTabConsumed?: () => void;
  /** Reveal the panel — it is a drawer below 1100px, where switching a tab
   *  nobody can see is the same as doing nothing. */
  onReveal?: () => void;
  /** One provider-neutral context snapshot shared with the chat header. */
  context?: SessionContextUsage | null;
  contextLoaded?: boolean;
  contextLoading?: boolean;
  onRefreshContext?: () => Promise<void>;
  onCompact?: () => void | Promise<void>;
  compacting?: boolean;
  compactDisabled?: boolean;
  compactError?: string | null;
  /** What drives usage beyond the context (lib/usageDrivers.ts, §14.119). */
  usage?: import('./SessionInsight').InsightUsage | null;
  /** The conversation is still downloading: hold the inspector's requests
   *  (one inventory can weigh a megabyte) until it lands, unless the user
   *  opens the Tools tab meanwhile. */
  deferInsight?: boolean;
};

const SessionInsight = dynamic(() => import('./SessionInsight'), {
  ssr: false,
  loading: () => <div className="si-bootstrap" role="status">loading session details…</div>,
});

export type Tab = WorkspacePanelTab;

// On a desktop the tabs are a vertical ACTIVITY BAR on the panel's outer edge
// (app.css § SIDE COLUMNS): icons, counts as corner dots, each explained by
// its own tooltip (`tabTip`). In the drawer (<=1100px, touch) they stay a
// horizontal strip where only the ACTIVE tab is labelled — tooltips don't exist
// there, so icon-only-everywhere would be undiscoverable; the active label is
// the legend, which is why every label has to stay SHORT: five icons plus one
// long label is what fits in 340px. `edits` is the SESSION's edits — what an agent changed
// in this conversation — and `git` is the working tree; they were both called
// some flavour of "diff" and got confused for each other constantly.
// `files` is the project explorer and `attach` is the session's attachments —
// the paperclip tab was labelled "files" before the tree existed, and keeping
// that name for the smaller of the two would have made the new one unfindable.
const TABS: { id: Tab; label: string; Icon: (p: { className?: string }) => React.ReactElement }[] = [
  { id: 'tree', label: 'files', Icon: IconTree },
  { id: 'memory', label: 'memory', Icon: IconBrain },
  { id: 'search', label: 'search', Icon: IconSearch },
  { id: 'git', label: 'git', Icon: IconGitBranch },
  { id: 'edits', label: 'edits', Icon: IconDiff },
  { id: 'files', label: 'attach', Icon: IconPaperclip },
  { id: 'calls', label: 'tools', Icon: IconTools },
];

/** The width at which the tabs are the desktop activity bar (app.css). */
const DESKTOP_BAR_QUERY = '(min-width: 1101px)';
const isDesktopBar = () => typeof window !== 'undefined' && window.matchMedia(DESKTOP_BAR_QUERY).matches;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What each activity-bar icon says on hover: what it is, what it holds now. */
function tabTip(id: Tab, n: number, git: 'repo' | 'none' | 'unknown', kind: AgentKind): HoverTipContent {
  switch (id) {
    case 'tree':
      return { title: 'Explorer', detail: 'Browse and open the workspace files; drop a file on a folder to upload it' };
    case 'memory':
      return {
        title: 'Memory', count: n,
        detail: n > 0 ? `The agent wrote ${plural(n, 'memory note')} you have not seen yet`
          : providerText.memoryTabHint(kind),
      };
    case 'search': {
      const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
      return { title: 'Search', detail: 'Text and file names across the workspace', keys: mac ? ['⌘', '⇧', 'F'] : ['Ctrl', 'Shift', 'F'] };
    }
    case 'git':
      return {
        title: 'Source control', count: n,
        detail: n > 0 ? `${plural(n, 'changed file')} in the working tree`
          : git === 'repo' ? 'Working tree clean — branches, commit, history'
          : git === 'none' ? 'This folder is not a git repository'
          : 'Branches, changes, commit and history',
      };
    case 'edits':
      return {
        title: 'Session edits', count: n,
        detail: n > 0 ? `${plural(n, 'file')} changed by the agent in this session` : 'Files the agent changes in this session, as diffs',
      };
    case 'files':
      return {
        title: 'Attachments', count: n,
        detail: n > 0 ? `${plural(n, 'file')} attached to this session` : 'Files you attach to this session',
      };
    case 'calls':
      return {
        title: 'Session details', count: n,
        detail: n > 0 ? `Context, MCP servers and ${plural(n, 'tool call')}` : 'Context, MCP servers and tool calls',
      };
  }
}

const NO_PATHS: ReadonlySet<string> = new Set();

function ToolPanel({
  sessionId, workspaceOnly = false, kind = 'claude', toolCalls: liveToolCalls, toolCallCount = null,
  transcriptView = null, edits, editsMissing = NO_PATHS, onNeedEdits, onRevert,
  attachments = [], onRemoveAttachment, onInsertPath, onOpenSession, onOpenFolder, onNewSessionIn,
  vpsId = null, cwd = null, repoBusy = false, requestedTab = null, onTabConsumed,
  onReveal, context = null, contextLoaded = false, contextLoading = false,
  onRefreshContext, onCompact, compacting = false, compactDisabled = true,
  compactError = null, deferInsight = false, usage = null,
}: Props) {
  // The right sidebar belongs to the tab-row GROUP `(vpsId, cwd)`, not to the
  // entity currently filling the main pane. SessionView is keyed by
  // session and file/shell views live in other branches, so this small shared
  // store is what makes their remounted ToolPanels resume the same surface.
  const panelScope = workspaceScopeKey(vpsId, cwd);
  const [tabState, setTabState] = useState<{ scope: string; tab: Tab }>(() => ({
    scope: panelScope,
    tab: readWorkspacePanelTab(vpsId, cwd),
  }));
  // Derive synchronously on a workspace prop change, so React cannot paint
  // workspace B once with workspace A's selected tab before the effect runs.
  const tab = tabState.scope === panelScope ? tabState.tab : readWorkspacePanelTab(vpsId, cwd);
  const setTab = useCallback((next: Tab) => {
    writeWorkspacePanelTab(vpsId, cwd, next);
    setTabState({ scope: panelScope, tab: next });
  }, [vpsId, cwd, panelScope]);
  // Desktop (app/panelLayout.ts): VS Code's activity bar. Closed = the panel
  // at its minimum width, the bar alone. Asking for a tab — its icon, the
  // header's dirty chip, Ctrl+Shift+F, a file held over "files" — reopens it
  // at its last width; clicking the tab already open closes it. The body stays
  // mounted underneath, so reopening resumes where it was. The drawer
  // (<=1100px) ignores all of it: its width is not this one.
  const toolsW = usePanelLayout()?.toolsW ?? null;
  const closed = toolsW != null && isPanelClosed('tools', toolsW);
  // A ref: the key and request effects below hold an older `openTab`.
  const closedRef = useRef(closed);
  closedRef.current = closed;
  const openTab = useCallback((next: Tab) => {
    setTab(next);
    if (closedRef.current && isDesktopBar()) writePanelLayout({ toolsW: readPanelLayout().toolsLast });
  }, [setTab]);
  const tip = useHoverTip('left');
  // The agent's own memory of the project (capability `autoMemory`): a
  // session's, or beside a file (no session, `kind` = the default).
  const memoryShown = !workspaceOnly && supportsSessionCapability(kind, 'autoMemory');
  const activeTab: Tab = (workspaceOnly && tab !== 'tree' && tab !== 'search' && tab !== 'git')
    || (tab === 'memory' && !memoryShown)
    ? 'tree'
    : tab;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const visibleTabs = workspaceOnly
    ? TABS.filter(({ id }) => id === 'tree' || id === 'search' || id === 'git')
    : memoryShown ? TABS : TABS.filter(({ id }) => id !== 'memory');
  // Conversation view: the calls tab's history comes from `GET …/tool-calls`,
  // fetched lazily the first time the tab opens; live calls are merged on top.
  const pagedCalls = useConversationToolCalls(
    sessionId, !workspaceOnly && transcriptView === 'conversation' && activeTab === 'calls');
  const toolCalls = useMemo(
    () => pagedCalls.calls.length ? mergeToolCalls(pagedCalls.calls, liveToolCalls) : liveToolCalls,
    [pagedCalls.calls, liveToolCalls],
  );
  // Every edited file: a card without content asks for it when it nears the
  // viewport (`onNeedEdits`), never the whole session at once.
  const editArr = useMemo(() => Array.from(edits.values()), [edits]);

  // The session's writes to a memory folder, and the Memory tab's dot for
  // the ones this browser has not shown yet (memorySeen.ts). Notes are small:
  // their contents come at once, so a write's signature is known.
  const memoryEdits = useMemo(
    () => (memoryShown && sessionId ? editArr.filter((e) => isMemoryPath(e.filePath)) : []),
    [memoryShown, sessionId, editArr],
  );
  useEffect(() => {
    const need = memoryEdits
      .filter((e) => e.before == null && e.after == null && !editsMissing.has(e.filePath))
      .map((e) => e.filePath);
    if (need.length) onNeedEdits?.(need);
  }, [memoryEdits, editsMissing, onNeedEdits]);
  const memorySeen = useMemorySeen(memoryShown ? sessionId : null);
  // First sight of a session = its baseline, once its history has landed.
  useEffect(() => {
    if (memoryShown && sessionId && !deferInsight) reconcileMemorySeen(sessionId, memoryEdits);
  }, [memoryShown, sessionId, deferInsight, memoryEdits]);
  const unseenMemory = useMemo(() => unseenMemoryEdits(memorySeen, memoryEdits), [memorySeen, memoryEdits]);

  // The dirty chip in the chat header opens this panel ON the git tab. It's a
  // one-shot request rather than a controlled prop so the user can switch tabs
  // afterwards without the parent yanking them back.
  useEffect(() => {
    if (!requestedTab) return;
    if (workspaceOnly && requestedTab !== 'tree' && requestedTab !== 'search' && requestedTab !== 'git') return;
    openTab(requestedTab);
    onTabConsumed?.();
  }, [requestedTab, onTabConsumed, workspaceOnly]);

  // React can also reuse a ToolPanel while its actual workspace changes.
  // Restore that folder's own tab; do not carry state across tab-row groups.
  useEffect(() => {
    setTabState({ scope: panelScope, tab: readWorkspacePanelTab(vpsId, cwd) });
  }, [vpsId, cwd, panelScope]);

  // Scroll is part of "same place" too. Save it under the visible tab before
  // an entity unmounts, and restore it before paint in the replacement.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = readWorkspacePanelScroll(vpsId, cwd, activeTab);
  }, [vpsId, cwd, activeTab]);

  // Ctrl/Cmd+Shift+F — search across files. Bound here rather than in either
  // parent because this component is the only thing both call sites have in
  // common, and it already owns the active tab.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== 'f') return;
      e.preventDefault();
      openTab('search');
      onReveal?.();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onReveal]);

  // Same poll the chip and the git tab already share — keyed on (vpsId, cwd),
  // so asking for it here costs nothing extra (§14.76).
  // The folder tabs (`explorerRoots.ts`): the workspace's own folder, or
  // another one of this VPS opened with the strip's ＋ (or offered by a file
  // opened from here, `fileTabs.ts`). The one shown is THE folder of the four
  // workspace tabs — explorer, memory, search and git — and of the git badge,
  // so they always describe the same place. Files open in THIS group whichever
  // is shown.
  const roots = useExplorerRoots(vpsId, cwd);
  const treeRoot = roots.active ?? cwd;
  /** Elsewhere than the workspace's own folder: what is the SESSION's (its
   *  review, its busy turn) does not apply to what is shown. */
  const away = roots.active != null;
  // The badge's NUMBER only: the panel keeps the inspector mounted (hidden),
  // so a re-render per git poll cost tens of ms on a long session (§14.38).
  const gitDirty = useGitDirtyCount(vpsId, treeRoot);
  const newSessionIn = useMemo(
    () => (onNewSessionIn && vpsId ? (dir: string) => onNewSessionIn(vpsId, dir) : undefined),
    [onNewSessionIn, vpsId],
  );
  const rootTabsShown = !!vpsId && !!cwd
    && (activeTab === 'tree' || activeTab === 'search' || activeTab === 'git' || activeTab === 'memory');
  // Another folder, another height: start it at its top, not at the scroll
  // the previous one left.
  const shownRoot = useRef(treeRoot);
  useLayoutEffect(() => {
    if (shownRoot.current === treeRoot) return;
    shownRoot.current = treeRoot;
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [treeRoot]);

  // The explorer is where a dragged OS file can be uploaded into a folder
  // (app/fileDropZones.ts). When another tab is showing, its button says so
  // and, held under the pointer, opens it — the drop can then go on.
  const osDrag = useOsFileDrag();
  const tabSpring = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTabSpring = () => {
    if (tabSpring.current) clearTimeout(tabSpring.current);
    tabSpring.current = null;
  };
  useEffect(() => { if (!osDrag.active) clearTabSpring(); }, [osDrag.active]);
  useEffect(() => clearTabSpring, []);

  // On screen = seen. What was new when it came into view stays marked
  // there (`fresh`) until the tab is left. Another folder's memory shows
  // none of this session's writes to its own.
  const memoryVisible = activeTab === 'memory' && !closed && !away;
  const [memoryFresh, setMemoryFresh] = useState<ReadonlySet<string>>(NO_PATHS);
  useEffect(() => {
    if (!memoryVisible || !sessionId || !unseenMemory.length) return;
    setMemoryFresh((cur) => new Set([...cur, ...unseenMemory.map((e) => e.filePath)]));
    markMemorySeen(sessionId, unseenMemory);
  }, [memoryVisible, sessionId, unseenMemory]);
  useEffect(() => { if (!memoryVisible) setMemoryFresh(NO_PATHS); }, [memoryVisible]);

  const counts: Record<Tab, number> = {
    memory: memoryVisible ? 0 : unseenMemory.length,
    edits: editArr.length,
    // The working tree's dirty count, same badge as the others — the chip in
    // the header is only visible next to a chat, and this panel also renders
    // beside a file editor.
    git: gitDirty,
    tree: 0,   // a file count would be meaningless on a lazily-expanded tree
    search: 0, // the hit count is the answer, and it belongs above the results
    files: attachments.length,
    calls: Math.max(toolCallCount ?? 0, toolCalls.length),
  };

  return (
    <>
    <PanelResizer panel="tools" />
    <aside className="tool-panel" data-tip-region>
      <nav className="tp-tabs">
        {visibleTabs.map(({ id, label, Icon }) => {
          const on = activeTab === id;
          const n = counts[id];
          return (
            <button
              key={id}
              className={`t-${id}${on ? ' on' : ''}${n > 0 ? ' has-badge' : ''}${id === 'tree' && (!on || closed) && osDrag.active ? ' drop-armed' : ''}`}
              onClick={() => {
                if (on && !closed && isDesktopBar()) {
                  writePanelLayout({ toolsW: PANEL_BOUNDS.tools.min });
                  return;
                }
                openTab(id);
              }}
              onMouseEnter={(e) => {
                if (!isDesktopBar()) return;
                const workspace = peekGitWorkspace(vpsId, treeRoot);
                const content = tabTip(id, n, workspaceRepos(workspace).length > 0 ? 'repo'
                  : workspace?.ok && workspace.mode === 'none' ? 'none' : 'unknown', kind);
                tip.show(e.currentTarget, {
                  ...content,
                  actions: [['Click', closed ? 'open the panel' : on ? 'close the panel' : 'show']],
                }, id);
              }}
              onMouseLeave={tip.hide}
              onMouseDown={tip.hide}
              onDragOver={id === 'tree' ? (e) => {
                if ((on && !closed) || tabSpring.current || !isOsFileDrag(e.dataTransfer)) return;
                tabSpring.current = setTimeout(() => { tabSpring.current = null; openTab('tree'); }, TAB_SPRING_MS);
              } : undefined}
              onDragLeave={id === 'tree' ? (e) => {
                // Moving onto the icon inside the button is not leaving it.
                if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                clearTabSpring();
              } : undefined}
              aria-label={label}
              aria-describedby={tip.describedBy(id)}
              aria-current={on ? 'page' : undefined}
            >
              <Icon className="tp-ico" />
              {on && <span className="tp-label">{label}</span>}
              {n > 0 && <span className="badge">{n}</span>}
            </button>
          );
        })}
      </nav>
      {tip.node}
      <div className="tp-main">
      {rootTabsShown && (
        <ExplorerRootTabs vpsId={vpsId!} cwd={cwd!} roots={roots}
          onAdd={onOpenFolder ? () => onOpenFolder(vpsId!, cwd!) : undefined} />
      )}
      <div
        ref={bodyRef}
        className="tp-body"
        onScroll={(event) => writeWorkspacePanelScroll(vpsId, cwd, activeTab, event.currentTarget.scrollTop)}
      >
        {!workspaceOnly && activeTab === 'edits' && <EditsTab sessionId={sessionId} kind={kind} edits={editArr} missing={editsMissing} onNeed={onNeedEdits} onRevert={onRevert} />}
        {activeTab === 'git' && (
          <GitTab
            key={`git:${panelScope}:${treeRoot ?? ''}`}
            sessionId={away ? null : sessionId}
            kind={kind}
            vpsId={vpsId}
            cwd={treeRoot}
            busy={away ? false : repoBusy}
            onOpenSession={onOpenSession}
          />
        )}
        {activeTab === 'tree' && (
          <TreeTab
            key={`tree:${panelScope}:${treeRoot ?? ''}`}
            vpsId={vpsId}
            cwd={treeRoot}
            sessionId={sessionId}
            onInsertPath={onInsertPath}
            onOpenSession={onOpenSession}
            onNewSessionIn={newSessionIn}
            group={cwd}
          />
        )}
        {memoryShown && activeTab === 'memory' && (
          <MemoryTab
            key={`memory:${panelScope}:${sessionId ?? ''}:${treeRoot ?? ''}`}
            vpsId={vpsId}
            cwd={treeRoot}
            group={cwd}
            away={away}
            sessionId={sessionId}
            memoryEdits={memoryEdits}
            editsMissing={editsMissing}
            onNeedEdits={onNeedEdits}
            fresh={memoryFresh}
            kind={kind}
            onOpenSession={onOpenSession}
            onRevert={onRevert}
          />
        )}
        {activeTab === 'search' && (
          <SearchTab
            key={`search:${panelScope}:${treeRoot ?? ''}`}
            vpsId={vpsId}
            cwd={treeRoot}
            onInsertPath={onInsertPath}
            group={cwd}
          />
        )}
        {/* Keep the inspector mounted while another tab is visible. Its four
            panel-only requests therefore start with the session (right after
            its transcript, `deferInsight`), not on the first Tools click;
            context is the header's shared request.
            `hidden` avoids layout/paint cost, and the key prevents one
            session's last-known data flashing in the next. */}
        {!workspaceOnly && <div className="tp-calls-pane" hidden={activeTab !== 'calls'}>
          {sessionId && <SessionInsight
            key={`${sessionId}:${kind}`}
            sessionId={sessionId}
            kind={kind}
            context={context}
            contextLoaded={contextLoaded}
            contextLoading={contextLoading}
            onRefreshContext={onRefreshContext ?? (async () => {})}
            onCompact={onCompact ?? (() => {})}
            compacting={compacting}
            compactDisabled={compactDisabled}
            compactError={compactError}
            usage={usage}
            deferLoad={deferInsight && activeTab !== 'calls'}
          />}
          <InsightSection
            title="tool calls"
            meta={`${Math.max(toolCallCount ?? 0, toolCalls.length)} recorded`}
          >
            <CallsTab calls={toolCalls} />
            {pagedCalls.hasMore && (
              <button type="button" className="tp-more" disabled={pagedCalls.loading} onClick={pagedCalls.loadOlder}>
                {pagedCalls.loading ? 'loading…' : 'older calls'}
              </button>
            )}
          </InsightSection>
        </div>}
        {!workspaceOnly && activeTab === 'files' && (
          <FilesTab
            sessionId={sessionId}
            attachments={attachments}
            onRemove={onRemoveAttachment}
            onInsert={onInsertPath}
          />
        )}
      </div>
      </div>
    </aside>
    </>
  );
}

export default memo(ToolPanel);

function EditsTab({ sessionId, kind, edits, missing, onNeed, onRevert }: {
  sessionId: string | null; kind: AgentKind; edits: EditSnapshot[];
  missing: ReadonlySet<string>; onNeed?: (paths: string[]) => void; onRevert: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<EditSnapshot | null>(null);

  // WHAT an edit snapshot contains is declared by the registry, not inferred
  // from the id (§14.102): one backend hands us a ready-made unified diff in
  // `after`, another a before/after pair we diff ourselves, and a third reports
  // no snapshots at all. Side-by-side split + revert only make sense for the
  // pair — a bare patch has no clean "before" to restore. Read as
  // `kind === 'codex'`, the third backend was silently given the pair renderer
  // and a revert button for a pre-image it never sends.
  const shape = PROVIDERS[kind].editSnapshot;
  const isPair = shape === 'contents';
  // Cards mount by pages (a long session holds a thousand): the next page
  // when the end of the list nears.
  const [shown, setShown] = useState(EDIT_CARDS_PAGE);
  const showMore = useCallback(() => setShown((n) => n + EDIT_CARDS_PAGE), []);

  const revert = useCallback(async (filePath: string) => {
    if (!sessionId) return;
    if (!await askConfirm({ title: 'Restore file', body: <><b>{filePath}</b> goes back to its state before this session.</>, confirmLabel: 'Restore', icon: <IconArrowCounterclockwise /> })) return;
    setBusy(filePath);
    try {
      await api.revertSessionEdit(sessionId, filePath);
      onRevert();
    } catch (e: any) {
      void showNotice('File not restored', e?.message ?? String(e));
    } finally { setBusy(null); }
  }, [sessionId, onRevert]);

  if (shape === 'none') {
    return <div className="tp-empty">{providerText.noEditSnapshots(kind)}</div>;
  }
  if (edits.length === 0) return <div className="tp-empty">no files modified in this session</div>;

  return (
    <>
      <div className="tp-edits">
        {edits.slice(0, shown).map((e) => (
          <EditCard key={e.toolUseId + e.filePath} edit={e} isPair={isPair}
            missing={missing.has(e.filePath)} onNeed={onNeed}
            busy={busy === e.filePath} onSplit={setOpen} onRevert={revert} />
        ))}
        {edits.length > shown && (
          // Keyed by page: a fresh observer reports at once if the end is still near.
          <MoreWhenNear key={shown} onMore={showMore}>{edits.length - shown} more edits</MoreWhenNear>
        )}
      </div>
      {open && (
        <SplitDiffModal
          filePath={open.filePath}
          before={open.before}
          after={open.after}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

const EDIT_CARDS_PAGE = 40;

/** Calls `onMore` when it comes within reach of the panel's viewport; a
 *  button too, for a click or an engine without IntersectionObserver. */
function MoreWhenNear({ onMore, children }: { onMore: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) onMore();
    }, { root: el.closest('.tp-body'), rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [onMore]);
  return <button ref={ref} type="button" className="tp-more" onClick={onMore}>{children}</button>;
}

/**
 * Files attached to the session.
 *
 * The point of this tab is continuity: within one session the user can see
 * which files are actually in play on the VPS, get them back, and re-attach one
 * to a later message without hunting through the transcript for the path.
 *
 * Three actions per file, in order of how often they're wanted:
 *  - `+`  re-insert the path into the message being composed (the whole reason
 *         the tab exists — a file uploaded 40 messages ago is one click away).
 *  - copy the path (for a shell, or to paste into another session).
 *  - download the hub-side copy.
 * Removal is deliberately last and unlabelled-by-default: it drops the entry and
 * best-effort deletes the remote file, which would strand any earlier message
 * that references it.
 */
function FilesTab({ sessionId, attachments, onRemove, onInsert }: {
  sessionId: string | null;
  attachments: SessionAttachment[];
  onRemove?: (id: string) => void;
  onInsert?: (path: string) => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);

  async function copyPath(a: SessionAttachment) {
    try {
      await navigator.clipboard.writeText(a.remotePath);
      setCopied(a.id);
      setTimeout(() => setCopied((c) => (c === a.id ? null : c)), 1200);
    } catch {
      // Clipboard API needs a secure context (https / localhost). On plain
      // http the path is still selectable in the DOM — don't pretend it worked.
      void showNotice('Copy this path by hand', a.remotePath);
    }
  }

  if (attachments.length === 0) {
    return (
      <div className="tp-empty">
        no files attached yet
        <br />
        <span className="tp-empty-hint">drop a file anywhere on the page, or use the 📎 button</span>
      </div>
    );
  }

  return (
    <ul className="files-list">
      {attachments.map((a) => (
        <li key={a.id}>
          <div className="f-head">
            <IconFileEarmark className="f-icon" />
            <span className="f-name" title={a.name}>{a.name}</span>
            <span className="f-size">{fmtSize(a.size)}</span>
          </div>
          <div className="f-path" title={a.remotePath}>{a.remotePath}</div>
          <div className="f-actions">
            {/* Open in a new tab and let the browser render it natively —
                image, PDF, audio, video, text. Shown only when the SERVER says
                it will serve this file inline (`previewMime`), so the button
                can never promise a preview the route would refuse.
                `rel=noopener` because the new tab is a sandboxed document we
                don't want holding a handle on `window.opener`. */}
            {sessionId && a.previewMime && (
              <a
                className="f-open"
                href={api.sessionAttachmentUrl(sessionId, a.id, { inline: true })}
                target="_blank"
                rel="noopener noreferrer"
                title={`open in a new tab (${a.previewMime})`}
              >
                <IconEye /> open
              </a>
            )}
            <button type="button" onClick={() => onInsert?.(a.remotePath)} title="insert this path into the message">
              <IconPlusSquare /> Insert path
            </button>
            <button type="button" onClick={() => copyPath(a)} title="copy the path on the machine">
              <IconClipboard /> {copied === a.id ? 'Copied' : 'Copy path'}
            </button>
            {sessionId && (
              <a
                className="f-dl"
                href={api.sessionAttachmentUrl(sessionId, a.id)}
                download={a.name}
                title="download"
              >
                <IconDownload /> Download
              </a>
            )}
            <button
              type="button"
              className="f-rm"
              onClick={() => {
                void askConfirm({
                  title: 'Remove attachment', confirmLabel: 'Remove',
                  body: <><b>{a.name}</b> is deleted on the machine too: earlier messages that point at it stop resolving.</>,
                }).then((yes) => { if (yes) onRemove?.(a.id); });
              }}
              title="remove from the session (deletes the file on the machine)"
            >
              <IconTrash />
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Compact calls (`GET …/tool-calls`) as the calls tab's entries. */
function summaryToEntry(c: ToolCallSummary): ToolCallEntry {
  return {
    id: c.id, name: c.name, input: c.input, startedAt: c.startedAt,
    ...(c.result ? { result: { content: c.result.preview, isError: c.result.isError } } : {}),
  };
}

/** Paged history first, then the live calls (a live entry replaces its page
 *  twin: it carries the full result). */
function mergeToolCalls(paged: ToolCallEntry[], live: ToolCallEntry[]): ToolCallEntry[] {
  const liveIds = new Set(live.map((c) => c.id));
  return [...paged.filter((c) => !liveIds.has(c.id)), ...live];
}

/** The conversation view's calls history, fetched once `enabled` (the tab is
 *  open), newest page first; `loadOlder` prepends the next page. */
function useConversationToolCalls(sessionId: string | null, enabled: boolean): {
  calls: ToolCallEntry[]; hasMore: boolean; loading: boolean; loadOlder: () => void;
} {
  const [pages, setPages] = useState<{ sid: string | null; calls: ToolCallEntry[]; before: number | null; hasMore: boolean }>(
    { sid: null, calls: [], before: null, hasMore: false });
  const [loading, setLoading] = useState(false);
  const startedRef = useRef<string | null>(null);
  const fetchPage = useCallback(async (sid: string, before: number | null) => {
    setLoading(true);
    try {
      const r = await api.getSessionToolCalls(sid, before != null ? { before, limit: 200 } : { limit: 200 });
      setPages((cur) => {
        const base = cur.sid === sid ? cur.calls : [];
        return {
          sid, calls: [...r.calls.map(summaryToEntry), ...base],
          before: r.calls.length ? r.calls[0].rowId : before, hasMore: r.hasMore,
        };
      });
    } catch {
      // The tab still shows the live calls; reopening retries.
      if (startedRef.current === sid && before == null) startedRef.current = null;
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!enabled || !sessionId || startedRef.current === sessionId) return;
    startedRef.current = sessionId;
    void fetchPage(sessionId, null);
  }, [enabled, sessionId, fetchPage]);
  const current = pages.sid === sessionId ? pages : { calls: [], before: null, hasMore: false };
  const loadOlder = useCallback(() => {
    if (!sessionId || loading || current.before == null) return;
    void fetchPage(sessionId, current.before);
  }, [sessionId, loading, current.before, fetchPage]);
  return { calls: current.calls, hasMore: current.hasMore, loading, loadOlder };
}

function CallsTab({ calls }: { calls: ToolCallEntry[] }) {
  if (calls.length === 0) return <div className="tp-empty">no tool calls</div>;
  return (
    <ul className="calls-list">
      {calls.slice().reverse().map((c) => (
        <li key={c.id} className={c.result?.isError ? 'err' : ''}>
          <div className="head">
            <span className="name">{c.name}</span>
            <span className="time">{fmtTime(c.startedAt)}</span>
          </div>
          <div className="input">{summarizeInput(c.name, c.input)}</div>
          {c.result && (
            <div className="result">
              {c.result.isError ? '✗ ' : '✓ '}
              {c.result.content.slice(0, 80)}{c.result.content.length > 80 ? '…' : ''}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────────
function summarizeInput(name: string, input: any): string {
  if (!input) return '';
  switch (name) {
    case 'Read': case 'Edit': case 'Write': case 'MultiEdit':
      return String(input.file_path ?? '').slice(0, 60);
    case 'Bash':
      return String(input.command ?? '').slice(0, 60);
    default:
      return JSON.stringify(input).slice(0, 60);
  }
}

// ONE formatter for the whole list (toLocaleTimeString builds one per call).
let callTimeFormat: Intl.DateTimeFormat | null = null;
function fmtTime(ts: number): string {
  callTimeFormat ??= new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return callTimeFormat.format(new Date(ts * 1000));
}

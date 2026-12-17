'use client';
import PickerControl from './PickerControl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { providerText } from '@/lib/providerText';
import type { AgentKind, LocalMachineInfo, VpsStalenessBaselines } from '@/lib/types/api';
import { PROVIDERS, SESSION_PROVIDERS } from '@/lib/sessionCapabilities';
import { pickVpsRuntimeFields } from '@/lib/vpsRuntimeFields';
import type { Vps, VpsFolder, VpsPath } from '@/lib/db/schema';
import { diagnoseVps, VpsHealthChips, type VpsFixAction } from './vpsHealth';
import { askConfirm } from './dialogs';
import { IconFolder } from './fileIcons';
import { IconChevronDown, IconGrip, IconPlus, IconSearch, IconServers, IconTrash, IconXLg } from './icons';
import Modal, { ModalError } from './Modal';
import { useSearchAutoFocus, useVpsSearch } from './vpsSearch';
import { compareVpsPaths, PathInput, type KnownPath } from './PathChooser';
import { useReorder } from './useReorder';
import { useLatest } from './useStable';
import { isLocalMachine, machineAddress } from './machine';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

type Props = {
  onClose: () => void;
  initialVps: Vps[];
  initialFolders: VpsFolder[];
  initialPaths: VpsPath[];
  onChange?: (next: { vps: Vps[]; folders: VpsFolder[]; paths: VpsPath[] }) => void;
  // "install agent" button on a VPS card: closes the modal and delegates to
  // HubPanel which opens an install session (cf. HubPanel.openInstallSession).
  // Before: opened a BootstrapBanner overlay INSIDE the modal, but it stacked
  // overlays and blocked access to the rest of the hub during the install.
  onInstallAgent?: (vps: Vps) => void;
  // Health-chip fixes (app/vpsHealth.tsx): reconnect/start the agent and
  // update (pyz + SDKs + codex) — both run IN PLACE (the modal stays open,
  // busy state via the sets below), unlike install which closes the modal.
  onRefreshAgent?: (vps: Vps) => void;
  onUpdateAgent?: (vps: Vps) => void;
  // Device-code logins (Codex §14.61, Claude §14.64): delegated UP —
  // HubPanel renders both modals AFTER this one so they overlay it; on
  // success the liveVps merge below repaints the chips (claudeLoggedIn /
  // codexLoggedIn are merged keys).
  /** Sign in to ONE backend — delegated up to HubPanel so the modal
   *  overlays this one (§14.102). Replaces the former per-provider pair. */
  onProviderLogin?: (vps: Vps, provider: AgentKind) => void;
  // "settings scope" on a VPS card (§14.100). Delegated UP for the same reason
  // as the logins: HubPanel renders that dialog after this modal, so it
  // overlays instead of stacking a second surface inside it.
  onEditSettingScope?: (vps: Vps) => void;
  refreshingAgentVpsIds?: Set<string>;
  updatingAgentVpsIds?: Set<string>;
  // Live copy of HubPanel's vpsList: the modal owns its rows for CRUD, but
  // health fields (agentStatus / agentLastError / logins / codex) must follow
  // the live `vps_status` bus events while the modal is open — a refresh or
  // update fired from a card must repaint its chips without closing/reopening.
  liveVps?: Vps[];
  // "agent outdated" detection for the agent chip (same sources as Sidebar).
  builtAgentVersion?: string | null;
  /** Every declared release line's latest, by registry `latestKey` (§14.102). */
  staleness?: VpsStalenessBaselines;
};

const DEFAULT_FOLDER_ID = 'default';

/** A VPS's "add a path" form: kept here, above the cards, so a collapsed card
 *  keeps what was typed. `error` = the last add's refusal. */
type PathForm = { path: string; label: string; busy?: boolean; error?: string | null };
const EMPTY_PATH_FORM: PathForm = { path: '', label: '' };
/** The add-path input suggests directories only: the saved ones are listed
 *  right above it. A constant: `known` is an effect dependency. */
const NO_KNOWN_PATHS: KnownPath[] = [];

// Drag-and-drop identifiers: we encode the type so we can distinguish a
// drop on a VPS card (= adjacent insertion) from a drop on a folder's zone
// (= append). We use the prefixes `folder:<id>` and `vps:<id>`.
//   - VPSes are sortable intra-folder AND draggable to another folder.
//   - Folders (the whole block) are sortable among themselves.
// The "drop in the folder" area (= droppable id `folder-drop:<id>`) captures
// VPSes dropped on the folder's empty space (not on a specific card).
// Bundle passed down folder → card for the health chips: the staleness
// baselines + per-VPS busy sets for the fix buttons.
type HealthOpts = {
  builtAgentVersion?: string | null;
  /** Every declared release line's latest, by registry `latestKey` (§14.102). */
  staleness?: VpsStalenessBaselines;
  refreshingIds?: Set<string>;
  updatingIds?: Set<string>;
};

function vpsDragId(id: string) { return `vps:${id}`; }
function folderDragId(id: string) { return `folder:${id}`; }
function folderDropZoneId(id: string) { return `folder-drop:${id}`; }
function decodeId(dragId: string): { kind: 'vps' | 'folder' | 'folder-drop'; id: string } {
  if (dragId.startsWith('vps:')) return { kind: 'vps', id: dragId.slice(4) };
  if (dragId.startsWith('folder:')) return { kind: 'folder', id: dragId.slice(7) };
  if (dragId.startsWith('folder-drop:')) return { kind: 'folder-drop', id: dragId.slice(12) };
  return { kind: 'vps', id: dragId };
}

export default function DataModal({
  onClose, initialVps, initialFolders, initialPaths, onChange, onInstallAgent,
  onRefreshAgent, onUpdateAgent, onProviderLogin, onEditSettingScope,
  refreshingAgentVpsIds, updatingAgentVpsIds,
  liveVps, builtAgentVersion, staleness,
}: Props) {
  const [vpsList, setVpsList] = useState<Vps[]>(initialVps);
  const [folders, setFolders] = useState<VpsFolder[]>(initialFolders);
  const [paths, setPaths] = useState<VpsPath[]>(initialPaths);
  const pathsRef = useLatest(paths);
  const [err, setErr] = useState<string | null>(null);
  const [addVpsOpen, setAddVpsOpen] = useState(false);
  const [addFolderOpen, setAddFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  // Search box (name / ip / project path — cf. app/vpsSearch.ts). Focused on
  // open so the modal can be driven straight from the keyboard.
  const [query, setQuery] = useState('');
  const search = useVpsSearch(query, paths);
  const searchRef = useSearchAutoFocus<HTMLInputElement>();
  // Per-VPS inline form state for adding a path
  const [pathInputs, setPathInputs] = useState<Record<string, PathForm>>({});
  // Current drag-and-drop ID (for DragOverlay)
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  // Folders collapsed in THIS modal (local, UI-only — does not touch the
  // sidebar's DB `collapsed`). A collapsed folder hides its VPS list but
  // stays draggable (the drag handle remains).
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  const toggleFolderCollapsed = useCallback((id: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }, []);

  // Handler for the "install" button: closes the modal and delegates. If no
  // callback is provided (legacy or test case), silent no-op.
  const handleBootstrap = useCallback((v: Vps) => {
    if (!onInstallAgent) return;
    onClose();
    onInstallAgent(v);
  }, [onClose, onInstallAgent]);

  // One dispatcher for the health-chip fix buttons (cf. vpsHealth.tsx).
  // install → closes the modal (install session view takes over);
  // refresh/update → run in place (busy state on the card's button);
  // any `<provider>-login` → delegated up, resolved through the registry so a
  // new backend needs no branch here (§14.102).
  const handleFix = useCallback((v: Vps, action: VpsFixAction) => {
    if (action === 'install') { handleBootstrap(v); return; }
    if (action === 'refresh') { onRefreshAgent?.(v); return; }
    if (action === 'update') { onUpdateAgent?.(v); return; }
    const p = SESSION_PROVIDERS.find((x) => PROVIDERS[x].backend.login.action === action);
    if (p) onProviderLogin?.(v, p);
  }, [handleBootstrap, onRefreshAgent, onUpdateAgent, onProviderLogin]);

  // Follow HubPanel's live vpsList for the RUNTIME fields only — the set is
  // DERIVED from the provider registry (`pickVpsRuntimeFields`, §14.52): the
  // hand-listed 11 keys missed every cursor column (R3 F4). CRUD fields
  // (name/ip/folder/position) stay owned by the modal's local state — a live
  // event must never clobber an in-flight edit or drag.
  useEffect(() => {
    if (!liveVps) return;
    setVpsList((prev) => {
      let changed = false;
      const next = prev.map((v) => {
        const live = liveVps.find((x) => x.id === v.id);
        if (!live) return v;
        const patch = pickVpsRuntimeFields(live as unknown as Record<string, unknown>);
        const cur = v as unknown as Record<string, unknown>;
        if (Object.entries(patch).every(([k, value]) => cur[k] === value)) return v;
        changed = true;
        return { ...v, ...patch } as Vps;
      });
      return changed ? next : prev;
    });
  }, [liveVps]);

  function notify(nextVps?: Vps[], nextFolders?: VpsFolder[], nextPaths?: VpsPath[]) {
    onChange?.({
      vps: nextVps ?? vpsList,
      folders: nextFolders ?? folders,
      paths: nextPaths ?? paths,
    });
  }

  // ─── Sorted folders & grouped VPSes ──────────────────────
  // "Default last" rule: the 'default' folder (Unfiled) is always at the
  // very bottom, regardless of its stored `position`. The rest is sorted
  // by increasing position. This rule is applied on the UI side but also
  // maintained on the API side (createVpsFolder pushes default to max+1
  // after each insertion).
  const sortedFolders = useMemo(() => {
    return [...folders].sort((a, b) => {
      if (a.id === DEFAULT_FOLDER_ID) return 1;
      if (b.id === DEFAULT_FOLDER_ID) return -1;
      return a.position - b.position;
    });
  }, [folders]);
  // Draggable folders (= all except 'default')
  const draggableFolders = useMemo(
    () => sortedFolders.filter((f) => f.id !== DEFAULT_FOLDER_ID),
    [sortedFolders],
  );
  const defaultFolder = useMemo(
    () => sortedFolders.find((f) => f.id === DEFAULT_FOLDER_ID) ?? null,
    [sortedFolders],
  );
  const vpsByFolder = useMemo(() => {
    const m = new Map<string, Vps[]>();
    for (const v of vpsList) {
      const arr = m.get(v.folderId) ?? [];
      arr.push(v);
      m.set(v.folderId, arr);
    }
    for (const arr of m.values()) arr.sort((a, b) => a.position - b.position);
    return m;
  }, [vpsList]);

  // ─── Search view ─────────────────────────────────────
  // `vpsByFolder` stays the FULL truth (drag-and-drop positions are computed
  // from it); only the RENDERED lists are filtered. DnD is disabled while a
  // query is active — a drop index read off a filtered list would reorder the
  // wrong neighbours.
  const shownVpsByFolder = useMemo(() => {
    if (!search.active) return vpsByFolder;
    const m = new Map<string, Vps[]>();
    for (const [folderId, arr] of vpsByFolder) {
      m.set(folderId, arr.filter((v) => search.match(v).ok));
    }
    return m;
  }, [vpsByFolder, search]);
  const shownCount = useMemo(() => {
    let n = 0;
    for (const arr of shownVpsByFolder.values()) n += arr.length;
    return n;
  }, [shownVpsByFolder]);
  const hasVps = (folderId: string) => (shownVpsByFolder.get(folderId)?.length ?? 0) > 0;
  // While searching, empty folders are noise → only folders with a hit show.
  const shownDraggableFolders = useMemo(
    () => (search.active ? draggableFolders.filter((f) => hasVps(f.id)) : draggableFolders),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draggableFolders, search, shownVpsByFolder],
  );
  const showDefaultFolder = !!defaultFolder && (!search.active || hasVps(defaultFolder.id));

  // ─── VPS CRUD ────────────────────────────────────────
  const [vpsForm, setVpsForm] = useState({ name: '', ip: '', sshUser: 'root', sshPort: '22', defaultPath: '', folderId: DEFAULT_FOLDER_ID });
  async function addVps() {
    setErr(null);
    if (!vpsForm.name.trim() || !vpsForm.ip.trim() || !vpsForm.sshUser.trim()) {
      setErr('name, ip and user required');
      return;
    }
    try {
      const row = await api.createVps({
        name: vpsForm.name.trim(),
        ip: vpsForm.ip.trim(),
        sshUser: vpsForm.sshUser.trim(),
        sshPort: Number(vpsForm.sshPort) || 22,
        defaultPath: vpsForm.defaultPath.trim() || null,
        folderId: vpsForm.folderId || DEFAULT_FOLDER_ID,
      });
      const next = [...vpsList, row];
      setVpsList(next);
      notify(next);
      setVpsForm({ name: '', ip: '', sshUser: 'root', sshPort: '22', defaultPath: '', folderId: vpsForm.folderId });
      setAddVpsOpen(false);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  // This hub's own computer (§14.139): add it, or stop reaching it over SSH.
  const [localMachine, setLocalMachine] = useState<LocalMachineInfo | null>(null);
  const refreshLocalMachine = useCallback(() => {
    api.getLocalMachine().then(setLocalMachine).catch(() => { /* no button, SSH works */ });
  }, []);
  useEffect(refreshLocalMachine, [refreshLocalMachine]);
  async function addThisComputer() {
    setErr(null);
    try {
      const row = await api.createVps({ name: 'This computer', transport: 'local' });
      const next = [...vpsList, row];
      setVpsList(next);
      notify(next);
      refreshLocalMachine();
      handleBootstrap(row);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  async function setTransport(id: string, transport: 'ssh' | 'local') {
    setErr(null);
    try {
      const updated = await api.updateVps(id, { transport });
      const next = vpsList.map((v) => (v.id === id ? { ...v, transport: updated.transport } : v));
      setVpsList(next);
      notify(next);
      refreshLocalMachine();
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  async function renameVps(id: string, name: string): Promise<boolean> {
    setErr(null);
    try {
      const updated = await api.updateVps(id, { name });
      const next = vpsList.map((v) => (v.id === id ? { ...v, name: updated.name } : v));
      setVpsList(next); notify(next);
      return true;
    } catch (e: any) { setErr(e?.message ?? String(e)); return false; }
  }
  async function deleteVps(id: string, name: string) {
    if (!await askConfirm({ title: 'Delete machine', body: <><b>{name}</b>, its paths and its sessions are removed from Charon.</>, confirmLabel: 'Delete' })) return;
    try {
      await api.deleteVps(id);
      const nextVps = vpsList.filter((v) => v.id !== id);
      const nextPaths = paths.filter((p) => p.vpsId !== id);
      setVpsList(nextVps); setPaths(nextPaths);
      notify(nextVps, undefined, nextPaths);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }

  // ─── Folders CRUD ────────────────────────────────────
  async function addFolder() {
    setErr(null);
    const name = newFolderName.trim();
    if (!name) { setErr('A name is required'); return; }
    try {
      const row = await api.createVpsFolder({ name });
      const next = [...folders, row];
      setFolders(next);
      notify(undefined, next);
      setNewFolderName('');
      setAddFolderOpen(false);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  async function renameFolder(id: string, name: string): Promise<boolean> {
    try {
      const updated = await api.updateVpsFolder(id, { name });
      const next = folders.map((f) => f.id === id ? updated : f);
      setFolders(next); notify(undefined, next);
      return true;
    } catch (e: any) { setErr(e?.message ?? String(e)); return false; }
  }
  async function deleteFolder(id: string, name: string) {
    if (id === DEFAULT_FOLDER_ID) { setErr('The default folder cannot be deleted'); return; }
    const inside = vpsByFolder.get(id) ?? [];
    if (!await askConfirm({
      title: 'Delete folder', confirmLabel: 'Delete',
      body: <><b>{name}</b>{inside.length > 0 && `: its ${inside.length} machine${inside.length === 1 ? ' moves' : 's move'} to “No folder”.`}</>,
    })) return;
    try {
      await api.deleteVpsFolder(id);
      const nextFolders = folders.filter((f) => f.id !== id);
      // Local side: move the VPSes to the default folder (positions at the end)
      let movedVps = vpsList;
      if (inside.length > 0) {
        const existing = vpsByFolder.get(DEFAULT_FOLDER_ID) ?? [];
        let nextPos = existing.length;
        const movedIds = new Set(inside.map((v) => v.id));
        movedVps = vpsList.map((v) => movedIds.has(v.id)
          ? { ...v, folderId: DEFAULT_FOLDER_ID, position: nextPos++ }
          : v,
        );
      }
      setFolders(nextFolders); setVpsList(movedVps);
      notify(movedVps, nextFolders);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }

  // ─── Paths CRUD ──────────────────────────────────────
  // The new-session rule (`create`): the folder must exist or miss only its
  // last component, which the VPS then creates; the row keeps the resolved
  // path. A refusal stays on the form, under the input.
  async function addPath(vpsId: string) {
    const form = pathInputs[vpsId] ?? EMPTY_PATH_FORM;
    if (form.busy) return;
    if (!form.path.trim()) { patchPathForm(vpsId, { error: 'enter a path' }); return; }
    patchPathForm(vpsId, { busy: true, error: null });
    try {
      const row = await api.createVpsPath({
        vpsId, path: form.path.trim(), label: form.label.trim() || null, create: true,
      });
      const cur = pathsRef.current;   // the list as it is NOW, after the ssh check
      const next = cur.some((p) => p.id === row.id)
        ? cur.map((p) => (p.id === row.id ? row : p))
        : [...cur, row];
      setPaths(next); notify(undefined, undefined, next);
      setPathInputs((prev) => ({ ...prev, [vpsId]: EMPTY_PATH_FORM }));
    } catch (e: any) {
      patchPathForm(vpsId, { busy: false, error: e?.message ?? String(e) });
    }
  }
  // Full order of one VPS's paths (§14.80), optimistic: a refusal puts the
  // previous order back.
  async function reorderPaths(vpsId: string, ids: number[]) {
    const before = paths;
    const rank = new Map(ids.map((id, i) => [id, i]));
    const next = paths.map((p) => (p.vpsId === vpsId && rank.has(p.id) ? { ...p, position: rank.get(p.id)! } : p));
    setPaths(next); notify(undefined, undefined, next);
    try {
      const rows = await api.reorderVpsPaths(vpsId, ids);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const merged = pathsRef.current.map((p) => byId.get(p.id) ?? p);
      setPaths(merged); notify(undefined, undefined, merged);
    } catch (e: any) {
      setPaths(before); notify(undefined, undefined, before);
      setErr(e?.message ?? String(e));
    }
  }
  async function deletePath(id: number) {
    try {
      await api.deleteVpsPath(id);
      const next = paths.filter((p) => p.id !== id);
      setPaths(next); notify(undefined, undefined, next);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  async function updatePathLabel(id: number, label: string) {
    try {
      const updated = await api.updateVpsPath(id, { label: label.trim() || null });
      const next = paths.map((p) => (p.id === id ? updated : p));
      setPaths(next); notify(undefined, undefined, next);
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  function patchPathForm(vpsId: string, patch: Partial<PathForm>) {
    setPathInputs((prev) => ({ ...prev, [vpsId]: { ...(prev[vpsId] ?? EMPTY_PATH_FORM), ...patch } }));
  }
  function setPathInput(vpsId: string, field: 'path' | 'label', value: string) {
    patchPathForm(vpsId, { [field]: value, error: null });
  }

  // ─── Move a VPS to another folder (via select) ──────────────────────
  // Called by the `<select>` in each VPS card. The logic is the same as
  // the drag-end "drop on folder body": we remove the VPS from its
  // current folder and append it to the end of the new folder. Optimistic
  // on the state side, followed by an atomic POST.
  const moveVpsToFolder = useCallback((vpsId: string, newFolderId: string) => {
    const moved = vpsList.find((v) => v.id === vpsId);
    if (!moved) return;
    if (moved.folderId === newFolderId) return;

    const groups = new Map<string, Vps[]>();
    for (const f of sortedFolders) {
      groups.set(f.id, [...(vpsByFolder.get(f.id) ?? []).filter((v) => v.id !== vpsId)]);
    }
    if (!groups.has(newFolderId)) groups.set(newFolderId, []);
    groups.get(newFolderId)!.push({ ...moved, folderId: newFolderId });

    const flat: Vps[] = [];
    for (const f of sortedFolders) {
      const arr = groups.get(f.id) ?? [];
      for (let i = 0; i < arr.length; i++) flat.push({ ...arr[i], position: i });
    }
    // VPSes in unknown folders (orphans): we leave them as-is.
    const known = new Set(sortedFolders.map((f) => f.id));
    for (const v of vpsList) {
      if (!known.has(v.folderId) && v.id !== vpsId) flat.push(v);
    }
    setVpsList(flat);
    persistLayout(sortedFolders, flat);
  }, [vpsList, sortedFolders, vpsByFolder]); // eslint-disable-line

  // ─── Persisting a re-layout (drag-end) ───────────────
  // Builds the complete state (positions of all folders + folderId/position
  // of all VPSes) from the local React state, then sends it via POST.
  const persistLayout = useCallback(async (
    nextFolders: VpsFolder[],
    nextVps: Vps[],
  ) => {
    try {
      const res = await api.applyVpsLayout({
        folders: nextFolders.map((f, idx) => ({ id: f.id, position: idx })),
        vps: nextVps.map((v) => ({ id: v.id, folderId: v.folderId, position: v.position })),
      });
      // Resync from the server (in case a VPS was created in the meantime).
      setFolders(res.folders);
      setVpsList(res.vps);
      notify(res.vps, res.folders);
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    }
  }, [notify]);

  // ─── DnD ─────────────────────────────────────────────
  const sensors = useSensors(
    useSensor(PointerSensor, {
      // Prevents a simple button click in a VPS card from triggering an
      // accidental drag — a 6px drag is required to activate.
      activationConstraint: { distance: 6 },
    }),
  );

  function handleDragStart(e: DragStartEvent) {
    setActiveDragId(String(e.active.id));
  }

  function handleDragOver(_e: DragOverEvent) {
    // No-op: we compute everything at drag-end (no cross-container live preview
    // — expensive to animate for marginal UX gain on this list).
  }

  function handleDragEnd(e: DragEndEvent) {
    setActiveDragId(null);
    // Filtered list ⇒ the visible neighbours aren't the real ones: refuse the
    // reorder rather than persisting a layout computed from a partial view.
    if (search.active) return;
    const { active, over } = e;
    if (!over) return;
    const a = decodeId(String(active.id));
    const o = decodeId(String(over.id));
    if (active.id === over.id) return;

    // 1) Folder reordering. Only the draggable folders (= non-default)
    //    participate. 'default' always stays last (rendered outside the
    //    SortableContext, so it cannot be a drop target for folder-drag).
    if (a.kind === 'folder' && o.kind === 'folder') {
      if (a.id === DEFAULT_FOLDER_ID || o.id === DEFAULT_FOLDER_ID) return;
      const oldIdx = draggableFolders.findIndex((f) => f.id === a.id);
      const newIdx = draggableFolders.findIndex((f) => f.id === o.id);
      if (oldIdx < 0 || newIdx < 0) return;
      const reordered = arrayMove(draggableFolders, oldIdx, newIdx).map((f, i) => ({ ...f, position: i }));
      // Rebuild the folders state: non-default reordered + default at the end.
      const next = defaultFolder
        ? [...reordered, { ...defaultFolder, position: reordered.length }]
        : reordered;
      setFolders(next);
      persistLayout(next, vpsList);
      return;
    }

    // 2) Reorder / move a VPS
    if (a.kind === 'vps') {
      const movedVps = vpsList.find((v) => v.id === a.id);
      if (!movedVps) return;

      // Target: either another VPS card, or a folder's zone
      let targetFolderId: string;
      let targetIndex: number;
      if (o.kind === 'vps') {
        const target = vpsList.find((v) => v.id === o.id);
        if (!target) return;
        targetFolderId = target.folderId;
        const inFolder = (vpsByFolder.get(targetFolderId) ?? []).filter((v) => v.id !== a.id);
        const idxInFolder = inFolder.findIndex((v) => v.id === o.id);
        targetIndex = idxInFolder < 0 ? inFolder.length : idxInFolder;
      } else if (o.kind === 'folder-drop' || o.kind === 'folder') {
        targetFolderId = o.id;
        const inFolder = (vpsByFolder.get(targetFolderId) ?? []).filter((v) => v.id !== a.id);
        targetIndex = inFolder.length; // append at the end
      } else {
        return;
      }

      // Rebuild all intra-folder positions starting from the current
      // groups, by removing the moved VPS and inserting it at targetIndex
      // in the target folder.
      const groups = new Map<string, Vps[]>();
      for (const f of sortedFolders) groups.set(f.id, [...(vpsByFolder.get(f.id) ?? []).filter((v) => v.id !== a.id)]);
      // In case the folder isn't in `groups` (data drift), fallback
      if (!groups.has(targetFolderId)) groups.set(targetFolderId, []);
      const tgt = groups.get(targetFolderId)!;
      const moved = { ...movedVps, folderId: targetFolderId };
      tgt.splice(Math.min(targetIndex, tgt.length), 0, moved);

      // Flatten into a new list with normalized positions
      const flat: Vps[] = [];
      for (const f of sortedFolders) {
        const arr = groups.get(f.id) ?? [];
        for (let i = 0; i < arr.length; i++) {
          flat.push({ ...arr[i], position: i });
        }
      }
      // VPS dont le folderId est inconnu (orphelins) : on les laisse comme avant
      const known = new Set(sortedFolders.map((f) => f.id));
      for (const v of vpsList) {
        if (!known.has(v.folderId) && v.id !== a.id) flat.push(v);
      }
      setVpsList(flat);
      persistLayout(sortedFolders, flat);
      return;
    }
  }

  // ─── Render ──────────────────────────────────────────
  const activeDecoded = activeDragId ? decodeId(activeDragId) : null;
  const activeVps = activeDecoded?.kind === 'vps'
    ? vpsList.find((v) => v.id === activeDecoded.id) ?? null
    : null;
  const activeFolder = activeDecoded?.kind === 'folder'
    ? folders.find((f) => f.id === activeDecoded.id) ?? null
    : null;

  const named = folders.filter((f) => f.id !== DEFAULT_FOLDER_ID).length;

  return (
    <Modal title="Machines & paths" icon={<IconServers />} size="lg" fill bodyClass="data-modal" onClose={onClose}
      sub={`${vpsList.length} machine${vpsList.length === 1 ? '' : 's'} · ${named} folder${named === 1 ? '' : 's'}`}>
        <div className="st-bar">
          <div className="st-search">
            <IconSearch />
            <input
              ref={searchRef}
              className="st-input"
              placeholder="Name, IP or project path"
              aria-label="Filter the machines"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Escape clears the filter FIRST (the frame's window-level
                // Escape sits behind this stopPropagation).
                if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); }
              }}
              autoCapitalize="off" autoCorrect="off" spellCheck={false}
            />
            {search.active && <span className="st-card-aside">{shownCount}/{vpsList.length}</span>}
            {query && (
              <button type="button" className="st-ib" title="Clear · Esc" aria-label="Clear the filter"
                onClick={() => { setQuery(''); searchRef.current?.focus(); }}><IconXLg /></button>
            )}
          </div>
          <button type="button" className="st-btn" aria-expanded={addFolderOpen}
            onClick={() => { setAddFolderOpen(!addFolderOpen); setAddVpsOpen(false); }}><IconPlus />Folder</button>
          {localMachine && !localMachine.unavailable && !localMachine.machineId && localMachine.candidates.length === 0 && (
            <button type="button" className="st-btn" onClick={() => void addThisComputer()}><IconPlus />This computer</button>
          )}
          <button type="button" className="st-btn primary" aria-expanded={addVpsOpen}
            onClick={() => { setAddVpsOpen(!addVpsOpen); setAddFolderOpen(false); }}><IconPlus />Machine</button>
        </div>

        {err && <ModalError>{err}</ModalError>}

        {addFolderOpen && (
          <section className="st-card data-add">
            <div className="st-bar">
              <input
                className="st-input"
                placeholder="Folder name"
                aria-label="Folder name"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addFolder(); else if (e.key === 'Escape') { e.stopPropagation(); setAddFolderOpen(false); } }}
                autoFocus
              />
              <button type="button" className="st-btn" onClick={() => setAddFolderOpen(false)}>Cancel</button>
              <button type="button" className="st-btn primary" onClick={addFolder} disabled={!newFolderName.trim()}>Create</button>
            </div>
          </section>
        )}

        {addVpsOpen && (
          <section className="st-card data-add">
            <div className="st-cols">
              <label className="st-field"><span>Name</span>
                <input className="st-input" value={vpsForm.name} onChange={(e) => setVpsForm({ ...vpsForm, name: e.target.value })} autoFocus /></label>
              <label className="st-field"><span>IP or hostname</span>
                <input className="st-input st-mono" value={vpsForm.ip} onChange={(e) => setVpsForm({ ...vpsForm, ip: e.target.value })} /></label>
              <label className="st-field"><span>SSH user</span>
                <input className="st-input st-mono" value={vpsForm.sshUser} onChange={(e) => setVpsForm({ ...vpsForm, sshUser: e.target.value })} /></label>
              <label className="st-field"><span>Port</span>
                <input className="st-input st-mono" value={vpsForm.sshPort} onChange={(e) => setVpsForm({ ...vpsForm, sshPort: e.target.value })} inputMode="numeric" /></label>
              <label className="st-field"><span>Default path <small>optional</small></span>
                <input className="st-input st-mono" value={vpsForm.defaultPath} onChange={(e) => setVpsForm({ ...vpsForm, defaultPath: e.target.value })} /></label>
              <label className="st-field"><span>Folder</span>
                <PickerControl value={vpsForm.folderId} onValueChange={(nextValue) => setVpsForm({ ...vpsForm, folderId: nextValue })}>
                  {sortedFolders.map((f) => (
                    <option key={f.id} value={f.id}>{f.name}</option>
                  ))}
                </PickerControl></label>
            </div>
            <div className="st-bar data-add-foot">
              <button type="button" className="st-btn" onClick={() => setAddVpsOpen(false)}>Cancel</button>
              <button type="button" className="st-btn primary" onClick={addVps}>Create</button>
            </div>
          </section>
        )}

        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
        >
          <div className="data-folder-list">
            {sortedFolders.length === 0 && (
              <div className="data-empty">no folders — click on « + folder » to start</div>
            )}
            {search.active && shownCount === 0 && (
              <p className="am-empty">No machine matches “{query.trim()}”</p>
            )}
            {/* Draggable folders: reorderable among themselves via DnD */}
            <SortableContext
              items={shownDraggableFolders.map((f) => folderDragId(f.id))}
              strategy={verticalListSortingStrategy}
            >
              {shownDraggableFolders.map((folder) => (
                <SortableFolder
                  key={folder.id}
                  folder={folder}
                  vps={shownVpsByFolder.get(folder.id) ?? []}
                  totalVps={(vpsByFolder.get(folder.id) ?? []).length}
                  dragDisabled={search.active}
                  allFolders={sortedFolders}
                  paths={paths}
                  pathInputs={pathInputs}
                  collapsed={!search.active && collapsedFolders.has(folder.id)}
                  onToggleCollapsed={() => toggleFolderCollapsed(folder.id)}
                  onRename={(name) => renameFolder(folder.id, name)}
                  onDelete={() => deleteFolder(folder.id, folder.name)}
                  onFixVps={handleFix}
                  healthOpts={{ builtAgentVersion, staleness, refreshingIds: refreshingAgentVpsIds, updatingIds: updatingAgentVpsIds }}
                  onLogin={(v) => onProviderLogin?.(v, 'claude')}
                  onSettingScope={(v) => onEditSettingScope?.(v)}
                  localCandidates={localMachine?.candidates}
                  onTransport={(id, t) => void setTransport(id, t)}
                  onDeleteVps={(id, name) => deleteVps(id, name)}
                  onRenameVps={renameVps}
                  onChangeVpsFolder={(vpsId, newFolderId) => moveVpsToFolder(vpsId, newFolderId)}
                  onAddPath={(vpsId) => addPath(vpsId)}
                  onDeletePath={(id) => deletePath(id)}
                  onUpdatePathLabel={(id, label) => updatePathLabel(id, label)}
                  onSetPathInput={setPathInput}
                  onReorderPaths={reorderPaths}
                />
              ))}
            </SortableContext>
            {/* 'default' folder: rendered outside the SortableContext so
                non-draggable as a folder. But its zone (droppable) still
                accepts VPSes dragged into it, and its VPS content remains
                sortable intra-folder. */}
            {defaultFolder && showDefaultFolder && (
              <StaticFolder
                folder={defaultFolder}
                vps={shownVpsByFolder.get(defaultFolder.id) ?? []}
                totalVps={(vpsByFolder.get(defaultFolder.id) ?? []).length}
                dragDisabled={search.active}
                allFolders={sortedFolders}
                paths={paths}
                pathInputs={pathInputs}
                collapsed={!search.active && collapsedFolders.has(defaultFolder.id)}
                onToggleCollapsed={() => toggleFolderCollapsed(defaultFolder.id)}
                onFixVps={handleFix}
                healthOpts={{ builtAgentVersion, staleness, refreshingIds: refreshingAgentVpsIds, updatingIds: updatingAgentVpsIds }}
                onLogin={(v) => onProviderLogin?.(v, 'claude')}
                onSettingScope={(v) => onEditSettingScope?.(v)}
                  localCandidates={localMachine?.candidates}
                  onTransport={(id, t) => void setTransport(id, t)}
                onDeleteVps={(id, name) => deleteVps(id, name)}
                onRenameVps={renameVps}
                onChangeVpsFolder={(vpsId, newFolderId) => moveVpsToFolder(vpsId, newFolderId)}
                onAddPath={(vpsId) => addPath(vpsId)}
                onDeletePath={(id) => deletePath(id)}
                onUpdatePathLabel={(id, label) => updatePathLabel(id, label)}
                onSetPathInput={setPathInput}
                onReorderPaths={reorderPaths}
              />
            )}
          </div>
          <DragOverlay>
            {activeVps ? (
              <div className="dv-card-drag-overlay">
                <b className="dv-name">{activeVps.name}</b>
                <span className="dv-host">{machineAddress(activeVps)}</span>
              </div>
            ) : activeFolder ? (
              <div className="dv-card-drag-overlay"><IconFolder /><b>{activeFolder.name}</b></div>
            ) : null}
          </DragOverlay>
        </DndContext>
    </Modal>
  );
}

// ─────────────────────────────────────────────────────────────
// SortableFolder : un dossier draggable qui contient une liste de VPS
// draggables. La zone "droppable folder" capture les drops de VPS qui
// tombent sur le header / l'espace vide du dossier (pas sur une carte VPS).
// ─────────────────────────────────────────────────────────────
function SortableFolder({
  folder, vps, totalVps, dragDisabled, allFolders, paths, pathInputs, collapsed, onToggleCollapsed,
  onRename, onDelete,
  onFixVps, healthOpts, onLogin, onSettingScope, localCandidates, onTransport, onDeleteVps, onRenameVps, onChangeVpsFolder,
  onAddPath, onDeletePath, onUpdatePathLabel, onSetPathInput, onReorderPaths,
}: {
  folder: VpsFolder;
  vps: Vps[];
  /** Unfiltered size, to render "shown/total" while a search is active. */
  totalVps: number;
  dragDisabled: boolean;
  allFolders: VpsFolder[];
  paths: VpsPath[];
  pathInputs: Record<string, PathForm>;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onRename: (name: string) => Promise<boolean>;
  onDelete: () => void;
  onFixVps: (v: Vps, action: VpsFixAction) => void;
  healthOpts: HealthOpts;
  onLogin: (v: Vps) => void;
  onSettingScope: (v: Vps) => void;
  /** SSH machines that look like the hub's own computer (§14.139). */
  localCandidates?: string[];
  onTransport: (id: string, transport: 'ssh' | 'local') => void;
  onDeleteVps: (id: string, name: string) => void;
  onRenameVps: (id: string, name: string) => Promise<boolean>;
  onChangeVpsFolder: (vpsId: string, newFolderId: string) => void;
  onAddPath: (vpsId: string) => void;
  onDeletePath: (id: number) => void;
  onUpdatePathLabel: (id: number, label: string) => void;
  onSetPathInput: (vpsId: string, field: 'path' | 'label', value: string) => void;
  onReorderPaths: (vpsId: string, ids: number[]) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
    setDroppableNodeRef,
  } = useSortableWithDroppable(folder.id, dragDisabled);

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <section
      ref={setNodeRef}
      style={style}
      className={`st-card data-folder${isDragging ? ' is-dragging' : ''}`}
      {...attributes}
    >
      <header className="st-card-h is-bar">
        {dragDisabled
          ? <span className="data-grip is-off" title="Clear the filter to reorder"><IconGrip /></span>
          : <span className="data-grip" {...listeners} title="Drag to reorder"><IconGrip /></span>}
        <Caret collapsed={collapsed} onToggle={onToggleCollapsed} what="folder" />
        <span className="st-card-title"><IconFolder /></span>
        <RenameInput className="data-name" initial={folder.name} onSubmit={onRename} ariaLabel="folder name" title="Rename" />
        <span className="st-card-aside">
          {vps.length === totalVps ? totalVps : `${vps.length}/${totalVps}`} machine{totalVps === 1 ? '' : 's'}
        </span>
        {folder.id !== DEFAULT_FOLDER_ID && (
          <button type="button" className="st-ib danger" onClick={onDelete} title="Delete this folder" aria-label="Delete this folder"><IconTrash /></button>
        )}
      </header>
      {!collapsed && (
        <div ref={setDroppableNodeRef} className="data-folder-body">
          <SortableContext
            items={vps.map((v) => vpsDragId(v.id))}
            strategy={verticalListSortingStrategy}
          >
            {vps.length === 0 && (
              <p className="data-empty">Empty: drag a machine here</p>
            )}
            {vps.map((v) => (
              <SortableVpsCard
                key={v.id}
                v={v}
                dragDisabled={dragDisabled}
                allFolders={allFolders}
                paths={paths}
                pathInput={pathInputs[v.id] ?? EMPTY_PATH_FORM}
                onFix={(action) => onFixVps(v, action)}
                healthOpts={healthOpts}
                onLogin={() => onLogin(v)}
                onSettingScope={() => onSettingScope(v)}
                canGoLocal={localCandidates?.includes(v.id) ?? false}
                onTransport={(t) => onTransport(v.id, t)}
                onDelete={() => onDeleteVps(v.id, v.name)}
                onRename={(name) => onRenameVps(v.id, name)}
                onChangeFolder={(newFolderId) => onChangeVpsFolder(v.id, newFolderId)}
                onAddPath={() => onAddPath(v.id)}
                onDeletePath={onDeletePath}
                onUpdatePathLabel={onUpdatePathLabel}
                onSetPathInput={(field, value) => onSetPathInput(v.id, field, value)}
                onReorderPaths={(ids) => onReorderPaths(v.id, ids)}
              />
            ))}
          </SortableContext>
        </div>
      )}
    </section>
  );
}

// Utility hook: combines useSortable (to reorder folders among themselves)
// with a separate useDroppable on the folder body (to accept VPSes
// dropped on the folder's empty space). The two refs are applied to
// different DOM nodes (section for the sortable, body for the droppable).
function useSortableWithDroppable(folderId: string, disabled = false) {
  const sortable = useSortable({ id: folderDragId(folderId), disabled });
  const droppable = useDroppable({ id: folderDropZoneId(folderId), disabled });
  return { ...sortable, setDroppableNodeRef: droppable.setNodeRef };
}

/** Folds a folder or a machine to its one line. */
function Caret({ collapsed, onToggle, what }: { collapsed: boolean; onToggle: () => void; what: string }) {
  return (
    <button type="button" className={`data-caret${collapsed ? ' is-closed' : ''}`} onClick={onToggle}
      onPointerDown={(e) => e.stopPropagation()} aria-expanded={!collapsed}
      title={collapsed ? 'Unfold' : 'Fold'} aria-label={`${collapsed ? 'Unfold' : 'Fold'} this ${what}`}><IconChevronDown /></button>
  );
}

// A name edited in place: Enter or leaving the field commits, Escape reverts.
// A refused rename falls back to the saved name, so the field never shows a
// name that isn't the real one.
function RenameInput({ className, initial, onSubmit, title, ariaLabel, maxLength }: {
  className: string;
  initial: string;
  onSubmit: (name: string) => Promise<boolean>;
  title?: string;
  ariaLabel: string;
  maxLength?: number;
}) {
  const [val, setVal] = useState(initial);
  useEffect(() => { setVal(initial); }, [initial]);
  // Escape leaves the field too, and that blur still sees the abandoned text.
  const cancelled = useRef(false);
  return (
    <input
      className={className}
      value={val}
      title={title}
      aria-label={ariaLabel}
      maxLength={maxLength}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => setVal(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          // Only revert: the modal's window-level Escape would close it too.
          e.stopPropagation();
          cancelled.current = true;
          e.currentTarget.blur();
        }
      }}
      onBlur={() => {
        const discard = cancelled.current;
        cancelled.current = false;
        const trimmed = val.trim();
        if (discard || !trimmed || trimmed === initial) { setVal(initial); return; }
        setVal(trimmed);
        void onSubmit(trimmed).then((ok) => { if (!ok) setVal(initial); });
      }}
      onPointerDown={(e) => e.stopPropagation()}
    />
  );
}

// ─────────────────────────────────────────────────────────────
// StaticFolder: non-draggable variant of SortableFolder, used for the
// 'default' folder which is locked in last position. No drag handle, no
// delete button. The body remains droppable so VPSes can be dropped into
// it, and the internal SortableContext allows reordering the VPSes that
// live there.
// ─────────────────────────────────────────────────────────────
function StaticFolder({
  folder, vps, totalVps, dragDisabled, allFolders, paths, pathInputs, collapsed, onToggleCollapsed,
  onFixVps, healthOpts, onLogin, onSettingScope, localCandidates, onTransport, onDeleteVps, onRenameVps, onChangeVpsFolder,
  onAddPath, onDeletePath, onUpdatePathLabel, onSetPathInput, onReorderPaths,
}: {
  folder: VpsFolder;
  vps: Vps[];
  totalVps: number;
  dragDisabled: boolean;
  allFolders: VpsFolder[];
  paths: VpsPath[];
  pathInputs: Record<string, PathForm>;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onFixVps: (v: Vps, action: VpsFixAction) => void;
  healthOpts: HealthOpts;
  onLogin: (v: Vps) => void;
  onSettingScope: (v: Vps) => void;
  /** SSH machines that look like the hub's own computer (§14.139). */
  localCandidates?: string[];
  onTransport: (id: string, transport: 'ssh' | 'local') => void;
  onDeleteVps: (id: string, name: string) => void;
  onRenameVps: (id: string, name: string) => Promise<boolean>;
  onChangeVpsFolder: (vpsId: string, newFolderId: string) => void;
  onAddPath: (vpsId: string) => void;
  onDeletePath: (id: number) => void;
  onUpdatePathLabel: (id: number, label: string) => void;
  onSetPathInput: (vpsId: string, field: 'path' | 'label', value: string) => void;
  onReorderPaths: (vpsId: string, ids: number[]) => void;
}) {
  // The body is droppable so we can drop VPSes into it at drag-end.
  const { setNodeRef: setBodyRef } = useDroppable({ id: folderDropZoneId(folder.id), disabled: dragDisabled });
  return (
    <section className="st-card data-folder">
      <header className="st-card-h is-bar">
        {/* No grip here: this folder is locked in last position. */}
        <Caret collapsed={collapsed} onToggle={onToggleCollapsed} what="folder" />
        <span className="st-card-title"><IconFolder />{folder.name}</span>
        <span className="st-gap" />
        <span className="st-card-aside">
          {vps.length === totalVps ? totalVps : `${vps.length}/${totalVps}`} machine{totalVps === 1 ? '' : 's'}
        </span>
      </header>
      {!collapsed && (
      <div ref={setBodyRef} className="data-folder-body">
        <SortableContext
          items={vps.map((v) => vpsDragId(v.id))}
          strategy={verticalListSortingStrategy}
        >
          {vps.length === 0 && (
            <p className="data-empty">Empty: drag a machine here</p>
          )}
          {vps.map((v) => (
            <SortableVpsCard
              key={v.id}
              v={v}
              dragDisabled={dragDisabled}
              allFolders={allFolders}
              paths={paths}
              pathInput={pathInputs[v.id] ?? EMPTY_PATH_FORM}
              onFix={(action) => onFixVps(v, action)}
              healthOpts={healthOpts}
              onLogin={() => onLogin(v)}
              onSettingScope={() => onSettingScope(v)}
              canGoLocal={localCandidates?.includes(v.id) ?? false}
              onTransport={(t) => onTransport(v.id, t)}
              onDelete={() => onDeleteVps(v.id, v.name)}
              onRename={(name) => onRenameVps(v.id, name)}
              onChangeFolder={(newFolderId) => onChangeVpsFolder(v.id, newFolderId)}
              onAddPath={() => onAddPath(v.id)}
              onDeletePath={onDeletePath}
              onUpdatePathLabel={onUpdatePathLabel}
              onSetPathInput={(field, value) => onSetPathInput(v.id, field, value)}
              onReorderPaths={(ids) => onReorderPaths(v.id, ids)}
            />
          ))}
        </SortableContext>
      </div>
      )}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────
/** What adding this path will do, as the new-session wizard says it: nothing
 *  to say when the folder exists, "created" when only its last component is
 *  missing, else why it cannot be used. Read-only check, debounced. */
function usePathPreview(vpsId: string, path: string): { err: boolean; text: string } | null {
  const typed = path.trim();
  const key = `${vpsId}:${typed}`;
  const [result, setResult] = useState<{ key: string; value: { err: boolean; text: string } | null } | null>(null);
  useEffect(() => {
    if (!typed) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api.checkSessionPath(vpsId, typed)
        .then((r) => {
          if (cancelled) return;
          setResult({ key, value: !r.ok ? { err: true, text: r.error }
            : r.exists ? null : { err: false, text: 'This folder will be created.' } });
        })
        .catch(() => { if (!cancelled) setResult({ key, value: { err: true, text: 'The folder could not be checked on the machine.' } }); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [vpsId, typed, key]);
  return typed && result?.key === key ? result.value : null;
}

// SortableVpsCard: a draggable VPS card. The drag is triggered by the
// handle (⋮⋮) so the inputs/buttons remain clickable without risk of
// misinterpretation.
// ─────────────────────────────────────────────────────────────
function SortableVpsCard({
  v, dragDisabled, allFolders, paths, pathInput,
  onFix, healthOpts, onLogin, onSettingScope, canGoLocal, onTransport, onDelete, onRename, onChangeFolder,
  onAddPath, onDeletePath, onUpdatePathLabel, onSetPathInput, onReorderPaths,
}: {
  v: Vps;
  dragDisabled: boolean;
  allFolders: VpsFolder[];
  paths: VpsPath[];
  pathInput: PathForm;
  onFix: (action: VpsFixAction) => void;
  healthOpts: HealthOpts;
  onLogin: () => void;
  onSettingScope: () => void;
  canGoLocal: boolean;
  onTransport: (transport: 'ssh' | 'local') => void;
  onDelete: () => void;
  onRename: (name: string) => Promise<boolean>;
  onChangeFolder: (newFolderId: string) => void;
  onAddPath: () => void;
  onDeletePath: (id: number) => void;
  onUpdatePathLabel: (id: number, label: string) => void;
  onSetPathInput: (field: 'path' | 'label', value: string) => void;
  onReorderPaths: (ids: number[]) => void;
}) {
  const {
    attributes, listeners, setNodeRef, transform, transition, isDragging,
  } = useSortable({ id: vpsDragId(v.id), disabled: dragDisabled });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };
  // Collapse the card to just its header (hide the paths list). Local UI
  // state — stays draggable while collapsed (the handle remains).
  const [collapsed, setCollapsed] = useState(false);
  const status = (v as any).agentStatus ?? 'unknown';
  const vpsPathsRows = paths.filter((p) => p.vpsId === v.id).sort(compareVpsPaths);
  // Paths reorder by drag (HTML5, beside the cards' dnd-kit handle): the row
  // drags, its label input selects text (`onPointerDownCapture` below).
  const pathDnd = useReorder(vpsPathsRows.map((p) => String(p.id)),
    (ordered) => onReorderPaths(ordered.map(Number)), { axis: 'y' });
  const pathsMovable = vpsPathsRows.length > 1;
  const preview = usePathPreview(v.id, pathInput.path);
  // Full 4-axis health (ssh / agent / claude / codex) — replaces the old
  // single "agent ok/missing/error" badge which couldn't say WHY a VPS was
  // unusable. Each broken chip carries its OWN fix button right next to it
  // (problem → fix pairing). The permanent "login" button in dv-actions
  // stays for re-login/account-switch while everything is green.
  const health = diagnoseVps(v, {
    builtAgentVersion: healthOpts.builtAgentVersion,
    ...healthOpts.staleness,
  });
  const busy = {
    refresh: !!healthOpts.refreshingIds?.has(v.id),
    update: !!healthOpts.updatingIds?.has(v.id),
  };

  return (
    <section ref={setNodeRef} style={style} className={`data-vps${isDragging ? ' is-dragging' : ''}`} {...attributes}>
      <header className="data-vps-head">
        {dragDisabled
          ? <span className="data-grip is-off" title="Clear the filter to drag"><IconGrip /></span>
          : <span className="data-grip" {...listeners} title="Drag to reorder or to another folder"><IconGrip /></span>}
        <Caret collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} what="machine" />
        <RenameInput
          className="data-name"
          initial={v.name}
          onSubmit={onRename}
          title="Rename"
          ariaLabel="machine name"
          maxLength={120}
        />
        <span className="dv-host">{machineAddress(v)}</span>
        <div className="dv-actions">
          <PickerControl
            className="is-sm"
            value={v.folderId}
            onValueChange={(nextValue) => onChangeFolder(nextValue)}
            onPointerDown={(e) => e.stopPropagation()}
            title="Folder"
          >
            {allFolders.map((f) => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </PickerControl>
          <button type="button" className="st-btn sm" onClick={onLogin} title={PROVIDERS.claude.backend.login.title}>Sign in</button>
          {/* The scope chosen when the agent was installed (§14.100). A fresh
              box has no ~/.claude/settings.json yet, so that choice was a
              policy taken blind — it has to stay changeable here. */}
          <button
            type="button"
            className="st-btn sm"
            onClick={onSettingScope}
            title={providerText.settingScopeTitle(v.claudeSettingSources)}
          >Settings scope</button>
          {canGoLocal && (
            <button type="button" className="st-btn sm" onClick={() => onTransport('local')}
              title={'Charon runs on this computer\nSame agent, sessions and shells, reached without SSH'}
            >Use without SSH</button>
          )}
          {isLocalMachine(v) && v.ip !== 'localhost' && (
            <button type="button" className="st-btn sm" onClick={() => onTransport('ssh')} title={`Back to ${v.sshUser}@${v.ip}`}>Use SSH</button>
          )}
          <button type="button" className="st-ib danger" onClick={onDelete} title="Delete this machine" aria-label="Delete this machine"><IconTrash /></button>
        </div>
        {/* Health chips: one per layer, hover for the why; each broken chip is
            followed by ITS repair button (install / start / update / retry /
            claude login / codex login). */}
        <div className="dv-health" onPointerDown={(e) => e.stopPropagation()}>
          <VpsHealthChips health={health} onFix={onFix} busy={busy} />
        </div>
      </header>
      {!collapsed && (
      <div className="data-vps-paths">
        {vpsPathsRows.length === 0 && (
          <p className="data-empty">No path yet</p>
        )}
        {vpsPathsRows.map((p) => (
          <div key={p.id} className={`dv-path-row${pathsMovable ? ' is-movable' : ''}`}
            {...(pathsMovable ? pathDnd.itemProps(String(p.id)) : {})}
            onPointerDownCapture={pathsMovable ? (e) => {
              e.currentTarget.draggable = !(e.target as Element).closest('input, button');
            } : undefined}
          >
            <IconFolder />
            <input
              className="dv-path-label"
              defaultValue={p.label ?? ''}
              placeholder={p.path.split('/').filter(Boolean).pop() || '(root)'}
              onBlur={(e) => {
                if ((e.target.value.trim() || null) !== (p.label ?? null)) {
                  onUpdatePathLabel(p.id, e.target.value);
                }
              }}
              onPointerDown={(e) => e.stopPropagation()}
              title="Label (empty = the folder's name)" aria-label="Path label"
            />
            <span className="dv-path-path">{p.path}</span>
            <button type="button" className="st-ib danger" onClick={() => onDeletePath(p.id)} title="Remove this path" aria-label="Remove this path"><IconXLg /></button>
          </div>
        ))}
        <div className="dv-path-row is-add">
          <IconPlus />
          <input
            className="dv-path-label"
            placeholder="Label"
            aria-label="Label of the new path"
            value={pathInput.label}
            onChange={(e) => onSetPathInput('label', e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') onAddPath(); }}
            onPointerDown={(e) => e.stopPropagation()}
          />
          <PathInput
            className="dv-path-label st-mono"
            ariaLabel="path to add"
            vpsId={v.id}
            known={NO_KNOWN_PATHS}
            placeholder="Add a path: type / to browse"
            value={pathInput.path}
            onChange={(value) => onSetPathInput('path', value)}
            onSubmit={onAddPath}
            disabled={!!pathInput.busy}
            error={pathInput.error}
            onPointerDown={(e) => e.stopPropagation()}
          />
          <button
            type="button"
            className="st-btn sm"
            onClick={onAddPath}
            disabled={!pathInput.path.trim() || !!pathInput.busy}
          >{pathInput.busy ? '…' : 'Add'}</button>
        </div>
        {(pathInput.error || preview) && (
          <div className={`dv-add-status${pathInput.error || preview?.err ? ' is-error' : ''}`} role="status">
            {pathInput.error || preview?.text}
          </div>
        )}
      </div>
      )}
    </section>
  );
}

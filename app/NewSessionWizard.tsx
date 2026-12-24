'use client';
import Switch from './Switch';
import { codexSpeedOf, useCodexSpeeds } from './codexModelsCache';
import { SpeedRow, SwitchRow } from './EffortSwitches';
import { CLAUDE_FAST_BILLING, CLAUDE_FAST_HINT } from '@/lib/speedCosts';
import PickerControl, { PickerOption } from './PickerControl';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, sessionApi } from '@/lib/api';
import type { Vps, VpsFolder, VpsPath } from '@/lib/db/schema';
import type { ShellInfo } from '@/lib/server/shell/shellSession';
import AgentLogo from './AgentLogo';
import { useAccountProfiles } from './accountProfileStore';
import { DEFAULT_ACCOUNT_PROFILE, profileLabel, type AccountProfile } from '@/lib/accountProfiles';
import { AccountChoiceMark, AccountChoiceMenu, accountChoices, launcherTip, useAccountChoice, vpsForProfile } from './AccountChoice';
import { MODE_LABELS, providerName, providerText } from '@/lib/providerText';
import { IconFolder } from './fileIcons';
import { IconChevronRight, IconRobot, IconSearch, IconTerminal, IconTick, IconXLg } from './icons';
import Modal from './Modal';
import type {
  AgentKind, CodexSessionConfig, ProviderSessionConfig, SessionPathResponse,
} from '@/lib/types/api';
import {
  SESSION_PROVIDERS, defaultSessionMode, hasEffortAxis, providerSettingKey,
  sessionCapabilities, sessionModes, supportsSessionCapability,
  type SessionMode,
} from '@/lib/sessionCapabilities';
import { PROVIDER_CATALOGS } from './modelPickers';
import { agentAvailability, backendAvailability, backendLauncher, plainLabel, type BackendLauncher, type VpsFix, type VpsFixAction } from './vpsHealth';
import { ALL_BACKENDS_ENABLED, enabledKinds, type EnabledBackends } from './enabledBackends';
import { useSearchAutoFocus, useVpsSearch } from './vpsSearch';
import { machineAddress } from './machine';
import SettingSourcesPicker from './SettingSourcesPicker';
import EndpointModelPicker from './EndpointModelPicker';
import { useSavedEndpoints } from './savedEndpointsStore';
import { endpointModels, supportsCustomEndpoint, type CustomEndpoint } from '@/lib/customEndpoints';
import PathChooser, { knownPathName, knownPathsFor } from './PathChooser';
import {
  resolveSettingSources, safeParseSettingSources, type ClaudeSettingSource,
} from '@/lib/settingSources';

// 3-step "new session" wizard (prod). `kind` (agent vs shell) is fixed by the
// button that opened it. For agents, the BACKEND (Claude vs Codex) is either
// fixed (`agentKind` prop, from a per-VPS Claude/Codex button) or chosen in
// step 1 (the global "＋ Agent" button → VPS+backend picker).
//   1. pick a VPS (grouped by folder; for a backend-unfixed agent, each VPS
//      row exposes two buttons Claude/Codex; skipped when a VPS is passed in)
//   2. pick a path  (known paths + a custom one; "home" for shells)
//   3. name it (+ optional model/effort/mode for agents) and launch
// An agent launch whose VPS AND path are both given but whose backend is not
// (a sidebar folder's ＋, the session header's "＋ agent here") starts on ONE
// backend step: backend → folder, already ticked → name. The folder is only
// visited to change it. With `offerShell` the backend step also lists a shell,
// which turns the wizard into a shell launch on the same VPS.
type Step = 'vps' | 'backend' | 'path' | 'name';
const DEFAULT_FOLDER_ID = 'default';
const NO_ENDPOINTS: CustomEndpoint[] = [];

type Props = {
  kind: 'agent' | 'shell';
  /** The backend step also offers a shell in the same VPS and folder. Only
   *  with `initialVpsId` + `initialCwd`. */
  offerShell?: boolean;
  // Backend for agent launches. When provided the wizard skips the
  // Claude/Codex picker (per-VPS ＋ button); when absent + kind==='agent' the
  // user chooses per VPS in step 1.
  agentKind?: AgentKind;
  initialAccountProfile?: string;
  onProfileLogin?: (vps: Vps, provider: AgentKind, profile: AccountProfile) => void;
  vpsList: Vps[];
  vpsFolders: VpsFolder[];
  vpsPaths: VpsPath[];
  initialVpsId?: string;
  initialCwd?: string | null;
  onClose: () => void;
  // The whole created row, not just the id: the caller has to open its tab
  // NOW, and the session list it would look the id up in is refreshed a beat
  // later (a lookup that misses = a session created and never selected).
  onCreatedSession?: (created: { id: string; vpsId: string; cwd: string }) => void;
  onCreatedShell?: (shell: ShellInfo) => void;
  // Repair button on an unavailable VPS row (cf. app/vpsHealth.tsx). The
  // parent decides what closes the wizard (install / claude-login do; a
  // refresh or update runs in place — the row repaints via the live vpsList
  // prop + the busy sets below).
  onFix?: (v: Vps, action: VpsFixAction) => void;
  refreshingAgentVpsIds?: Set<string>;
  updatingAgentVpsIds?: Set<string>;
  /** Backends this hub offers (Settings → Claude/Codex). Only enabled ones get
   *  a row here; with both off the wizard says so and links to Settings. */
  enabledBackends?: EnabledBackends;
  /** Opens Settings on that section (the link in the "no backend" notice). */
  onOpenSettings?: (section: 'claude' | 'codex') => void;
};

export default function NewSessionWizard({
  kind: openedAs, offerShell = false, agentKind, initialAccountProfile, onProfileLogin, vpsList, vpsFolders, vpsPaths, initialVpsId, initialCwd, onClose,
  onCreatedSession, onCreatedShell,
  onFix, refreshingAgentVpsIds, updatingAgentVpsIds,
  enabledBackends = ALL_BACKENDS_ENABLED, onOpenSettings,
}: Props) {
  const hasInitialCwd = typeof initialCwd === 'string' && initialCwd.trim() !== '';
  // Fixed by the button that opened the wizard, except where the backend
  // step offers a shell: its shell row switches it, a backend row back.
  const [kind, setKind] = useState<'agent' | 'shell'>(openedAs);
  const shellOffered = offerShell && openedAs === 'agent' && !!initialVpsId && hasInitialCwd;
  // Backends this hub offers. A switch in Settings, not an availability: a
  // disabled backend is not GREYED here, it is absent — and when both are off
  // the wizard is a notice pointing at the switch instead of a picker with
  // nothing to pick. (app/enabledBackends.ts)
  const allowedKinds = enabledKinds(enabledBackends);
  const noBackend = kind === 'agent' && allowedKinds.length === 0 && !shellOffered;
  // Backend is fixed by the caller (agentKind), trivially for shells, or by
  // there being exactly one enabled backend left to choose from.
  const fixedKind: AgentKind | null = kind !== 'agent'
    ? null
    : (agentKind && allowedKinds.includes(agentKind)) ? agentKind
    : allowedKinds.length === 1 ? allowedKinds[0]
    : null;
  const backendFixed = kind !== 'agent' || fixedKind != null;
  // Where the agent runs is already decided; only WHICH agent is left.
  const showBackendStep = shellOffered || (kind === 'agent' && !!initialVpsId && hasInitialCwd && !backendFixed);
  const [selKind, setSelKind] = useState<AgentKind>(fixedKind ?? allowedKinds[0] ?? 'claude');
  // A backend switched off in another tab while this wizard is open must not
  // leave the selection pointing at it (the settings bus is live, §9).
  useEffect(() => {
    if (kind !== 'agent' || allowedKinds.length === 0 || allowedKinds.includes(selKind)) return;
    setSelKind(fixedKind ?? allowedKinds[0]);
    // allowedKinds is rebuilt every render, so the real dep is the enabled
    // FLAGS. Joined rather than listed per provider: hand-naming two of them
    // meant switching the third off in another tab left this pointing at it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, selKind, fixedKind, allowedKinds.join(',')]);
  const profiles = useAccountProfiles();
  const [selProfile, setSelProfile] = useState(initialAccountProfile ?? 'default');
  const choicesFor = (v: Vps, k: AgentKind): AccountProfile[] => accountChoices(profiles, v.id, k);
  const profileVps = (v: Vps, k: AgentKind, id = selProfile): Vps =>
    vpsForProfile(v, k, choicesFor(v, k).find((p) => p.id === id));
  // A selection made for another VPS or backend falls back to that one's
  // default rather than reaching the server as a foreign profile.
  const ownProfile = (v: Vps, k: AgentKind, id: string) =>
    choicesFor(v, k).some((p) => p.id === id) ? id : DEFAULT_ACCOUNT_PROFILE;
  // Saved custom endpoints (§14.115): a session born on one runs on its
  // credentials, so "no account signed in" stops blocking the backend — the
  // launchers open this wizard and step 3 starts it on the endpoint. One
  // account at most: several keep their own sign-in menu.
  const savedEndpoints = useSavedEndpoints(undefined, true);
  const endpointsFor = (k: AgentKind) => supportsCustomEndpoint(k) ? savedEndpoints : NO_ENDPOINTS;
  const endpointFallback = (v: Vps, k: AgentKind) => endpointsFor(k).length > 0 && choicesFor(v, k).length === 1;
  const [vpsId, setVpsId] = useState<string | null>(initialVpsId ?? null);
  const selectedProfile = profiles.find((p) => p.vpsId === (vpsId ?? '') && p.provider === selKind && p.id === selProfile);
  const [path, setPath] = useState<string | null>(hasInitialCwd ? initialCwd! : null);
  const [pathChosen, setPathChosen] = useState<boolean>(hasInitialCwd);
  const [name, setName] = useState('');
  const [custom, setCustom] = useState('');
  const [pathError, setPathError] = useState<string | null>(null);
  // Step 2's input and its autocomplete live in PathChooser (shared with the
  // explorer's "open a folder"); what a submitted path MEANS stays here.
  const [checking, setChecking] = useState(false);      // existence check on "Use"
  const [allowForce, setAllowForce] = useState(false);  // "use anyway" after a failed check
  const [pathPreview, setPathPreview] = useState<{ key: string; result: SessionPathResponse } | null>(null);
  const [step, setStep] = useState<Step>(
    !initialVpsId ? 'vps' : !hasInitialCwd ? 'path' : showBackendStep ? 'backend' : 'name');
  // The backend step was answered: the folder step, reachable from both sides
  // of it, goes on to the name, else back to that choice.
  const [backendPicked, setBackendPicked] = useState(false);
  // The enabled set arrives after mount (the panel starts from "all on"): once
  // it leaves a single backend, there is nothing left to choose.
  useEffect(() => {
    if (step === 'backend' && backendFixed && !shellOffered) setStep('name');
  }, [step, backendFixed, shellOffered]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // ── Step 1 filter (name / ip / project path — cf. app/vpsSearch.ts) ──
  // Auto-focused whenever step 1 is on screen, so "open the wizard → type"
  // narrows the list without a click.
  const [vpsQuery, setVpsQuery] = useState('');
  const vpsSearch = useVpsSearch(vpsQuery, vpsPaths);
  const vpsSearchRef = useSearchAutoFocus<HTMLInputElement>(step === 'vps');

  const capabilities = sessionCapabilities(selKind);

  // Optional per-session config (agent only). Blank = inherit the global
  // default (claude.default_* / codex.default_*). Codex has no fallback model
  // and its "mode" is a sandbox level (default workspace-write).
  const [showAdv, setShowAdv] = useState(false);
  // Step 3's connection: '' = the backend's account, else a saved endpoint id.
  const [endpointId, setEndpointId] = useState('');
  // '' = the endpoint's own saved model.
  const [endpointModel, setEndpointModel] = useState('');
  const [connectionTouched, setConnectionTouched] = useState(false);
  const [model, setModel] = useState('');
  const [fallbackModel, setFallbackModel] = useState('');
  const [effort, setEffort] = useState('');
  // null = the fleet default (`claude.default_ultracode`), resolved server-side.
  const [ultracode, setUltracode] = useState<boolean | null>(null);
  // The selected backend's permission/sandbox/freedom mode. ONE state for
  // every provider — filled from `sessionModes(selKind)` — because the picker
  // it feeds is the same control; it used to be Codex-only, which left the
  // third backend, whose mode IS its whole permission gate (§14.103), with no
  // per-session surface at all.
  const [sessionMode, setSessionMode] = useState<SessionMode | ''>('');
  const [baseInstructions, setBaseInstructions] = useState('');
  const [developerInstructions, setDeveloperInstructions] = useState('');
  const [codexOverrides, setCodexOverrides] = useState('');
  const [outputSchemaText, setOutputSchemaText] = useState('');
  const [codexSummary, setCodexSummary] = useState<'auto' | 'concise' | 'detailed' | 'none'>('auto');
  const [codexPersonality, setCodexPersonality] = useState<'friendly' | 'pragmatic' | 'none'>('pragmatic');
  const [codexEphemeral, setCodexEphemeral] = useState(false);
  // null = untouched: the fleet default (`codex.default_service_tier`,
  // `claude.default_fast_mode`), resolved server-side.
  const [codexSpeed, setCodexSpeed] = useState<string | null>(null);
  const [claudeFast, setClaudeFast] = useState<boolean | null>(null);
  const [codexModelProvider, setCodexModelProvider] = useState('');
  const [sessionEnv, setSessionEnv] = useState('');
  const [codexBin, setCodexBin] = useState('');
  const [skillsText, setSkillsText] = useState('');
  // §14.100 — null while the user hasn't touched it: the session then inherits
  // the VPS's scope (or the hub default). Claude only; Codex has no equivalent.
  const [settingSources, setSettingSources] = useState<ClaudeSettingSource[] | null>(null);
  const [globalDefaults, setGlobalDefaults] = useState<{
    model: string; fallbackModel: string; effort: string; ultracode: boolean;
    /** `codex.default_model`: which model a blank Codex choice gets. */
    codexModel: string;
    /** `claude.default_fast_mode` / `codex.default_service_tier`. */
    fastMode: boolean;
    codexServiceTier: string;
    /** Fleet default mode, per provider — labels the picker's "default" row. */
    modes: Partial<Record<AgentKind, string>>;
    settingSources: ClaudeSettingSource[];
  } | null>(null);

  // Enter validates the CURRENT step, wherever focus is. Each step's own
  // control handles Enter itself (search box, path input, name input); this is
  // the fallback for a focus that ended up nowhere — clicking a suggestion, a
  // crumb, or arriving on step 2 on a touch device. Kept in a ref so the
  // listener never re-registers and never captures a stale `custom`/`name`.
  const enterActionRef = useRef<() => void>(() => {});
  useEffect(() => {
    enterActionRef.current = () => {
      if (step === 'name') { void launch(); return; }
      if (step === 'path' && custom.trim()) { void submitCustom(); return; }
      if (step === 'backend') { pickObviousBackend(); return; }
      if (step === 'vps') pickObviousVps();
    };
  });

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    // A focused control answers Enter on its own (inputs submit, a button
    // activates, a <select> opens) — firing on top of it would double-act.
    const t = e.target as HTMLElement | null;
    const tag = t?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'button' || tag === 'select') return;
    if (t?.isContentEditable) return;
    e.preventDefault();
    enterActionRef.current();
  };

  useEffect(() => {
    if (kind !== 'agent') return;
    api.getSettings()
      .then((s) => setGlobalDefaults({
        model: s['claude.default_model'] ?? '',
        fallbackModel: s['claude.default_fallback_model'] ?? '',
        effort: s['claude.default_effort'] ?? '',
        ultracode: s['claude.default_ultracode'] === 'true',
        codexModel: s['codex.default_model'] ?? '',
        fastMode: s['claude.default_fast_mode'] === 'true',
        codexServiceTier: s['codex.default_service_tier'] ?? '',
        modes: Object.fromEntries(SESSION_PROVIDERS.map((p) => [
          p,
          s[providerSettingKey(p, 'default_permission_mode')] || defaultSessionMode(p, 'create'),
        ])),
        settingSources: resolveSettingSources(
          safeParseSettingSources(s['claude.setting_sources'])),
      }))
      .catch(() => {});
  }, [kind]);

  // Reset per-backend config when the backend switches (model ids / efforts
  // aren't comparable across Claude and Codex).
  useEffect(() => {
    setModel(''); setFallbackModel(''); setEffort(''); setUltracode(null); setCodexSpeed(null); setClaudeFast(false); setSessionMode('');
    setEndpointId(''); setEndpointModel(''); setConnectionTouched(false);
  }, [selKind]);

  const vps = vpsId ? vpsList.find((v) => v.id === vpsId) ?? null : null;
  const endpointChoices = kind === 'agent' ? endpointsFor(selKind) : NO_ENDPOINTS;
  const selectedEndpoint = endpointId ? endpointChoices.find((e) => e.id === endpointId) ?? null : null;
  // Codex's Ultrafast switch (§14.59) is offered only by the model's catalog.
  const speeds = useCodexSpeeds(vps?.id ?? '', selProfile, model || globalDefaults?.codexModel || '',
    kind === 'agent' && selKind === 'codex' && !!vps && !selectedEndpoint);
  const speed = codexSpeed ?? codexSpeedOf(globalDefaults?.codexServiceTier || null, speeds?.defaultTier);
  // The account as it stands, endpoint fallback aside.
  const accountAvail = vps && kind === 'agent' ? backendAvailability(profileVps(vps, selKind), selKind) : null;
  const accountReady = !!accountAvail?.ok;
  // Until the user picks one: the account when it can run, else the first
  // endpoint. A deleted endpoint falls back to the account.
  const accountKnown = !!accountAvail;
  useEffect(() => { setConnectionTouched(false); }, [vpsId]);
  useEffect(() => {
    if (endpointId && !endpointChoices.some((e) => e.id === endpointId)) { setEndpointId(''); setEndpointModel(''); return; }
    if (connectionTouched || !accountKnown) return;
    const auto = accountReady ? '' : endpointChoices[0]?.id ?? '';
    if (endpointId !== auto) { setEndpointId(auto); setEndpointModel(''); }
  }, [endpointId, endpointChoices, connectionTouched, accountKnown, accountReady]);
  // What this session gets if the user leaves the picker alone (§14.100): the
  // VPS's own scope, else the fleet default, else the built-in one. Resolved
  // here purely to LABEL the inherit option — the server resolves it again for
  // real and persists the answer.
  const inheritedSettingSources = resolveSettingSources(
    safeParseSettingSources(vps?.claudeSettingSources),
    globalDefaults?.settingSources,
  );
  // Until a backend is picked the title must not name one: `selKind` is only a
  // placeholder there, and "New Claude agent" above a Claude/Codex/Cursor
  // choice reads as if the choice were already made.
  const backendChosen = (backendFixed && !shellOffered) || step === 'name'
    || (step === 'path' && (!showBackendStep || backendPicked));
  const choosingKind = shellOffered && !backendChosen;
  const agentLabel = backendChosen ? providerText.agentNoun(selKind) : 'agent';
  const kindLabel = choosingKind ? 'agent or shell' : kind === 'agent' ? agentLabel : 'SSH shell';
  // The title bar's mark: the chosen agent's logo, else the plain glyph.
  const mark = !choosingKind && kind === 'agent' && backendChosen
    ? { lead: <AgentLogo kind={selKind} profileNumber={selectedProfile?.number} size={26} title="" /> }
    : { icon: kind === 'shell' ? <IconTerminal /> : <IconRobot /> };

  // VPSes grouped by folder ("default" folder last), only non-empty folders.
  const buckets = useMemo(() => {
    const sortedFolders = [...vpsFolders].sort((a, b) => {
      if (a.id === DEFAULT_FOLDER_ID) return 1;
      if (b.id === DEFAULT_FOLDER_ID) return -1;
      return a.position - b.position;
    });
    const byFolder = new Map<string, Vps[]>();
    for (const v of vpsList) {
      const arr = byFolder.get(v.folderId) ?? [];
      arr.push(v);
      byFolder.set(v.folderId, arr);
    }
    for (const arr of byFolder.values()) arr.sort((a, b) => a.position - b.position);
    const known = new Set(sortedFolders.map((f) => f.id));
    const out = sortedFolders
      .map((folder) => ({ folder, vps: byFolder.get(folder.id) ?? [] }))
      .filter((b) => b.vps.length > 0);
    const orphans = vpsList.filter((v) => !known.has(v.folderId));
    if (orphans.length > 0) out.push({ folder: { id: '__o', name: '(other)' } as VpsFolder, vps: orphans });
    return out;
  }, [vpsList, vpsFolders]);

  // Same buckets, narrowed by the search box; a folder with no hit vanishes.
  const shownBuckets = useMemo(() => {
    if (!vpsSearch.active) return buckets;
    return buckets
      .map((b) => ({ folder: b.folder, vps: b.vps.filter((v) => vpsSearch.match(v).ok) }))
      .filter((b) => b.vps.length > 0);
  }, [buckets, vpsSearch]);
  const shownVps = useMemo(() => shownBuckets.flatMap((b) => b.vps), [shownBuckets]);

  const pickList = useMemo(() => knownPathsFor(vps, vpsPaths), [vps, vpsPaths]);

  // Per-VPS availability — shared diagnosis (app/vpsHealth.tsx). Sessions
  // need the whole stack for their backend; a shell only needs the agent
  // layer (ssh + daemon). Each row shows the precise blocker + its fix.
  const availFor = (v: Vps, k: AgentKind, profile = selProfile) =>
    backendAvailability(profileVps(v, k, profile), k, endpointFallback(v, k));

  // The BACKEND blockers to paint under a row, each PAIRED with its own repair
  // button ("⚠ reason [fix]" per line — never a detached button cluster). An
  // agent-layer problem (ssh / no agent / daemon down) is the row's own line.
  function rowIssues(v: Vps): { text: string; fix?: VpsFix }[] {
    if (kind !== 'agent' || !agentAvailability(v).ok) return [];
    const out: { text: string; fix?: VpsFix }[] = [];
    const kinds: AgentKind[] = backendFixed ? [selKind] : allowedKinds;
    for (const k of kinds) {
      const av = backendAvailability(v, k, endpointFallback(v, k));
      if (av.ok) continue;
      // A SIGN-IN blocker is carried by that backend's own button now — it
      // opens the modal itself — so repeating it here would restore exactly the
      // second control this design removes. A missing RUNTIME still gets its
      // row: installing is not something a launcher may start (`vpsHealth §
      // backendLauncher`).
      if (backendLauncher(v, k).fix) continue;
      out.push({
        text: backendFixed ? av.reason : providerText.blocker(k, av.reason),
        fix: av.fix,
      });
    }
    return out;
  }
  const fixBusy = (v: Vps, action: VpsFixAction) =>
    (action === 'refresh' && !!refreshingAgentVpsIds?.has(v.id)) ||
    (action === 'update' && !!updatingAgentVpsIds?.has(v.id));
  const fixButton = (v: Vps, fix: VpsFix | undefined) => onFix && fix && (
    <button type="button" className="st-btn sm"
      disabled={fixBusy(v, fix.action)} title={fix.title}
      onClick={(e) => { e.stopPropagation(); onFix(v, fix.action); }}
    >{fixBusy(v, fix.action) ? '…' : plainLabel(fix.label)}</button>
  );

  function pickVps(v: Vps, k?: AgentKind, chosen?: string) {
    const backend = k ?? selKind;
    const profile = chosen ?? ownProfile(v, backend, selProfile);
    if (kind === 'agent') {
      if (!availFor(v, backend, profile).ok) return;
      setSelKind(backend);
      setSelProfile(profile);
    } else if (!agentAvailability(v).ok) {
      return; // a shell still needs the agent up
    }
    setVpsId(v.id);
    setPath(null); setPathChosen(false);
    setStep('path');
  }
  // Enter on step 1 = "take the obvious one": only when the list is down to
  // EXACTLY one usable VPS (and, for a backend-free agent launch, only one
  // usable backend) — otherwise typing blind could start a session on the
  // wrong machine.
  function pickObviousVps() {
    if (shownVps.length !== 1) return;
    const v = shownVps[0];
    if (kind !== 'agent') {
      if (agentAvailability(v).ok) pickVps(v);
      return;
    }
    if (backendFixed) {
      if (availFor(v, selKind).ok) pickVps(v);
      return;
    }
    const usable = allowedKinds.filter((k) => availFor(v, k).ok);
    if (usable.length === 1) pickVps(v, usable[0]);
  }
  function pickBackend(k: AgentKind, profile: string = DEFAULT_ACCOUNT_PROFILE) {
    if (!vps || !availFor(vps, k, profile).ok) return;
    setKind('agent');
    setSelKind(k);
    setSelProfile(profile);
    setBackendPicked(true);
    setStep('name');
  }
  // Same rule as step 1: Enter only takes a backend when it is the ONLY one
  // that can start here.
  function pickObviousBackend() {
    if (!vps) return;
    const usable = allowedKinds.filter((k) => availFor(vps, k).ok);
    const shellUsable = shellOffered && agentAvailability(vps).ok;
    if (usable.length === 1 && !shellUsable) pickBackend(usable[0]);
    else if (usable.length === 0 && shellUsable) pickShell();
  }
  function pickShell() {
    if (!vps || !agentAvailability(vps).ok) return;
    setKind('shell');
    setBackendPicked(true);
    setStep('name');
  }
  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape' && vpsQuery) {
      // Clear the filter instead of closing the wizard (the window-level
      // Escape listener sits behind this stopPropagation).
      e.stopPropagation(); setVpsQuery(''); return;
    }
    if (e.key === 'Enter') pickObviousVps();
  }

  function choosePath(p: string | null) {
    setPath(p); setPathChosen(true); setPathError(null);
    setStep(backendChosen ? 'name' : 'backend');
  }

  // Read-only preview; cancel stale results when the path or VPS changes.
  const previewPath = step === 'path' ? custom.trim() : (path?.trim() ?? '');
  const previewKey = `${vpsId}:${previewPath}`;
  const currentPreview = pathPreview?.key === previewKey ? pathPreview.result : null;
  const previewNote = kind !== 'agent' || !currentPreview ? null
    : currentPreview.ok
      ? (currentPreview.exists ? null : { err: false, text: 'This directory will be created when the session starts.' })
      : { err: true, text: currentPreview.error };
  useEffect(() => {
    if (kind !== 'agent' || !vpsId || !previewPath || step === 'vps') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api.checkSessionPath(vpsId, previewPath)
        .then((result) => { if (!cancelled) setPathPreview({ key: previewKey, result }); })
        .catch(() => { if (!cancelled) setPathPreview({ key: previewKey, result: { ok: false, error: 'The directory could not be verified on the machine.' } }); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [kind, vpsId, previewPath, previewKey, step]);

  // Agent paths must exist or have exactly one missing leaf. The legacy
  // shell picker retains its existence check and "use anyway" escape hatch.
  async function submitCustom(force = false) {
    const p = custom.trim();
    if (!p) { setPathError('enter a path'); return; }
    if (!vps || (force && kind === 'shell') || checking) { if (!checking) choosePath(p); return; }
    setChecking(true);
    try {
      if (kind === 'agent') {
        const result = await api.checkSessionPath(vps.id, p);
        setPathPreview({ key: `${vps.id}:${p}`, result });
        setAllowForce(false);
        if (!result.ok) { setPathError(result.error); return; }
        choosePath(result.resolved ?? p);
        return;
      }
      const r = await api.listVpsDirs(vps.id, p);
      if (r.ok && r.exists === false) {
        setPathError(`this directory does not exist on ${vps.name}`);
        setAllowForce(true);
        return;
      }
      if (r.ok && r.exists && r.resolved) { choosePath(r.resolved); return; }
    } catch {
      if (kind === 'agent') { setPathError('The directory could not be verified on the machine.'); return; }
      // ssh hiccup — don't block the flow
    } finally {
      setChecking(false);
    }
    choosePath(p);
  }

  async function launch() {
    if (!vps || busy) return;
    if (kind === 'agent' && (path == null || !path.trim())) { setStep('path'); setPathError('a path is required'); return; }
    setBusy(true); setErr(null);
    try {
      if (kind === 'agent') {
        let outputSchema: Record<string, unknown> | null = null;
        if (outputSchemaText.trim()) {
          const parsed = JSON.parse(outputSchemaText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('output schema must be a JSON object');
          outputSchema = parsed;
        }
        const env: Record<string, string> = {};
        for (const line of sessionEnv.split('\n').map((v) => v.trim()).filter(Boolean)) {
          const split = line.indexOf('=');
          if (split < 1) throw new Error(`invalid env line: ${line}`);
          const key = line.slice(0, split).trim();
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid env name: ${key}`);
          env[key] = line.slice(split + 1);
        }
        // On an endpoint the session has no account at all (§14.115).
        const shared = {
          ...(selectedEndpoint ? {} : { accountProfile: selProfile }),
          outputSchema,
          baseInstructions: baseInstructions.trim() || null,
          developerInstructions: developerInstructions.trim() || null,
          env,
        };
        // One branch PER PROVIDER, not `isCodex ? … : …`: that shape gave the
        // third backend Claude's config shape, whose fields it reads none of —
        // the wizard validated an output schema and an env block and then the
        // session silently ignored both (§14.102).
        let sessionConfig: ProviderSessionConfig | null;
        if (selKind === 'codex') {
          sessionConfig = {
            ...shared,
            configOverrides: codexOverrides.split('\n').map((v) => v.trim()).filter(Boolean),
            summary: codexSummary,
            personality: codexPersonality,
            // Absent = the fleet default; a pick is sent as is (`default` = standard).
            ...(codexSpeed !== null && speeds && !selectedEndpoint ? { serviceTier: codexSpeed } : {}),
            ephemeral: codexEphemeral,
            modelProvider: codexModelProvider.trim() || null,
            codexBin: codexBin.trim() || null,
          } satisfies CodexSessionConfig;
        } else if (selKind === 'claude') {
          const skills = skillsText.split('\n').map((v) => v.trim()).filter(Boolean);
          sessionConfig = {
            ...shared,
            skills: skills.length ? skills : null,
            // Omitted (not null) when inheriting: the server fills it from the
            // VPS → hub chain and persists the result (§14.100).
            ...(settingSources ? { settingSources } : {}),
            ...(ultracode !== null && !selectedEndpoint ? { ultracode } : {}),
            ...(claudeFast !== null && !selectedEndpoint ? { fastMode: claudeFast } : {}),
          };
        } else if (selKind === 'antigravity') {
          // agy reads no instruction/schema/env surface: only the account.
          sessionConfig = selectedEndpoint ? null : { accountProfile: selProfile };
        } else {
          // Cursor: no instruction/schema/env surface at all. The mode carries
          // the auto-review choice and the server resolves the rest.
          sessionConfig = null;
        }
        const r = await sessionApi.create({
          vpsId: vps.id, cwd: path!.trim(),
          name: name.trim() || null,
          kind: selKind,
          // Blank means the installation default. The server resolves and
          // persists it atomically, so a slow settings fetch cannot race this.
          permissionMode: sessionMode || undefined,
          // An endpoint runs its own model: no provider fallback or effort.
          model: selectedEndpoint ? null : model.trim() || null,
          // Codex has no fallback-model concept (server ignores it anyway).
          fallbackModel: selectedEndpoint || capabilities.fallbackModel === 'none' ? null : (fallbackModel.trim() || null),
          effort: selectedEndpoint ? null : effort || null,
          sessionConfig,
          ...(selectedEndpoint?.id ? { endpoint: { savedId: selectedEndpoint.id, model: endpointModel.trim() || null } } : {}),
        });
        onCreatedSession?.({ id: r.id, vpsId: vps.id, cwd: r.cwd });
      } else {
        const shell = await api.startShell(vps.id, {
          cwd: path && path.trim() !== '~' ? path.trim() : null,   // null = user home
          name: name.trim() || null,
        });
        onCreatedShell?.(shell);
      }
    } catch (e: any) {
      setErr(String(e?.message ?? e));
      setBusy(false);
    }
  }

  // What opens a new page of the frame (Modal § page): the advanced block
  // counts as one, opening it is a request for room.
  const multiAccount = !!vps && kind === 'agent' && choicesFor(vps, selKind).length > 1;
  const pageKey = `${step}|${kind}|${selKind}|${showAdv}|${multiAccount}|${noBackend}|${endpointChoices.length > 0}|${!!selectedEndpoint}`;

  const pathLabel = pathChosen ? (path == null ? '~ (home)' : path) : 'Path';
  // The backend flow's ticked folder: machine and folder by NAME.
  const placeLabel = [vps?.name, path == null || path === '~' ? 'home'
    : pickList.find((p) => p.path === path)?.label ?? knownPathName({ path, label: null })].filter(Boolean).join(' · ');

  // Both backends switched off in Settings: there is nothing to pick, so the
  // wizard is one sentence and the way to undo it. The generic "＋ Agent"
  // button deliberately stays in the sidebar (only the per-backend ones go
  // away), so "where did my agents go" is answered in one click instead of
  // looking like a bug.
  if (noBackend) {
    return (
      <Modal title="New agent" icon={<IconRobot />} onClose={onClose} onKey={onKey}
        foot={onOpenSettings && <button type="button" className="st-btn primary" onClick={() => onOpenSettings('claude')}>Open Settings</button>}>
        <p className="am-text">Every agent is switched off: turn one back on in Settings.</p>
      </Modal>
    );
  }

  return (
    <Modal title={`New ${kindLabel}`} page={pageKey} onClose={onClose} onKey={onKey} bodyClass="wizard" {...mark}
      foot={step === 'name' && vps ? <>
        <button type="button" className="st-btn" onClick={() => setStep(showBackendStep ? 'backend' : 'path')} disabled={busy}>Back</button>
        <button type="button" className="st-btn primary" onClick={launch} disabled={busy}>
          {busy ? 'Launching…' : `Launch ${kind === 'agent' ? 'agent' : 'shell'}`}
        </button>
      </> : undefined}
      note={step === 'name' && (err || previewNote) ? <span className={err || previewNote?.err ? 'err' : undefined} role="status">{err || previewNote?.text}</span> : undefined}>

        {showBackendStep ? (
          <div className="wiz-crumbs">
            <Crumb n={1} label={!backendChosen ? (shellOffered ? 'Agent or shell' : 'Agent') : kind === 'shell' ? 'Shell' : providerName(selKind)} active={step === 'backend'}
              done={backendChosen} onClick={() => setStep('backend')} />
            <IconChevronRight />
            <Crumb n={2} label={placeLabel} title={path ?? '~'} active={step === 'path'}
              done={step !== 'path'} onClick={() => setStep('path')} />
            <IconChevronRight />
            <Crumb n={3} label="Name" active={step === 'name'} done={false}
              disabled={!backendChosen} onClick={() => backendChosen && setStep('name')} />
          </div>
        ) : (
          <div className="wiz-crumbs">
            <Crumb n={1} label={vps ? vps.name : 'Machine'} active={step === 'vps'}
              done={!!vps && step !== 'vps'} onClick={() => setStep('vps')} />
            <IconChevronRight />
            <Crumb n={2} label={pathLabel} active={step === 'path'}
              done={pathChosen && step !== 'path'} disabled={!vps}
              onClick={() => vps && setStep('path')} />
            <IconChevronRight />
            <Crumb n={3} label="Name" active={step === 'name'} done={false}
              disabled={!pathChosen} onClick={() => pathChosen && setStep('name')} />
          </div>
        )}

        {/* ── Backend on a known VPS + path (header "＋ agent here") ── */}
        {step === 'backend' && vps && (() => {
          const agentUp = agentAvailability(vps);
          return (
            <>
              {/* The agent layer is common to every backend: ONE "reason [fix]"
                  line, not the same one repeated under each row. */}
              {!agentUp.ok && (
                <div className="wiz-issue">
                  <span>{agentUp.reason}</span>
                  {fixButton(vps, agentUp.fix)}
                </div>
              )}
              <div className="st-picks">
                {allowedKinds.map((k) => {
                  // Same launcher rule as the step-1 buttons (`vpsHealth §
                  // backendLauncher`): signed out ⇒ the row signs in; a missing
                  // runtime stays unpressable, its reason + repair inline.
                  const launcher = backendLauncher(vps, k, endpointFallback(vps, k));
                  if (!launcher.enabled) {
                    const av = backendAvailability(vps, k);
                    return (
                      <div key={k} className="st-pick is-static wiz-off">
                        <AgentLogo kind={k} size={20} title="" />
                        <span className="st-pick-tx">
                          <b>{providerName(k)}</b>
                          {agentUp.ok && <span className="wiz-issue"><span>{av.reason}</span>{fixButton(vps, av.fix)}</span>}
                        </span>
                      </div>
                    );
                  }
                  return (
                    <WizardBackendRow key={k} vps={vps} provider={k} profiles={choicesFor(vps, k)}
                      onEndpoint={endpointFallback(vps, k)}
                      onLaunch={(profile, l) => {
                        if (l.ready) pickBackend(k, profile.id);
                        else if (profile.id !== 'default') onProfileLogin?.(vps, k, profile);
                        else if (l.fix) onFix?.(vps, l.fix.action);
                      }} />
                  );
                })}
                {/* A shell needs the agent only: its reason + repair is the
                    common line above. */}
                {shellOffered && (
                  <button type="button" className="st-pick"
                    disabled={!agentUp.ok} onClick={pickShell}
                    title={agentUp.ok ? undefined : agentUp.reason}>
                    <IconTerminal className="wiz-shell-glyph" />
                    <span className="st-pick-tx">
                      <b>Shell</b>
                      <small>SSH terminal in this folder</small>
                    </span>
                    <IconChevronRight />
                  </button>
                )}
              </div>
            </>
          );
        })()}

        {/* ── Step 1: VPS (+ backend, when the agent backend isn't fixed) ── */}
        {step === 'vps' && (
          <>
            <div className="st-search">
              <IconSearch />
              <input
                ref={vpsSearchRef}
                className="st-input"
                placeholder="Name, IP or project path"
                aria-label="Filter the machines"
                value={vpsQuery}
                onChange={(e) => setVpsQuery(e.target.value)}
                onKeyDown={onSearchKeyDown}
                autoCapitalize="off" autoCorrect="off" spellCheck={false}
              />
              {vpsSearch.active && <span className="st-card-aside">{shownVps.length}/{vpsList.length}</span>}
              {vpsQuery && (
                <button type="button" className="st-ib" title="Clear · Esc" aria-label="Clear the filter"
                  onClick={() => { setVpsQuery(''); vpsSearchRef.current?.focus(); }}
                ><IconXLg /></button>
              )}
            </div>
            {buckets.length === 0 && <p className="am-empty">No machine yet: add one in Machines &amp; paths.</p>}
            {buckets.length > 0 && shownBuckets.length === 0 && (
              <p className="am-empty">No machine matches “{vpsQuery.trim()}”</p>
            )}
            {shownBuckets.map(({ folder, vps: list }) => (
              <div key={folder.id} className="wiz-folder">
                <h3><IconFolder />{folder.name}</h3>
                <div className="st-picks wiz-machines">
                  {list.map((v) => {
                    const status = (v as any).agentStatus ?? 'unknown';
                    const agentUp = agentAvailability(v);
                    const issues = rowIssues(v);
                    // Why this row survived a project-path search — without it
                    // a row matched on a path the row doesn't show looks random.
                    const matched = vpsSearch.active ? vpsSearch.match(v).paths : [];
                    // A fixed-backend row IS the button, so it follows the
                    // launchers' rule: signed out ⇒ still pressable, and it signs in.
                    const rowLauncher = kind === 'agent' && backendFixed
                      ? backendLauncher(profileVps(v, selKind), selKind, endpointFallback(v, selKind)) : null;
                    const rowBlocked = rowLauncher?.enabled && !rowLauncher.ready ? rowLauncher : null;
                    // ONE line per machine: its name, then ONE fact — what is
                    // wrong with it, else the path that matched, else its address.
                    const main = (
                      <span className="st-pick-tx">
                        <span className="wiz-line">
                          <b>{v.name}</b>
                          {!agentUp.ok || rowBlocked ? (
                            <small className="wiz-why">{rowBlocked ? rowBlocked.title : agentUp.reason}</small>
                          ) : matched.length > 0 ? (
                            <small className="st-mono wiz-match" title={matched.join('\n')}>
                              {matched[0]}{matched.length > 1 ? `  +${matched.length - 1}` : ''}
                            </small>
                          ) : (
                            <small className="wiz-addr">{machineAddress(v)}</small>
                          )}
                        </span>
                        {issues.map((it, i) => (
                          <span key={i} className="wiz-issue"><span>{it.text}</span>{fixButton(v, it.fix)}</span>
                        ))}
                      </span>
                    );
                    const dot = <span className={`wiz-pick-dot agent-${status}`} />;
                    // Nothing can start here. Not a <button>: the row hosts the
                    // repair buttons (nested <button> is invalid HTML). The
                    // machine's own repair stands where its launchers would.
                    if (!agentUp.ok || (rowLauncher && !rowLauncher.enabled)) {
                      return (
                        <div key={v.id} className="st-pick is-static wiz-off">
                          {dot}{main}
                          {!agentUp.ok && fixButton(v, agentUp.fix)}
                        </div>
                      );
                    }
                    // Agent + unfixed backend: one launcher per backend, each
                    // greyed by its own availability.
                    if (kind === 'agent' && !backendFixed) {
                      return (
                        <div key={v.id} className="st-pick is-static">
                          {dot}{main}
                          <span className="wiz-kind-btns">
                            {allowedKinds.map((k) => (
                              <WizardKindButton key={k} vps={v} provider={k} profiles={choicesFor(v, k)}
                                onEndpoint={endpointFallback(v, k)}
                                onLaunch={(profile, l) => {
                                  if (l.ready) pickVps(v, k, profile.id);
                                  else if (profile.id !== 'default') onProfileLogin?.(v, k, profile);
                                  else if (l.fix) onFix?.(v, l.fix.action);
                                }} />
                            ))}
                          </span>
                        </div>
                      );
                    }
                    // Shell OR fixed-backend agent: the whole row is the button.
                    return (
                      <button key={v.id}
                        type="button" className={`st-pick${rowBlocked ? ' needs-fix' : ''}`}
                        title={rowBlocked ? rowBlocked.title : undefined}
                        onClick={() => {
                          if (rowBlocked?.fix) onFix?.(v, rowBlocked.fix.action);
                          else pickVps(v);
                        }}
                      >
                        {dot}{main}
                        <IconChevronRight />
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </>
        )}

        {/* ── Step 2: Path ── */}
        {step === 'path' && vps && (
            <PathChooser
              vpsId={vps.id}
              known={pickList}
              leading={kind === 'shell' && (
                <button type="button" className="st-pick" onClick={() => choosePath(null)}>
                  <IconFolder className="wiz-glyph" />
                  <span className="st-pick-tx"><b>Home</b><small className="st-mono">~</small></span>
                  <IconChevronRight />
                </button>
              )}
              value={custom}
              onChange={(v) => { setCustom(v); setPathError(null); setAllowForce(false); }}
              onChoose={choosePath}
              onSubmit={() => void submitCustom()}
              busy={checking}
              // A failed "Use" outranks the live preview.
              status={pathError ? <>{pathError}
                {allowForce && (
                  <button type="button" className="st-btn sm" onClick={() => void submitCustom(true)}>Use anyway</button>
                )}
              </> : previewNote?.text}
              statusError={!!pathError || !!previewNote?.err}
              note={previewNote}
              error={pathError}
            />
        )}

        {/* ── Step 3: Name + launch ── the buttons are the frame's foot, the
            body scrolls once the advanced block is taller than the screen. */}
        {step === 'name' && vps && (<>
            {endpointChoices.length > 0 && <label className="st-field">
              <span>Connection</span>
              <PickerControl value={endpointId} onValueChange={(id) => { setConnectionTouched(true); setEndpointId(String(id)); setEndpointModel(''); }}>
                <option value="">
                  <PickerOption title={`${providerName(selKind)} account`} sub={accountReady ? null : 'Sign in required'} />
                </option>
                {endpointChoices.map((e) => <option value={e.id} key={e.id}>
                  <PickerOption title={e.name || e.baseUrl} sub={`Custom endpoint · ${e.baseUrl}`} />
                </option>)}
              </PickerControl>
              {!selectedEndpoint && !accountReady && choicesFor(vps, selKind).length === 1 && accountAvail?.fix && <button type="button" className="st-btn sm wiz-signin"
                onClick={() => {
                  const profile = choicesFor(vps, selKind)[0];
                  if (profile.id !== DEFAULT_ACCOUNT_PROFILE) onProfileLogin?.(vps, selKind, profile);
                  else onFix?.(vps, accountAvail.fix!.action);
                }}>{plainLabel(accountAvail.fix.label)}</button>}
            </label>}
            {kind === 'agent' && !selectedEndpoint && choicesFor(vps, selKind).length > 1 && <label className="st-field">
              <span>Account</span>
              <PickerControl value={selProfile} onValueChange={(id) => setSelProfile(String(id))}>
                {choicesFor(vps, selKind).map((profile) => <option value={profile.id} key={profile.id}>
                  {profileLabel(providerName(selKind), profile)}{profile.loggedIn === false ? ' · Sign in required' : ''}
                </option>)}
              </PickerControl>
              {choicesFor(vps, selKind).find((p) => p.id === selProfile)?.loggedIn === false && <button type="button" className="st-btn sm wiz-signin"
                onClick={() => { const profile = choicesFor(vps, selKind).find((p) => p.id === selProfile); if (profile) onProfileLogin?.(vps, selKind, profile); }}>Sign in to this account</button>}
            </label>}
            <label className="st-field">
              <span>Name <small>optional</small></span>
              <input
                className="st-input"
                autoFocus
                placeholder={kind === 'agent' ? 'Sidebar redesign' : 'Tail logs'}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') launch(); }}
              />
            </label>

            {kind === 'agent' && (
              <>
                <button type="button" className="st-disclosure" aria-expanded={showAdv} onClick={() => setShowAdv((v) => !v)}>
                  <IconChevronRight />Advanced<small>Model, effort, instructions</small>
                </button>
                {showAdv && (
                  <div className="wiz-adv-body">
                    {/* Model and effort come from the SELECTED backend's own
                        catalog (§14.102). They used to sit inside an
                        `isCodex ? … : …`, which offered a third provider
                        Claude's models — a picker listing what its backend
                        cannot run, with a green typecheck. */}
                    {selectedEndpoint ? (
                      // The endpoint's own catalog; blank = its saved model.
                      <label className="st-field"><span>Model</span>
                        {endpointModels(selectedEndpoint, selKind).length > 0
                          ? <EndpointModelPicker endpoint={selectedEndpoint} kind={selKind}
                              value={endpointModel || selectedEndpoint.model} onChange={setEndpointModel} />
                          : <input className="st-input st-mono" value={endpointModel} onChange={(e) => setEndpointModel(e.target.value)}
                              placeholder={selectedEndpoint.model} autoComplete="off" spellCheck={false} />}
                      </label>
                    ) : (() => {
                      const { Model, Effort, EffortSwitches } = PROVIDER_CATALOGS[selKind];
                      const inherit = providerText.agentLabel(selKind) + ' default';
                      return (
                        <>
                          <label className="st-field"><span>Model</span>
                            <Model accountProfile={selProfile} vpsId={vps.id} value={model} onChange={setModel}
                              inheritPlaceholder={globalDefaults?.model || inherit} />
                          </label>
                          {supportsSessionCapability(selKind, 'fallbackModel') && (
                            <label className="st-field"><span>Fallback model</span>
                              <Model accountProfile={selProfile} vpsId={vps.id} value={fallbackModel} onChange={setFallbackModel}
                                inheritPlaceholder={globalDefaults?.fallbackModel || 'none'} />
                            </label>
                          )}
                          {hasEffortAxis(selKind) && (
                            <label className="st-field"><span>Effort</span>
                              <Effort accountProfile={selProfile} vpsId={vps.id} value={effort} onChange={setEffort} modelId={model}
                                inheritPlaceholder={globalDefaults?.effort || inherit} />
                            </label>
                          )}
                          {EffortSwitches && (
                            <EffortSwitches vpsId={vps.id} modelId={model} value={effort} onChange={setEffort}
                              className="wiz-adv-switch" />
                          )}
                          {selKind === 'claude' && !selectedEndpoint && (
                            <SwitchRow className="wiz-adv-switch" label="Ultracode" glyph="✦"
                              on={ultracode ?? globalDefaults?.ultracode ?? false} onFlip={setUltracode}
                              hint={providerText.ultracodeHint(selKind)} />
                          )}
                          {selKind === 'claude' && !selectedEndpoint && (
                            <SwitchRow className="wiz-adv-switch" label="Fast" glyph="»" tone="info" title={CLAUDE_FAST_HINT}
                              on={claudeFast ?? globalDefaults?.fastMode ?? false} onFlip={setClaudeFast}
                              hint={providerText.fastModeHint(selKind)} warning={CLAUDE_FAST_BILLING} />
                          )}
                          {selKind === 'codex' && speeds && (
                            <SpeedRow className="wiz-adv-switch" tiers={speeds.tiers} value={speed} onChange={setCodexSpeed} />
                          )}
                        </>
                      );
                    })()}
                    {/* The mode, for EVERY backend — filled from
                        `sessionModes(selKind)` and worded by the shared
                        MODE_LABELS. Offered only under `isCodex`, the third
                        backend had no per-session way to pick its freedom
                        rung, which for it IS the whole permission gate. */}
                    <label className="st-field"><span>Mode</span>
                      <PickerControl value={sessionMode} onValueChange={(nextValue) => setSessionMode(nextValue as SessionMode | '')}>
                        <option value="">
                          default — {globalDefaults?.modes?.[selKind] ?? defaultSessionMode(selKind, 'create')}
                        </option>
                        {sessionModes(selKind).map((m) => (
                          <option key={m} value={m}>{MODE_LABELS[m] ?? m}</option>
                        ))}
                      </PickerControl>
                    </label>
                    {selKind === 'codex' && (
                      <>
                        <label className="st-field"><span>Personality</span>
                          <PickerControl value={codexPersonality} onValueChange={(nextValue) => setCodexPersonality(nextValue as any)}>
                            <option value="friendly">friendly</option><option value="pragmatic">pragmatic</option><option value="none">none</option>
                          </PickerControl>
                        </label>
                        <label className="st-field"><span>Reasoning summary</span>
                          <PickerControl value={codexSummary} onValueChange={(nextValue) => setCodexSummary(nextValue as any)}>
                            <option value="auto">auto</option><option value="concise">concise</option>
                            <option value="detailed">detailed</option><option value="none">none</option>
                          </PickerControl>
                        </label>
                        <label className="st-field"><span>Base instructions</span>
                          <textarea className="st-input" rows={3} value={baseInstructions} onChange={(e) => setBaseInstructions(e.target.value)} placeholder="system-level instructions for this thread" />
                        </label>
                        <label className="st-field"><span>Developer instructions</span>
                          <textarea className="st-input" rows={3} value={developerInstructions} onChange={(e) => setDeveloperInstructions(e.target.value)} placeholder="project conventions and constraints" />
                        </label>
                        <label className="st-field"><span>Config overrides <small>one key=value per line</small></span>
                          <textarea className="st-input st-mono" rows={3} value={codexOverrides} onChange={(e) => setCodexOverrides(e.target.value)} placeholder={'features.foo=true\nmcp_servers.docs.enabled=true'} />
                        </label>
                        <label className="st-field"><span>Output schema <small>JSON object</small></span>
                          <textarea className="st-input st-mono" rows={3} value={outputSchemaText} onChange={(e) => setOutputSchemaText(e.target.value)} placeholder={'{"type":"object","properties":{}}'} />
                        </label>
                        <label className="st-field"><span>Model provider</span>
                          <input className="st-input" value={codexModelProvider} onChange={(e) => setCodexModelProvider(e.target.value)} placeholder="default provider" />
                        </label>
                        <label className="st-field"><span>Environment <small>KEY=value per line</small></span>
                          <textarea className="st-input st-mono" rows={3} value={sessionEnv} onChange={(e) => setSessionEnv(e.target.value)} />
                        </label>
                        <label className="st-field"><span>{providerText.binaryPath('codex')}</span>
                          <input className="st-input st-mono" value={codexBin} onChange={(e) => setCodexBin(e.target.value)} placeholder="SDK bundled binary" />
                        </label>
                        <label className="st-check">
                          <input type="checkbox" checked={codexEphemeral} onChange={(e) => setCodexEphemeral(e.target.checked)} />
                          ephemeral thread (not kept in ~/.codex)
                        </label>
                      </>
                    )}
                    {/* ⚠ Instructions / output schema / env are NOT
                        provider-neutral: they exist only where the backend's
                        construction options carry them. Rendered in a
                        `isCodex ? … : else` branch, they were offered for a
                        third backend that reads none of them — validated on
                        launch, then silently dropped (§14.102). Independent
                        `selKind ===` guards, so provider n+1 renders nothing
                        rather than inheriting someone else's block. */}
                    {selKind === 'claude' && (
                      <>
                        <label className="st-field"><span>Base instructions</span>
                          <textarea className="st-input" rows={3} value={baseInstructions} onChange={(e) => setBaseInstructions(e.target.value)} placeholder="instructions appended to the backend's own system prompt" />
                        </label>
                        <label className="st-field"><span>Developer instructions</span>
                          <textarea className="st-input" rows={3} value={developerInstructions} onChange={(e) => setDeveloperInstructions(e.target.value)} placeholder="project conventions and constraints" />
                        </label>
                        <label className="st-field"><span>Output schema <small>JSON object</small></span>
                          <textarea className="st-input st-mono" rows={3} value={outputSchemaText} onChange={(e) => setOutputSchemaText(e.target.value)} placeholder={'{"type":"object","properties":{}}'} />
                        </label>
                        {/* This backend's OWN mechanism: its skill filter and
                            its settings-file chain (§14.100), whose scope words
                            mean nothing to another runtime. */}
                        <label className="st-field"><span>Skills <small>one name per line; blank = CLI defaults</small></span>
                          <textarea className="st-input st-mono" rows={3} value={skillsText} onChange={(e) => setSkillsText(e.target.value)} placeholder={'code-review\nfrontend-design'} />
                        </label>
                        <div className="st-field"><span>Settings files <small>what this session reads</small></span>
                          <SettingSourcesPicker
                            value={settingSources}
                            onChange={setSettingSources}
                            inherited={inheritedSettingSources}
                          />
                        </div>
                        <label className="st-field"><span>Environment <small>KEY=value per line</small></span>
                          <textarea className="st-input st-mono" rows={3} value={sessionEnv} onChange={(e) => setSessionEnv(e.target.value)} />
                        </label>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
        </>)}
    </Modal>
  );
}

function Crumb({ n, label, title, active, done, disabled, onClick }: {
  n: number; label: string; title?: string; active: boolean; done: boolean; disabled?: boolean; onClick: () => void;
}) {
  return (
    <button type="button"
      className={`wiz-crumb${active ? ' active' : ''}${done ? ' done' : ''}`}
      disabled={disabled} title={title} aria-current={active ? 'step' : undefined}
      onClick={onClick}
    >
      <i>{done ? <IconTick /> : n}</i>
      <span>{label}</span>
    </button>
  );
}

type AccountLaunch = (profile: AccountProfile, launcher: BackendLauncher) => void;

/** Step-1 launcher of a machine row: the backend's logo alone, its name and
 *  account in the tooltip. Several accounts stay ONE button: it opens the
 *  account choice in place (`AccountChoice.tsx`), like the sidebar's. */
function WizardKindButton({ vps, provider, profiles, onEndpoint, onLaunch }: {
  vps: Vps; provider: AgentKind; profiles: AccountProfile[]; onEndpoint: boolean; onLaunch: AccountLaunch;
}) {
  const choice = useAccountChoice(profiles.length);
  const launcherOf = (p: AccountProfile) => backendLauncher(vpsForProfile(vps, provider, p), provider, onEndpoint);
  const launcher = launcherOf(profiles[0]);
  const warn = choice.multi ? !profiles.some((p) => launcherOf(p).ready) : launcher.warn;
  return (
    <>
      <button type="button" {...choice.trigger}
        className={`wiz-kind-btn${warn ? ' needs-fix' : ''}${choice.multi ? ' has-accounts' : ''}`}
        disabled={!launcher.enabled}
        {...(choice.multi
          ? { title: providerText.accountsLauncher(provider, profiles.length) }
          : launcherTip(providerText.agentNoun(provider), launcher, profiles[0]))}
        aria-label={`${choice.multi ? providerText.chooseAccount(provider) : launcher.title} — ${vps.name}`}
        onClick={(e) => { if (!choice.takeClick(e)) onLaunch(profiles[0], launcher); }}>
        {choice.multi && <AccountChoiceMark />}
        <AgentLogo kind={provider} size={15} title="" />
        {warn && <span className="wiz-kind-warn" aria-hidden="true">!</span>}
      </button>
      <AccountChoiceMenu choice={choice} vps={vps} provider={provider} profiles={profiles} onPick={onLaunch} />
    </>
  );
}

/** Backend-step row ("＋ agent here"): same account choice, row-sized. */
function WizardBackendRow({ vps, provider, profiles, onEndpoint, onLaunch }: {
  vps: Vps; provider: AgentKind; profiles: AccountProfile[]; onEndpoint: boolean; onLaunch: AccountLaunch;
}) {
  const choice = useAccountChoice(profiles.length);
  const launcherOf = (p: AccountProfile) => backendLauncher(vpsForProfile(vps, provider, p), provider, onEndpoint);
  const launcher = launcherOf(profiles[0]);
  const blocked = choice.multi ? !profiles.some((p) => launcherOf(p).ready) : !launcher.ready;
  return (
    <>
      <button type="button" {...choice.trigger}
        className={`st-pick${blocked ? ' needs-fix' : ''}${choice.multi ? ' has-accounts' : ''}`}
        title={choice.multi ? providerText.accountsLauncher(provider, profiles.length) : launcher.title}
        onClick={(e) => { if (!choice.takeClick(e)) onLaunch(profiles[0], launcher); }}>
        <span className="account-choice-anchor">
          {choice.multi && <AccountChoiceMark />}
          <AgentLogo kind={provider} size={20} title="" />
        </span>
        <span className="st-pick-tx">
          <b>{providerName(provider)}</b>
          {choice.multi
            ? <small>{profiles.length} accounts</small>
            : !launcher.ready && <small>{launcher.title}</small>}
        </span>
        <IconChevronRight />
      </button>
      <AccountChoiceMenu choice={choice} vps={vps} provider={provider} profiles={profiles} onPick={onLaunch} />
    </>
  );
}

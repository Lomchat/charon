'use client';
import { IconTick } from './icons';
import { SetChip } from './SettingsKit';
import type { Vps } from '@/lib/db/schema';
import type { AgentKind, VpsStalenessBaselines } from '@/lib/types/api';
import { isVersionOutdated, agentBuildRelation } from '@/lib/version';
import { providerName, providerText } from '@/lib/providerText';
import { supportsCustomEndpoint } from '@/lib/customEndpoints';
import {
  PROVIDERS, SESSION_PROVIDERS, providerBackendState,
  type ProviderLoginAction, type SessionProvider,
} from '@/lib/sessionCapabilities';

// ── Per-VPS health diagnosis (single source of truth) ────────────────────────
// Turns the vps row's health columns (agentStatus + agentLastError +
// claudeLoggedIn/sdkVersion + codexAvailable/codexLoggedIn) into FOUR explicit
// axes — ssh / agent / claude / codex — each with a compact label, a tooltip
// detail and (when the hub can repair it) ITS OWN fix buttons. Consumed by:
//   - DataModal (chips row on every VPS card — each broken chip is followed
//     by its repair button: problem → fix, PAIRED)
//   - NewSessionWizard (one "⚠ reason [fix]" line per problem)
//   - Sidebar (backend availability of the ＋ Claude/Codex buttons + error bar)
// The point: "VPS unavailable" is never a mystery — the user sees WHICH layer
// is broken (VPS unreachable over SSH? key refused? agent not deployed? agent
// daemon stopped? claude not signed in? codex not installed?) and gets the
// right one-click repair NEXT TO the problem it repairs. cf. CLAUDE.md §14.60.

// Agent-level repairs plus one sign-in action per provider, DERIVED from the
// registry: `${SessionProvider}-login` grows with the union, so a new backend
// can never end up with a login button this type refuses.
export type VpsFixAction = 'install' | 'refresh' | 'update' | ProviderLoginAction;
export type VpsAxisState = 'ok' | 'warn' | 'err' | 'unk';

export type VpsFix = {
  action: VpsFixAction;
  label: string;   // button text ("▸ install agent", "↻ start agent"…)
  title: string;   // button tooltip
  primary?: boolean;
};

export type VpsHealthAxis = {
  key: 'ssh' | 'agent' | SessionProvider;
  state: VpsAxisState;
  label: string;   // compact chip text ("ssh ✓", "no agent", "claude: login"…)
  detail: string;  // tooltip sentence (may embed the raw ssh error)
  // Repair buttons for THIS axis's problem — rendered right after the chip
  // (problem → fix pairing; the user asked for exactly this, not a trailing
  // button cluster). Empty/absent when the axis is fine or hub-unfixable.
  fixes?: VpsFix[];
};

export type VpsHealth = {
  agentStatus: string;
  // Classified error code parsed from vps.agentLastError (null when n/a):
  // 'ssh-auth' | 'ssh-hostkey' | 'ssh-unreachable' | 'daemon-down' | 'error'.
  errCode: string | null;
  axes: VpsHealthAxis[];   // always the 4 axes, in ssh→agent→claude→codex order
  // Aggregate of the per-axis fixes, deduped by action (axis order = priority,
  // `primary` sticks if ANY axis flagged it). For consumers that want ONE
  // button per action (availability fallbacks) — the chips render per-axis.
  fixes: VpsFix[];
};

/** Split `vps.agentLastError` ('<code>: <detail>') into its two halves. */
export function parseAgentLastError(v: Vps): { code: string | null; detail: string | null } {
  const raw = (v as any).agentLastError as string | null | undefined;
  if (!raw) return { code: null, detail: null };
  const i = raw.indexOf(':');
  if (i < 0) return { code: raw.trim() || null, detail: null };
  return { code: raw.slice(0, i).trim() || null, detail: raw.slice(i + 1).trim() || null };
}

/** "3 min ago" from a unix-seconds timestamp (for the error tooltips). */
function agoStr(unixSeconds: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds);
  if (diff < 90) return `${diff}s ago`;
  if (diff < 5400) return `${Math.round(diff / 60)} min ago`;
  if (diff < 129600) return `${Math.round(diff / 3600)} h ago`;
  return `${Math.round(diff / 86400)} d ago`;
}

/** Tooltip suffix answering "since WHEN is it broken": the last successful
 *  hello. An error badge with "last OK contact 2 min ago" reads as a blip in
 *  progress (auto-retry with backoff will clear it); "3 d ago" reads as a
 *  genuinely dead box. */
function lastContactSuffix(v: Vps): string {
  const t = (v as any).agentLastSeenAt as number | null | undefined;
  return t ? `\nlast OK contact ${agoStr(t)}\nauto-retries with backoff, "retry" forces now` : '';
}

export function diagnoseVps(
  v: Vps,
  // One `latest` per DECLARED release line, keyed by the registry's
  // `latestKey` (`VpsStalenessBaselines`). Enumerating them here is what made
  // a newly-declared line compare against `undefined` — never stale, chip
  // never lit — while the sidebar's "⇪ update" ORs every axis.
  opts?: VpsStalenessBaselines,
): VpsHealth {
  const status = ((v as any).agentStatus as string | undefined) ?? 'unknown';
  const { code, detail } = parseAgentLastError(v);
  const agentVersion = (v as any).agentVersion as string | null | undefined;
  /** `latest` version for one registry version axis, by its declared key. */
  const latestOf = (key: string): string | null => opts?.[key] ?? null;

  const axes: VpsHealthAxis[] = [];
  const errSuffix = detail ? ` — ${detail}` : '';

  // ── ssh ────────────────────────────────────────────────────────────────────
  // 'ok'/'missing' both PROVE ssh works (the remote command ran). 'error' is
  // ssh-level only when the classified code says so; a daemon-down error also
  // proves ssh works.
  if (v.transport === 'local') {
    axes.push({ key: 'ssh', state: 'ok', label: 'local ✓', detail: 'Charon runs on this computer: no SSH' });
  } else if (status === 'ok' || status === 'missing' || (status === 'error' && code === 'daemon-down')) {
    axes.push({ key: 'ssh', state: 'ok', label: 'ssh ✓', detail: 'SSH reachable' });
  } else if (status === 'error' && code === 'ssh-auth') {
    axes.push({
      key: 'ssh', state: 'err', label: 'ssh key ✗',
      detail: `SSH refused the key (wrong/missing key or user)${errSuffix}${lastContactSuffix(v)}`,
      fixes: [{ action: 'refresh', label: '↻ retry', title: 'retry the SSH connection', primary: true }],
    });
  } else if (status === 'error' && code === 'ssh-hostkey') {
    // Never auto-accepted (an intercepted connection looks exactly like a
    // reinstall): no button would be honest, retrying cannot change the key.
    axes.push({
      key: 'ssh', state: 'err', label: 'host key ✗',
      detail: 'This machine now presents a DIFFERENT SSH host key than the one Charon trusts — the server was reinstalled, '
        + 'or the connection is intercepted. If you reinstalled it, remove its line from ~/.ssh/charon_known_hosts on the hub, '
        + `then retry${errSuffix}${lastContactSuffix(v)}`,
      fixes: [{ action: 'refresh', label: '↻ retry', title: 'retry once the host key has been checked and reset', primary: true }],
    });
  } else if (status === 'error' && code === 'ssh-unreachable') {
    axes.push({
      key: 'ssh', state: 'err', label: 'ssh ✗',
      detail: `machine unreachable over SSH (down / network / firewall)${errSuffix}${lastContactSuffix(v)}`,
      fixes: [{ action: 'refresh', label: '↻ retry', title: 'retry the SSH connection', primary: true }],
    });
  } else if (status === 'error') {
    // Legacy error rows (no classified code yet) — can't blame a layer.
    axes.push({ key: 'ssh', state: 'unk', label: 'ssh ?', detail: `connection failed, layer unknown${errSuffix}${lastContactSuffix(v)}` });
  } else {
    axes.push({ key: 'ssh', state: 'unk', label: 'ssh ?', detail: 'never tested — check or install' });
  }

  // ── agent (charon-agent daemon) ────────────────────────────────────────────
  if (status === 'ok') {
    // Version-ORDERED (§14.6): stale only when this hub ships a strictly newer
    // `__version__`. A newer agent than the hub's build ('ahead' — normal when
    // two hubs share the host, §14.70) reports OK with a note, never an update
    // that would roll it back; an equal version with a different pyz sha is not
    // a staleness signal at all (bump `__version__` to propagate).
    const rel = agentBuildRelation(agentVersion, opts?.builtAgentVersion ?? null);
    const pyzOutdated = rel === 'outdated';
    // Every provider's runtime versions, straight from the registry — the
    // update chip must carry ALL staleness axes or it says "agent ✓" beside a
    // lit update button (§14.52). A new backend enrolls by declaring its
    // version columns; only its `latestKey` needs adding to `opts`.
    const stale = SESSION_PROVIDERS.flatMap((p) =>
      providerBackendState(v as any, p).versions
        .map((x) => ({ ...x, provider: p, latest: latestOf(x.latestKey) }))
        .filter((x) => isVersionOutdated(x.value, x.latest)));
    if (pyzOutdated || stale.length > 0) {
      const pyzNote = pyzOutdated ? ` (agent v${agentVersion} → v${opts?.builtAgentVersion})` : '';
      const verNotes = stale.map((x) => ` (${x.packageLabel} ${x.value} → ${x.latest})`).join('');
      axes.push({
        key: 'agent', state: 'warn', label: 'agent ⇪',
        detail: `running${agentVersion ? ` v${agentVersion}` : ''} — update available${pyzNote}${verNotes}`,
        fixes: [{ action: 'update', label: '⇪ update', title: 'redeploy the agent + update the SDKs', primary: false }],
      });
    } else if (rel === 'ahead') {
      axes.push({
        key: 'agent', state: 'ok', label: 'agent ✓',
        detail: `charon-agent v${agentVersion} running — newer than this hub's build (v${opts?.builtAgentVersion}), left alone`,
      });
    } else {
      axes.push({ key: 'agent', state: 'ok', label: 'agent ✓', detail: `charon-agent running${agentVersion ? ` (v${agentVersion})` : ''}` });
    }
  } else if (status === 'missing') {
    axes.push({
      key: 'agent', state: 'err', label: 'no agent',
      detail: 'charon-agent is not installed on this machine',
      fixes: [{ action: 'install', label: '▸ install agent', title: 'bootstrap the machine (python + venv + agent + service)', primary: true }],
    });
  } else if (status === 'error' && code === 'daemon-down') {
    axes.push({
      key: 'agent', state: 'err', label: 'agent stopped',
      detail: `installed, but the daemon is not running${errSuffix}${lastContactSuffix(v)}`,
      fixes: [{ action: 'refresh', label: '↻ start agent', title: 'start the agent daemon and reconnect — if it will not stay up, redeploy this hub\'s agent', primary: true }],
    });
  } else if (status === 'error' && (code === 'ssh-auth' || code === 'ssh-hostkey' || code === 'ssh-unreachable')) {
    axes.push({ key: 'agent', state: 'unk', label: 'agent ?', detail: 'unknown while SSH is failing' });
  } else if (status === 'error') {
    axes.push({
      key: 'agent', state: 'err', label: 'agent ✗',
      detail: `connection to the agent dropped${errSuffix}${lastContactSuffix(v)}`,
      fixes: [
        { action: 'refresh', label: '↻ refresh', title: 'reconnect, start the daemon if needed, redeploy the agent if it will not stay up', primary: true },
        { action: 'install', label: 'reinstall', title: 'redo the full bootstrap', primary: false },
      ],
    });
  } else {
    axes.push({
      key: 'agent', state: 'unk', label: 'agent ?',
      detail: 'never checked on this machine',
      fixes: [
        { action: 'refresh', label: '✓ check', title: 'try to reach the agent now', primary: false },
        { action: 'install', label: '▸ install agent', title: 'bootstrap the machine (python + venv + agent + service)', primary: true },
      ],
    });
  }

  // ── one axis per provider (only meaningful once the agent answers) ─────────
  // Generated from SESSION_PROVIDERS: a new backend gets its chip, its states
  // and its repair buttons from its registry entry, with no edit here. Each
  // provider has THREE distinct broken states — NOT INSTALLED (runtime absent
  // from the venv), NOT REPORTED (agent too old to probe it) and INSTALLED BUT
  // NOT SIGNED IN — and they take different repairs, so they never collapse.
  for (const p of SESSION_PROVIDERS) {
    const d = PROVIDERS[p];
    const b = d.backend;
    if (status !== 'ok') {
      const why = status === 'missing' ? 'needs the agent installed first' : 'unknown until the agent answers';
      axes.push({ key: p, state: 'unk', label: `${p} ?`, detail: why });
      continue;
    }
    const st = providerBackendState(v as any, p);
    const installFix: VpsFix = {
      action: 'update', label: b.install.label, title: b.install.title, primary: false,
    };
    const loginFix: VpsFix = {
      action: b.login.action, label: b.login.label, title: b.login.title, primary: false,
    };
    if (st.available === 0) {
      axes.push({
        key: p, state: 'warn', label: `${p}: not installed`,
        detail: `${b.packageName} not in the venv — update (re)installs it`,
        fixes: [installFix],
      });
    } else if (st.available == null) {
      axes.push({
        key: p, state: 'unk', label: `${p} ?`,
        detail: 'not reported (old agent) — update to detect/install it',
        fixes: [{ ...installFix, label: '⇪ update', title: `update the agent (also installs ${b.packageName})` }],
      });
    } else if (st.loggedIn === 0) {
      axes.push({
        key: p, state: 'warn', label: `${p}: login`,
        detail: `installed but not signed in — ${b.signInHint}`,
        fixes: [loginFix],
      });
    } else if (st.loggedIn == null && !b.loginUnknownIsUsable) {
      axes.push({
        key: p, state: 'unk', label: `${p} ?`,
        detail: 'login never checked — open the console to sign in / verify',
        fixes: [loginFix],
      });
    } else {
      const vers = st.versions.filter((x) => x.value).map((x) => ` · ${x.chipLabel} ${x.value}`).join('');
      axes.push({
        key: p, state: 'ok', label: `${p} ✓`,
        detail: st.loggedIn == null ? `installed (login not verified yet)${vers}` : `signed in${vers}`,
      });
    }
  }

  // Aggregate the per-axis fixes, deduped by action — first request wins
  // (axis order = priority), `primary` sticks if ANY requester flagged it.
  const fixes: VpsFix[] = [];
  for (const a of axes) {
    for (const f of a.fixes ?? []) {
      const existing = fixes.find((x) => x.action === f.action);
      if (existing) { existing.primary = existing.primary || f.primary; continue; }
      fixes.push({ ...f });
    }
  }

  return { agentStatus: status, errCode: code, axes, fixes };
}

// ── Availability for the launchers (Sidebar ＋ buttons, wizard rows) ─────────
// Same truth as the axes above, folded into "can I start something here, and
// if not: why (short) + which fix". Replaces the old claudeAvailability/
// codexAvailability duplicated in Sidebar + wizard.

/** Agent-layer availability only (ssh + charon-agent) — what a SHELL needs. */
export function agentAvailability(v: Vps): { ok: boolean; reason: string; fix?: VpsFix } {
  const h = diagnoseVps(v);
  if (h.agentStatus === 'ok') return { ok: true, reason: 'agent up' };
  const reasons: Record<string, string> = {
    'ssh-auth': 'SSH key refused',
    'ssh-hostkey': 'SSH host key changed',
    'ssh-unreachable': 'machine unreachable (SSH)',
    'daemon-down': 'agent stopped',
  };
  const reason =
    h.agentStatus === 'missing' ? 'agent not installed'
    : h.agentStatus === 'unknown' ? 'agent not verified'
    : reasons[h.errCode ?? ''] ?? 'agent unreachable';
  // The blocking fix is agent-level → the first primary (install/refresh).
  const fix = h.fixes.find((f) => f.primary) ?? h.fixes[0];
  return { ok: false, reason, fix };
}

/**
 * What ONE backend's launcher button should DO on ONE VPS.
 *
 * There used to be two controls for the same fact: a greyed ＋ that said "not
 * signed in" and could not be pressed, plus a separate sign-in button beside
 * it. That reads as a dead end — the thing you want to click is disabled, and
 * the thing that helps is somewhere else. One button instead, whose MEANING
 * follows the state: ready ⇒ start a session; signed out ⇒ open the sign-in
 * modal, with a corner warning and a tooltip that says so.
 *
 * A missing RUNTIME deliberately stays un-clickable. Its repair is an install —
 * a long, mutating fleet operation — and a launcher that silently starts one
 * because someone aimed for "new session" is a different promise than this
 * button makes. The agent bar keeps offering it, next to the reason.
 */
export type BackendLauncher = {
  /** The click starts a session. */
  ready: boolean;
  /** The click opens this sign-in instead. Null when nothing safe can repair. */
  fix: VpsFix | null;
  /** Pressable at all. */
  enabled: boolean;
  /** Tooltip: the backend, then why it is not ready. */
  title: string;
  /** Draw the corner warning. */
  warn: boolean;
};

export function backendLauncher(v: Vps, kind: AgentKind, onEndpoint = false): BackendLauncher {
  const av = backendAvailability(v, kind, onEndpoint);
  if (av.ok) {
    return { ready: true, fix: null, enabled: true, title: av.endpoint ? av.reason : providerText.newAgent(kind), warn: false };
  }
  const signIn = av.fix && av.fix.action === PROVIDERS[kind].backend.login.action ? av.fix : null;
  return {
    ready: false,
    fix: signIn,
    enabled: !!signIn,
    title: signIn
      ? providerText.launchBlockedSignIn(kind)
      : providerText.launchBlocked(kind, av.reason),
    warn: true,
  };
}

/** `onEndpoint`: a saved custom endpoint exists for this backend. A session
 *  born on one runs on its credentials, so a missing sign-in no longer blocks
 *  (`endpoint: true` ⇒ the session MUST be created on an endpoint). */
export function backendAvailability(
  v: Vps,
  kind: AgentKind,
  onEndpoint = false,
): { ok: boolean; reason: string; fix?: VpsFix; endpoint?: true } {
  const agent = agentAvailability(v);
  if (!agent.ok) return agent;
  const d = PROVIDERS[kind];
  const b = d.backend;
  const st = providerBackendState(v as any, kind);
  // Reasons stay backend-NEUTRAL ('not installed', 'not signed in') — every
  // surface already names the backend (wizard "Codex: …" prefix, the provider
  // logo on the ＋ button), so "not signed in to Codex" read redundant.
  if (b.availability.blocksLaunch && st.available !== 1) {
    return {
      ok: false,
      reason: st.available === 0 ? 'not installed' : 'not detected (update the agent)',
      fix: { action: 'update', label: b.install.label, title: b.install.title },
    };
  }
  const loginBlocked = st.loggedIn === 0
    || (st.loggedIn == null && !b.loginUnknownIsUsable);
  if (loginBlocked && onEndpoint && supportsCustomEndpoint(kind)) {
    return { ok: true, endpoint: true, reason: `${providerText.newAgent(kind)} on a custom endpoint (no account signed in)` };
  }
  if (loginBlocked) {
    return {
      ok: false,
      reason: st.loggedIn === 0 ? 'not signed in' : 'login not verified',
      fix: { action: b.login.action, label: b.login.label, title: b.login.title },
    };
  }
  return { ok: true, reason: `new ${d.label} agent on this machine` };
}

// ── Chips renderer (shared look between DataModal / wizard) ──────────────────
// Each chip is IMMEDIATELY followed by its own fix button(s): problem → fix,
// left to right — never a detached button cluster at the end of the row.
export function VpsHealthChips({ health, onFix, busy, omitFixActions }: {
  health: VpsHealth;
  onFix?: (action: VpsFixAction) => void;
  // Actions currently running (spinner label + disabled).
  busy?: Partial<Record<VpsFixAction, boolean>>;
  // Fix actions the host surface already covers with its own button
  // (e.g. the DataModal's permanent "login" button) — chips stay, buttons drop.
  omitFixActions?: VpsFixAction[];
}) {
  return (
    <div className="vh-row">
      {health.axes.map((a) => (
        <span key={a.key} className="vh-pair">
          <SetChip tone={CHIP_TONE[a.state]} title={a.detail}>{a.state === 'ok' && <IconTick />}{plainLabel(a.label)}</SetChip>
          {onFix && (a.fixes ?? [])
            .filter((f) => !omitFixActions?.includes(f.action))
            .map((f) => (
              <button
                key={`${a.key}-${f.action}`}
                type="button"
                className={`st-btn sm${f.primary ? ' primary' : ''}`}
                disabled={!!busy?.[f.action]}
                title={f.title}
                onClick={(e) => { e.stopPropagation(); onFix(f.action); }}
              >{busy?.[f.action] ? '…' : plainLabel(f.label)}</button>
            ))}
        </span>
      ))}
    </div>
  );
}

const CHIP_TONE = { ok: 'ok', warn: 'warn', err: 'err', unk: 'off' } as const;

/** A label as a modal says it: "claude ✓" → "Claude", "⇪ update" → "Update"
 *  (the chip's colour and the button already say the rest). */
export function plainLabel(label: string): string {
  let words = label.replace(/^[^\p{L}]+|[^\p{L}\p{N})]+$/gu, '').replace(/^ssh\b/, 'SSH');
  for (const p of SESSION_PROVIDERS) words = words.replace(new RegExp(`\\b${p}\\b`), providerName(p));
  return words.replace(/^./, (c) => c.toUpperCase());
}

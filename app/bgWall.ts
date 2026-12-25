// The background-work wall's pure parts (`BgWall.tsx` and its pieces draw):
// what an agent is doing from its public transcript, the log file a command
// writes to, the packed lanes of the strip.
import type { AgentActivity } from '@/lib/subagentActivity';
import { summarizeAgentActivity } from '@/lib/subagentActivity';
import { commandOutputText } from './backgroundOutput';

// ── an agent's steps ─────────────────────────────────────────────────────────

export type StepKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'agent' | 'tool' | 'say' | 'think';
export type PeekLine = { sign: '+' | '-' | ' '; text: string };
export type AgentStep = {
  id: string; kind: StepKind; name: string;
  /** A path, a pattern, a command's description, the text it wrote. */
  target: string;
  /** `target` is a file: its folder is dimmed. */
  file: boolean;
  at: number | null; end: number | null; failed: boolean;
  /** Over its shoulder: the diff it makes, the last lines it got. */
  peek: PeekLine[] | null;
};

/** Every provider's tool names in one small vocabulary (icon and colour). */
export function stepKind(name: string | undefined): StepKind {
  const n = (name ?? '').toLowerCase();
  if (/^(agent|task|sendmessage|agents\/.*)$/.test(n)) return 'agent';
  if (n.startsWith('mcp__') || n.includes('/')) return 'tool';
  if (/^web|fetch|browser/.test(n)) return 'web';
  if (/edit|write|patch|replace|create_file|delete_file/.test(n) && n !== 'todowrite') return 'edit';
  if (/bash|shell|exec|command|terminal|monitor/.test(n)) return 'run';
  if (/^(read|view|notebookread)/.test(n)) return 'read';
  if (/grep|glob|search|find|^ls$|^list/.test(n)) return 'search';
  return 'tool';
}

const PEEK_LINES = 6;
const PEEK_CHARS = 220;
const cut = (s: string) => (s.length > PEEK_CHARS ? `${s.slice(0, PEEK_CHARS)}…` : s);

/** An edit as its first changed lines: common head and tail dropped. */
function diffPeek(before: string, after: string): PeekLine[] {
  const a = before.split('\n'), b = after.split('\n');
  while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
  while (a.length && b.length && a[a.length - 1] === b[b.length - 1]) { a.pop(); b.pop(); }
  const dels = a.slice(0, b.length ? PEEK_LINES / 2 : PEEK_LINES);
  return [...dels.map((text) => ({ sign: '-' as const, text: cut(text) })),
    ...b.slice(0, PEEK_LINES - dels.length).map((text) => ({ sign: '+' as const, text: cut(text) }))];
}

function peekOf(e: AgentActivity, result: AgentActivity | undefined, kind: StepKind): PeekLine[] | null {
  if (kind === 'edit' && e.detail) {
    if (e.name === 'Write') return e.detail.split('\n').slice(0, PEEK_LINES).map((text) => ({ sign: '+', text: cut(text) }));
    try {
      const d = JSON.parse(e.detail);
      if (typeof d.old_string === 'string' && typeof d.new_string === 'string') return diffPeek(d.old_string, d.new_string);
    } catch { /* a capped or foreign shape: no preview */ }
    return null;
  }
  if (kind === 'run' && result?.content) {
    // Its end only: a result can be megabytes.
    const lines = commandOutputText(result.content.slice(-8_000)).split('\n').filter((l) => l.trim());
    return lines.length ? lines.slice(-PEEK_LINES).map((text) => ({ sign: ' ', text: cut(text) })) : null;
  }
  return null;
}

const ms = (at: string | null | undefined) => { const n = at ? Date.parse(at) : NaN; return Number.isFinite(n) ? n : null; };

/** A path inside the session's folder, without that folder. */
export function relativeTo(cwd: string | null, path: string): string {
  const root = cwd && cwd !== '/' ? `${cwd.replace(/\/$/, '')}/` : null;
  return root && path.startsWith(root) ? path.slice(root.length) : path;
}

/** What an agent did, oldest first: its calls and what it wrote. */
export function agentSteps(entries: AgentActivity[], cwd: string | null): AgentStep[] {
  const calls = new Map(summarizeAgentActivity(entries).calls.map((c) => [c.id, c]));
  return entries.flatMap((e): AgentStep[] => {
    if (e.kind === 'tool') {
      const kind = stepKind(e.name), result = calls.get(e.id)?.result;
      const target = e.target || e.file || e.name || '';
      const at = ms(e.at);
      return [{ id: e.id, kind, name: e.name ?? '', target: e.file ? relativeTo(cwd, target) : target, file: !!e.file && target === e.file,
        at, end: result ? ms(result.at) ?? at : null, failed: result?.error === true, peek: peekOf(e, result, kind) }];
    }
    if (e.kind === 'tool_result') return [];
    // One line of it: its Markdown marks are noise there.
    const text = (e.content ?? '').slice(0, 2_000).replace(/[*`]+|^#+ /gm, '').replace(/\s+/g, ' ').trim();
    const at = ms(e.at);
    return text ? [{ id: e.id, kind: 'say', name: '', target: text.slice(0, 300), file: false, at, end: at, failed: false, peek: null }] : [];
  });
}

/** Calls sent together start within this of each other. */
const PARALLEL_MS = 2_000;

/** What it is on now: its open call, else it is thinking since its last step. */
export function agentNow(steps: AgentStep[]): { step: AgentStep | null; since: number | null } {
  const last = steps[steps.length - 1];
  if (!last) return { step: null, since: null };
  // An older call with no result is a lost one, never the current one.
  const open = steps.findLast((s) => s.end == null && (last.at == null || s.at == null || s.at >= last.at - PARALLEL_MS));
  return open ? { step: open, since: open.at } : { step: null, since: last.end ?? last.at };
}

// ── a command's log file ─────────────────────────────────────────────────────

const WORD = `"[^"\\n]+"|'[^'\\n]+'|[^\\s;|&<>()"']+`;

/** The files a shell command sends its output to, the likeliest first. A
 *  command run as `x > run.log 2>&1` reports nothing by itself: its log is
 *  what there is to watch. Only what is written in the command is followed:
 *  literal paths, and variables it sets itself to a literal. */
export function logTargets(command: string | null | undefined): string[] {
  if (!command || !/>|\btee\b/.test(command)) return [];
  // A heredoc's body is a file's text, not shell.
  const shell = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g, '$3').slice(0, 20_000);
  const vars = new Map<string, string>();
  for (const m of shell.matchAll(new RegExp(`(?:^|[\\s;&(])([A-Za-z_]\\w*)=(${WORD})`, 'g'))) {
    const value = m[2].replace(/^['"]|['"]$/g, '');
    if (!/[$`*]/.test(value)) vars.set(m[1], value);
  }
  const out: string[] = [], err: string[] = [];
  const add = (list: string[], raw: string) => {
    const path = raw.replace(/^['"]|['"]$/g, '').replace(/\$\{?(\w+)\}?/g, (all, name) => vars.get(name) ?? all);
    if (/[$`*?{}]/.test(path) || path.startsWith('/dev/') || path.startsWith('~')) return;
    // A comparison in quoted code (`a > 0.5`) is no path.
    if (!/[/.]/.test(path) || /^[\d.]+$/.test(path)) return;
    // Relative to a folder the command may have changed: unknown.
    if (!path.startsWith('/') && /(?:^|[\s;&(])cd\s/.test(shell)) return;
    if (!list.includes(path)) list.unshift(path);
  };
  for (const m of shell.matchAll(new RegExp(`(^|[^<>=-])(&|\\d)?>>?\\s*(${WORD})`, 'g'))) {
    // `cat > script <<EOF`, `echo $! > pid`: a file it makes, not a log.
    const step = shell.slice(0, m.index + m[1].length).split(/[;\n&|({]/).pop()!;
    if (!/^\s*(?:\w+=\S+\s+)*(?:cat|echo|printf)\b/.test(step)) add(m[2] === '2' ? err : out, m[3]);
  }
  for (const m of shell.matchAll(new RegExp(`\\btee\\s+(?:-a\\s+)?(${WORD})`, 'g'))) add(out, m[1]);
  return [...out, ...err.filter((p) => !out.includes(p))].slice(0, 3);
}

// ── the strip's lanes ────────────────────────────────────────────────────────

export type PackSpan = { start: number; end: number | null; /** Never merged with others: a failure. */ keep?: boolean };
export type PackedBar<T> = { start: number; end: number | null; items: T[] };

/** Spans on as few lanes as they need. Past `maxLanes`, ended ones share a bar
 *  with their neighbour (a day of short commands stays a few lanes high); what
 *  runs and what failed always has a bar of its own. `minMs`: the time a bar's
 *  smallest width stands for. */
export function packLanes<T extends PackSpan>(spans: readonly T[], minMs: number, maxLanes: number): PackedBar<T>[][] {
  const lanes: Array<{ bars: PackedBar<T>[]; free: number }> = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const free = s.end == null ? Infinity : Math.max(s.end, s.start + minMs) + minMs * 0.3;
    const lane = lanes.find((l) => l.free <= s.start);
    if (lane) { lane.bars.push({ start: s.start, end: s.end, items: [s] }); lane.free = free; continue; }
    if (lanes.length >= maxLanes && s.end != null && !s.keep) {
      const host = lanes.filter((l) => l.free !== Infinity && !l.bars[l.bars.length - 1].items[0].keep)
        .reduce<(typeof lanes)[number] | null>((m, l) => (!m || l.free < m.free ? l : m), null);
      if (host) {
        const bar = host.bars[host.bars.length - 1];
        bar.items.push(s); bar.end = Math.max(bar.end!, s.end); host.free = Math.max(host.free, free);
        continue;
      }
    }
    lanes.push({ bars: [{ start: s.start, end: s.end, items: [s] }], free });
  }
  return lanes.map((l) => l.bars);
}

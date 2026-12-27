import { json } from '@/lib/server/http/json';
import Anthropic from '@anthropic-ai/sdk';
import { eq } from 'drizzle-orm';
import { db, vps } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { getSetting } from '@/lib/server/hub/settings';
import { getGitDiff, getGitWorkspace } from '@/lib/server/hub/git';
import type { GitMessageResponse } from '@/lib/types/api';

// POST /api/vps/[id]/git/message  { cwd, paths[] | all }
//
// Draft a commit message for the selected changes — the ✨ button in the git
// tab. This is the one place in the panel that spends money, and the one thing
// a plain `git` client cannot do.
//
// It runs HUB-side against `claude.api_key` rather than through the session's
// own model: asking the running session would pollute the transcript and wake
// a sleeping one, and the OAuth token the sessions use cannot call
// api.anthropic.com anyway (§14.43 — verified, don't re-test).
//
// Two things make the output actually usable instead of generic:
//  - the repo's own last few commit subjects go in the prompt, so the draft
//    matches the local convention (scope, mood, length) rather than a
//    textbook one. They cost one extra `git log` and are fetched ONLY here.
//  - real diff hunks, not just filenames — a message written from a file list
//    can only ever restate the file list.
const MODEL = 'claude-sonnet-5-6';
// Bounded on purpose: this is a summary task, and a 400-file changeset would
// otherwise cost more than the commit is worth. The prompt says the sample was
// truncated so the model doesn't overstate its coverage.
const MAX_FILES_DIFFED = 20;
const MAX_TOTAL_DIFF_CHARS = 60_000;
const MAX_PER_FILE_CHARS = 12_000;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const { id } = await params;
  const [v] = db.select().from(vps).where(eq(vps.id, id)).all();
  if (!v) return Response.json({ error: 'vps not found' }, { status: 404 });

  let cwd = '';
  let paths: string[] = [];
  let all = false;
  let repo: string | null = null;
  try {
    const body = await req.json();
    cwd = String(body?.cwd ?? '');
    paths = Array.isArray(body?.paths) ? body.paths.map(String) : [];
    all = !!body?.all;
    // Which checkout, when the cwd holds several (§14.83).
    repo = body?.repo ? String(body.repo) : null;
  } catch { /* empty */ }
  if (!cwd) return Response.json({ ok: false, error: 'cwd required' }, { status: 400 });

  const apiKey = getSetting('claude.api_key');
  if (!apiKey) {
    return json<GitMessageResponse>({
      ok: false,
      error: 'no API key — add claude.api_key in Settings to draft commit messages',
    });
  }

  const ws = await getGitWorkspace(id, cwd, { includeRecent: true });
  // With several checkouts under one cwd the draft is for ONE of them: match
  // the caller's repo, and fall back to the only entry when there is one.
  const status = (repo && ws.repos.find((r) => r.root === repo)) || (ws.repos.length === 1 ? ws.repos[0] : null);
  if (!ws.ok || !status?.isRepo) {
    return json<GitMessageResponse>({
      ok: false, error: ws.error || status?.error || 'not a git repository',
    });
  }
  const selected = all
    ? status.files
    : status.files.filter((f) => paths.includes(f.path));
  if (selected.length === 0) {
    return json<GitMessageResponse>({ ok: false, error: 'no files selected' });
  }

  // Diffs one file at a time (the only shape the agent exposes — §14.41), in
  // selection order, until the budget runs out. Sequential rather than
  // parallel: each is a git subprocess on the VPS and the whole point is to
  // stay cheap next to the model call that follows.
  const parts: string[] = [];
  let budget = MAX_TOTAL_DIFF_CHARS;
  let diffed = 0;
  for (const f of selected.slice(0, MAX_FILES_DIFFED)) {
    if (budget <= 0) break;
    if (f.binary) continue;
    const d = await getGitDiff(id, cwd, f.path, status.root);
    if (!d.ok || !d.patch) continue;
    const patch = d.patch.length > MAX_PER_FILE_CHARS
      ? d.patch.slice(0, MAX_PER_FILE_CHARS) + '\n… (diff truncated)\n'
      : d.patch;
    parts.push(patch);
    budget -= patch.length;
    diffed++;
  }

  const fileList = selected
    .map((f) => `${f.status} ${f.path}${f.added != null ? ` (+${f.added} −${f.deleted ?? 0})` : ''}`)
    .join('\n');
  const omitted = selected.length - diffed;
  const convention = (status.recentSubjects ?? []).length
    ? `Recent commit subjects from this repository — match their convention (prefix, scope, mood, length):\n${status.recentSubjects!.map((x) => `- ${x}`).join('\n')}`
    : 'No commit history available; use the Conventional Commits convention.';

  const prompt = [
    `Write the commit message for the change below, in the repository at ${status.root}.`,
    '',
    convention,
    '',
    `Files in this commit (${selected.length}):`,
    fileList,
    omitted > 0 ? `\n(${omitted} of these are not included in the diff sample below.)` : '',
    '',
    'Diff:',
    '```diff',
    parts.join('\n'),
    '```',
  ].join('\n');

  const client = new Anthropic({ apiKey });
  try {
    const res = await client.beta.messages.create({
      model: MODEL,
      // A diff about security can trip the safeguards: another model then
      // answers inside the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      max_tokens: 8000,
      output_config: {
        // Short, scoped summarization: `low` keeps the ✨ button feeling
        // instant. Thinking cannot be turned off on this model.
        effort: 'low',
        // STRUCTURED, not prose: the answer is pasted verbatim into a commit,
        // so a fence or a preamble would land in the repository history. (A
        // forced tool call, the older way, is a 400 on this model.)
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: {
              subject: { type: 'string', description: 'Under 72 chars, imperative mood, says WHY.' },
              body: { type: 'string', description: 'One to three short lines, or empty when the subject says it all.' },
            },
            required: ['subject', 'body'],
            additionalProperties: false,
          },
        },
      },
      system: [
        'You write git commit messages, in plain text: no code fences, no commentary.',
        'A subject line under 72 characters, in the imperative mood, describing WHY the',
        'change was made rather than restating the diff. Then, only if the change genuinely',
        'needs it, a blank line and a short body of one to three lines.',
        'Never invent a ticket number, a co-author, or a rationale the diff does not support.',
      ].join('\n'),
      messages: [{ role: 'user', content: prompt }],
    });

    if (res.stop_reason === 'refusal') {
      return json<GitMessageResponse>({ ok: false, error: 'the model declined this diff' });
    }
    // Only a complete answer is read: `max_tokens` cuts the JSON short, and
    // `schema_enforcement_failed` is one that never fitted the schema.
    if (res.stop_reason !== 'end_turn') {
      return json<GitMessageResponse>({ ok: false, error: 'no usable answer — try again' });
    }
    const answer = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').at(-1)?.text ?? '';
    const { subject, body } = JSON.parse(answer || '{}') as { subject?: unknown; body?: unknown };
    const text = [subject, body].map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean).join('\n\n');
    if (!text) return json<GitMessageResponse>({ ok: false, error: 'empty response' });
    return json<GitMessageResponse>({ ok: true, message: text });
  } catch (e: unknown) {
    // Typed SDK errors so the UI can say something actionable rather than
    // "request failed" — a bad key and a rate limit need different fixes.
    if (e instanceof Anthropic.AuthenticationError) {
      return json<GitMessageResponse>({ ok: false, error: 'the API key was rejected — check claude.api_key in Settings' });
    }
    if (e instanceof Anthropic.RateLimitError) {
      return json<GitMessageResponse>({ ok: false, error: 'rate-limited by the API — try again shortly' });
    }
    const msg = e instanceof Error ? e.message : String(e);
    return json<GitMessageResponse>({ ok: false, error: msg.slice(0, 200) });
  }
}

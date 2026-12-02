'use client';
// One edited file's diff card: the session edits tab and the Memory tab
// (a note the agent rewrote) draw the same thing. The diff is computed and
// drawn once the card nears the panel's viewport (§14.38).
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPatch } from 'diff';
import type { EditSnapshot } from './sessionTypes';

/** A diff past this is computed off the click (`callback` mode, sliced by the
 *  library) instead of in one go. */
const QUICK_DIFF_MS = 40;
/** Lines drawn per card until asked: the box shows ~25 of them anyway. */
const DIFF_LINES_SHOWN = 400;

// One card's diff per task, in the order they come into view: a tab opened on
// a session with dozens of edits used to diff and lay out every one of them
// inside the click (§14.38).
const diffJobs: Array<{ run: () => void; dead: boolean }> = [];
let diffPumping = false;
function pumpDiffs() {
  diffPumping = true;
  setTimeout(() => {
    const job = diffJobs.shift();
    if (job && !job.dead) job.run();
    if (diffJobs.length) pumpDiffs(); else diffPumping = false;
  }, 0);
}
function scheduleDiff(run: () => void): () => void {
  const job = { run, dead: false };
  diffJobs.push(job);
  if (!diffPumping) pumpDiffs();
  return () => { job.dead = true; };
}

/** A computed diff per snapshot (the objects live as long as the session's
 *  state): reopening the tab draws, it does not diff again. */
const patchCache = new WeakMap<EditSnapshot, string>();

// A diff past QUICK_DIFF_MS finishes in a worker (app/diffWorker.ts), at full
// speed and off the page's thread. No worker (it failed to load): the
// library's own sliced mode, slow but never blocking.
let diffWorker: Worker | null | undefined;
let diffAskId = 0;
const diffAsks = new Map<number, { ask: { filePath: string; before: string; after: string }; done: (patch: string) => void }>();
function slicedDiff(filePath: string, before: string, after: string, done: (patch: string) => void) {
  createPatch(filePath, before, after, '', '', { context: 3, callback: (patch: string | undefined) => done(patch ?? '') });
}
function diffOffThread(filePath: string, before: string, after: string, done: (patch: string) => void) {
  if (diffWorker === undefined) {
    try {
      diffWorker = new Worker(new URL('./diffWorker.ts', import.meta.url), { type: 'module' });
      diffWorker.onmessage = (ev: MessageEvent<{ id: number; patch: string }>) => {
        const ask = diffAsks.get(ev.data.id);
        diffAsks.delete(ev.data.id);
        ask?.done(ev.data.patch);
      };
      diffWorker.onerror = () => {
        diffWorker?.terminate();
        diffWorker = null;
        const waiting = [...diffAsks.values()];
        diffAsks.clear();
        for (const { ask, done } of waiting) slicedDiff(ask.filePath, ask.before, ask.after, done);
      };
    } catch { diffWorker = null; }
  }
  if (!diffWorker) { slicedDiff(filePath, before, after, done); return; }
  const id = ++diffAskId;
  diffAsks.set(id, { ask: { filePath, before, after }, done });
  diffWorker.postMessage({ id, filePath, before, after });
}

/** One edit: its diff is computed and drawn once the card nears the panel's
 *  viewport, so opening the tab costs what is on screen. */
export const EditCard = memo(function EditCard({ edit: e, label, isPair, missing, onNeed, busy, onSplit, onRevert }: {
  edit: EditSnapshot;
  /** Shown instead of the full path (which stays its tooltip). */
  label?: string;
  isPair: boolean;
  /** The hub had no content for it. */
  missing: boolean;
  onNeed?: (paths: string[]) => void;
  busy: boolean;
  onSplit: (edit: EditSnapshot) => void;
  onRevert: (filePath: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  const [diffed, setDiffed] = useState<string | null>(() => (isPair ? patchCache.get(e) ?? null : null));
  const [allLines, setAllLines] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    // Root = the panel's scroller: a margin on the window would not reach
    // the cards its overflow clips.
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) { setNear(true); io.disconnect(); }
    }, { root: el.closest('.tp-body'), rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  // Content is fetched when the card nears the viewport, a batch per tick.
  const hasContent = e.before != null || e.after != null;
  useEffect(() => {
    if (near && !hasContent && !missing) onNeed?.([e.filePath]);
  }, [near, hasContent, missing, onNeed, e.filePath]);

  useEffect(() => {
    if (!near || !isPair || diffed != null || !hasContent) return;
    let live = true;
    const before = e.before ?? '';
    const after = e.after ?? '';
    const done = (patch: string) => {
      patchCache.set(e, patch);
      if (live) setDiffed(patch);
    };
    const cancel = scheduleDiff(() => {
      const quick = createPatch(e.filePath, before, after, '', '', { context: 3, timeout: QUICK_DIFF_MS });
      if (quick !== undefined) done(quick);
      else diffOffThread(e.filePath, before, after, done);
    });
    return () => { live = false; cancel(); };
  }, [near, isPair, diffed, e, hasContent]);

  // A backend's own patch needs no diffing, only drawing. A cached diff gives
  // the counts at once; the lines wait for the card to near the viewport.
  const patch = !hasContent ? null : isPair ? diffed : (near ? (e.after ?? '') : null);
  const stats = useMemo(() => (patch == null ? null : countDiff(patch)), [patch]);
  const body = useMemo(() => {
    if (patch == null || !near) return null;
    const lines = isPair ? patch.split('\n').slice(4) : patch.split('\n'); // createPatch's 4-line header
    const shown = allLines ? lines : lines.slice(0, DIFF_LINES_SHOWN);
    return { nodes: isPair ? renderDiffLines(shown) : renderRawPatchLines(shown), hidden: lines.length - shown.length };
  }, [patch, near, isPair, allLines]);

  return (
    <div ref={ref} className="diff-card">
      <div className="diff-head">
        <div className="diff-path-row">
          <span className="path" title={label ? e.filePath : undefined}>{label ?? e.filePath}</span>
        </div>
        <div className="diff-meta-row">
          <span className="stats">
            <span className="add">+{stats ? stats.add : '…'}</span>
            <span className="del">−{stats ? stats.del : '…'}</span>
          </span>
          {isPair && (
            <>
              <button className="compare" disabled={!hasContent} onClick={() => onSplit(e)} title="compare side by side">⇄ split</button>
              <button className="revert" disabled={busy || e.truncated || !hasContent}
                title={e.truncated ? 'Cannot safely restore a truncated snapshot' : 'Restore this exact snapshot if the file has not changed since'}
                onClick={() => onRevert(e.filePath)}>
                {busy ? '…' : 'revert'}
              </button>
            </>
          )}
        </div>
      </div>
      {e.truncated && <div className="warn">⚠ truncated snapshot (file &gt; 256KB)</div>}
      {isPair && hasContent && e.before == null && <div className="note">new file (Write)</div>}
      <pre className="diff-body" aria-busy={body || missing ? undefined : true}>
        {body ? body.nodes : <span className="dline ctx">{missing ? 'no diff available' : '…'}</span>}
      </pre>
      {body && body.hidden > 0 && (
        <button type="button" className="tp-more" onClick={() => setAllLines(true)}>
          {body.hidden} more lines
        </button>
      )}
    </div>
  );
});

// ── Helpers ────────────────────────────────────────────────────────────────
function countDiff(patch: string): { add: number; del: number } {
  let add = 0, del = 0;
  for (const l of patch.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) add++;
    else if (l.startsWith('-') && !l.startsWith('---')) del++;
  }
  return { add, del };
}

function renderDiffLines(lines: string[]): React.ReactNode {
  return lines.map((l, i) => {
    let cls = 'ctx';
    if (l.startsWith('+')) cls = 'add';
    else if (l.startsWith('-')) cls = 'del';
    else if (l.startsWith('@@')) cls = 'hunk';
    return <span key={i} className={`dline ${cls}`}>{l + '\n'}</span>;
  });
}

// Render a Codex-supplied unified diff verbatim (Codex already produces the
// patch — we must NOT re-diff it). Classifies every line: file/patch headers
// dimmed, @@ hunks highlighted, +/− add/del. No fixed header slice (Codex
// patches don't share createPatch's exact 4-line preamble).
function renderRawPatchLines(lines: string[]): React.ReactNode {
  return lines.map((l, i) => {
    let cls = 'ctx';
    if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ') || l.startsWith('*** ')) cls = 'meta';
    else if (l.startsWith('@@')) cls = 'hunk';
    else if (l.startsWith('+')) cls = 'add';
    else if (l.startsWith('-')) cls = 'del';
    return <span key={i} className={`dline ${cls}`}>{l + '\n'}</span>;
  });
}

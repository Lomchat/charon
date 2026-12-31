'use client';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { BgTaskCallResponse } from '@/lib/types/api';
import { backgroundWorkText as text } from '@/lib/providerText';
import { fromBase64, cutToLineStart } from './byteText';
import { backgroundOutputPath, backgroundOutputText, commandOutputText } from './backgroundOutput';
import { logTargets } from './bgWall';

const POLL_MS = 3_000;
/** A log's last write may trail its command's end. */
const LATE_MS = 5_000;

type Read = { bytes: Uint8Array; offset: number; mtimeMs: number };

async function readTail(vpsId: string, cwd: string | null, path: string, bytes: number): Promise<Read | string> {
  const at = backgroundOutputPath(path, cwd);
  if (!at) return text.unavailablePath;
  try {
    const r = await api.fsReadRange(vpsId, at.root, at.path, -bytes, bytes);
    if (!r.ok || r.data == null) return r.error || text.outputError;
    // `version` = dev:inode:size:mtime_ns, in hex (fsnav.py).
    const mtime = r.version?.split(':')[3];
    return { bytes: fromBase64(r.data), offset: r.offset ?? 0, mtimeMs: mtime ? Number(BigInt(`0x${mtime}`) / 1_000_000n) : 0 };
  } catch (err) {
    return err instanceof Error ? err.message : text.outputError;
  }
}

/** The end of a task's output file, followed while it runs, one bounded read
 *  at a time through the agent channel. A command that sent its output to a
 *  log of its own (`x > run.log`) has an empty output file until it ends:
 *  the log is followed instead, if this run wrote it. An ended call with no
 *  file at all answered in the conversation: that is read, once. */
export function useOutputTail({ sessionId, taskId, vpsId, cwd, outputFile, command: line, startMs, endMs, running, bytes, plain, paused }: {
  sessionId: string; taskId?: string;
  vpsId: string; cwd: string | null; outputFile?: string | null;
  /** The command line, to find its log. */
  command?: string | null;
  startMs?: number; endMs?: number | null;
  running: boolean; bytes: number;
  /** A program's own bytes, not a transcript. */
  plain: boolean;
  /** Read at each poll: scrolled up, off screen. */
  paused: { readonly current: boolean };
}) {
  // An ordinary call that lasted: no file, its output is the call's answer.
  const [call, setCall] = useState<BgTaskCallResponse | null>(null);
  const asks = plain && !!taskId && !running && (!outputFile || !line);
  useEffect(() => {
    if (!asks) return;
    const controller = new AbortController();
    api.getBgTaskCall(sessionId, taskId!, controller.signal).then(setCall, () => setCall({ command: null, result: null }));
    return () => controller.abort();
  }, [asks, sessionId, taskId]);
  const command = line ?? call?.command ?? null;
  const [state, setState] = useState({ content: '', log: null as string | null, error: '', loading: !!outputFile });
  const wake = useRef<(() => void) | null>(null);
  useEffect(() => {
    const logs = plain && startMs != null ? logTargets(command) : [];
    if (!outputFile && !logs.length) { setState((s) => (s.loading ? { ...s, loading: false } : s)); return; }
    let disposed = false, busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let log: string | null = null;
    const decode = (r: Read) => {
      const cut = r.offset > 0 ? cutToLineStart(r.bytes).bytes : r.bytes;
      // One endless line (a progress bar) still shows its tail.
      const decoded = new TextDecoder().decode(plain && !cut.length ? r.bytes : cut);
      return plain ? commandOutputText(decoded) : backgroundOutputText(decoded);
    };
    /** Written by THIS run: not a leftover, nor a later run's. */
    const ours = (r: Read) => r.mtimeMs >= startMs! - 1_000 && (endMs == null || r.mtimeMs <= endMs + LATE_MS);
    const read = async (): Promise<{ content: string; log: string | null; error: string }> => {
      let error = '';
      if (log && running) {
        const r = await readTail(vpsId, cwd, log, bytes);
        if (typeof r !== 'string' && r.bytes.length) return { content: decode(r), log, error };
        log = null;
      }
      if (outputFile) {
        const r = await readTail(vpsId, cwd, outputFile, bytes);
        if (typeof r === 'string') error = r;
        else if (r.bytes.length) return { content: decode(r), log: null, error };
      }
      for (const path of logs) {
        const r = await readTail(vpsId, cwd, path, bytes);
        if (typeof r === 'string' || !r.bytes.length || !ours(r)) continue;
        log = path;
        return { content: decode(r), log: path, error: '' };
      }
      return { content: '', log: null, error };
    };
    const poll = async () => {
      if (disposed || busy) return;
      clearTimeout(timer);
      if (document.visibilityState === 'visible' && !paused.current) {
        busy = true;
        const next = await read();
        busy = false;
        if (disposed) return;
        // A read finishing while the reader scrolls must not replace the text.
        setState((s) => {
          const kept = paused.current ? { ...s, loading: false } : { ...next, content: next.content || s.content, loading: false };
          return s.content === kept.content && s.log === kept.log && s.error === kept.error && s.loading === kept.loading ? s : kept;
        });
        if (!running) return;
      }
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    wake.current = () => void poll();
    void poll();
    return () => { disposed = true; clearTimeout(timer); wake.current = null; };
  }, [vpsId, cwd, outputFile, command, startMs, endMs, running, bytes, plain, paused]);
  const answered = !state.content && !outputFile && call?.result ? commandOutputText(call.result) : '';
  return { ...state, content: state.content || answered, command, loading: state.loading || (asks && !call), refresh: () => wake.current?.() };
}

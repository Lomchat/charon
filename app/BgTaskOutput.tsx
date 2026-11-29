'use client';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { backgroundWorkText as text } from '@/lib/providerText';
import { fromBase64, cutToLineStart } from './byteText';
import BgAgentActivity from './BgAgentActivity';
import { backgroundOutputPath, backgroundOutputText, commandOutputText, prettyOutputJson } from './backgroundOutput';

const TAIL_BYTES = 128 * 1024;

/** Mounted only for the inspected node. One bounded read at a time, through
 * the existing agent channel; no file polling while reading earlier output. */
function LegacyBgTaskOutput({ vpsId, cwd, outputFile, preview, running, emptyHint, plain }: {
  sessionId: string; emptyHint?: string; plain?: boolean; nativeAgentId?: string; workflowTask?: string; workflowLabel?: string; workflowPhase?: string;
  vpsId: string; cwd: string | null; outputFile?: string | null; preview?: string | null; running: boolean;
}) {
  const [fileText, setFileText] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(!!outputFile);
  const [following, setFollowing] = useState(true);
  const follow = useRef(true);
  const scroll = useRef<HTMLDivElement>(null);
  const wake = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!outputFile) return;
    const at = backgroundOutputPath(outputFile, cwd);
    if (!at) { setLoading(false); setError(text.unavailablePath); return; }
    let disposed = false, busy = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (disposed || busy) return;
      clearTimeout(timer);
      if (document.visibilityState !== 'visible' || !follow.current) {
        timer = setTimeout(poll, 3000); return;
      }
      busy = true;
      try {
        const result = await api.fsReadRange(vpsId, at.root, at.path, -TAIL_BYTES, TAIL_BYTES);
        if (!result.ok || result.data == null) throw new Error(result.error || text.outputError);
        const bytes = fromBase64(result.data);
        const cut = (result.offset ?? 0) > 0 ? cutToLineStart(bytes).bytes : bytes;
        // One endless line (a progress bar) still shows its tail.
        const window = plain && !cut.length ? bytes : cut;
        const decoded = new TextDecoder().decode(window);
        const next = plain ? commandOutputText(decoded) : backgroundOutputText(decoded);
        if (disposed) return;
        // A request finishing while the reader scrolls must not replace it.
        if (follow.current) setFileText(next);
        setError('');
      } catch (err) {
        if (!disposed) setError(err instanceof Error ? err.message : text.outputError);
      } finally {
        busy = false;
        if (!disposed) { setLoading(false); if (running) timer = setTimeout(poll, 3000); }
      }
    };
    wake.current = () => void poll();
    void poll();
    return () => { disposed = true; controller.abort(); clearTimeout(timer); wake.current = null; };
  }, [vpsId, cwd, outputFile, running, plain]);
  const content = fileText || (plain ? preview || '' : prettyOutputJson(preview || ''));
  useLayoutEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [content]);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const observer = new ResizeObserver(() => { if (follow.current) el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return <section className="bgc-output" aria-label={text.output}>
    {/* No source: the empty body says so, once. */}
    <header><span>{text.output}</span>{(outputFile || preview) && <span>{outputFile ? text.fileOutput : text.preview}</span>}</header>
    {error && <div className="tm-error">{text.outputError}: {error}</div>}
    <div className="bgc-output-scroll" ref={scroll} tabIndex={0} role="region" aria-label={text.output}
      onScroll={() => { const el = scroll.current!; follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32; setFollowing(follow.current); }}>
      <pre>{content || (loading ? text.loading : !outputFile && !preview ? emptyHint ?? text.noTaskOutput : text.waiting)}</pre>
    </div>
    <footer><span>{following ? text.tailHint : text.reading}</span>
      {!following && <button type="button" onClick={() => {
        follow.current = true; setFollowing(true);
        if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
        wake.current?.();
      }}>{text.latestAction}</button>}
    </footer>
    {!outputFile && preview && <p className="bgc-output-hint">{text.previewHint}</p>}
  </section>;
}
type Props = Parameters<typeof LegacyBgTaskOutput>[0] & { identity?: string; mission?: string | null };
/** A native sub-agent (Claude transcript, Codex thread) or a workflow node:
 *  the activity reader. Anything else: its output file or provider preview. */
function BgTaskOutput(props: Props) {
  if (props.workflowTask || props.nativeAgentId) return <BgAgentActivity
    sessionId={props.sessionId} task={props.workflowTask} label={props.workflowLabel} phase={props.workflowPhase}
    nativeAgent={props.nativeAgentId} running={props.running}
    identity={props.identity || props.workflowTask || props.nativeAgentId || ''} preview={props.preview} mission={props.mission} />;
  return <LegacyBgTaskOutput {...props} />;
}
export default memo(BgTaskOutput);

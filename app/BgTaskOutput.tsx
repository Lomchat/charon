'use client';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { backgroundWorkText as text } from '@/lib/providerText';
import BgAgentActivity from './BgAgentActivity';
import { prettyOutputJson } from './backgroundOutput';
import { useOutputTail } from './useOutputTail';

const TAIL_BYTES = 128 * 1024;

/** Mounted only for the inspected node. One bounded read at a time, through
 * the existing agent channel; no file polling while reading earlier output. */
function LegacyBgTaskOutput({ sessionId, taskId, vpsId, cwd, outputFile, preview, running, emptyHint, plain, command, startMs, endMs }: {
  sessionId: string; emptyHint?: string; plain?: boolean; nativeAgentId?: string; workflowTask?: string; workflowLabel?: string; workflowPhase?: string;
  vpsId: string; cwd: string | null; outputFile?: string | null; preview?: string | null; running: boolean;
  /** A command's line and times: its log is read when its output file is empty. */
  command?: string | null; startMs?: number; endMs?: number | null;
  /** …and its call, for one that has no output file. */
  taskId?: string;
}) {
  const [following, setFollowing] = useState(true);
  const follow = useRef(true);
  const paused = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const tail = useOutputTail({ sessionId, taskId, vpsId, cwd, outputFile, command, startMs, endMs, running, bytes: TAIL_BYTES, plain: !!plain, paused });
  const { error, loading } = tail;
  const content = tail.content || (plain ? preview || '' : prettyOutputJson(preview || ''));
  const setFollow = (on: boolean) => { follow.current = on; paused.current = !on; setFollowing(on); };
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
    <header><span>{text.output}</span>{(outputFile || preview || tail.log) && <span title={tail.log ?? undefined}>{tail.log ? tail.log.slice(tail.log.lastIndexOf('/') + 1) : outputFile ? text.fileOutput : text.preview}</span>}</header>
    {error && <div className="tm-error">{text.outputError}: {error}</div>}
    <div className="bgc-output-scroll" ref={scroll} tabIndex={0} role="region" aria-label={text.output}
      onScroll={() => { const el = scroll.current!; setFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 32); }}>
      <pre>{content || (loading ? text.loading : !outputFile && !preview ? emptyHint ?? text.noTaskOutput : running ? text.waiting : text.noOutput)}</pre>
    </div>
    <footer><span>{following ? text.tailHint : text.reading}</span>
      {!following && <button type="button" onClick={() => {
        setFollow(true);
        if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
        tail.refresh();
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
    nativeAgent={props.nativeAgentId} running={props.running} cwd={props.cwd}
    identity={props.identity || props.workflowTask || props.nativeAgentId || ''} preview={props.preview} mission={props.mission} />;
  return <LegacyBgTaskOutput {...props} />;
}
export default memo(BgTaskOutput);

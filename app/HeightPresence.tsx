'use client';
// A bar under the chat that opens and closes by height (motion.ts, §14.132):
// mounted while `show`, kept while it closes. The first render never animates
// (a session opened, a reload), nor does a kept-alive pane shown again: its
// effects re-run, the done-markers do not.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { collapse, growIn, motionOK, MOTION_MS } from './motion';

export function HeightPresence({ show, className, children }: {
  show: boolean;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [prevShow, setPrevShow] = useState(show);
  const [closing, setClosing] = useState(0);   // > 0: closing, the close's number
  const [opening, setOpening] = useState(0);   // the open's number (0: never opened here)
  if (prevShow !== show) {
    setPrevShow(show);
    if (show) {
      // Re-opened mid-close: it snaps back open, nothing grows from 0.
      if (closing) setClosing(0);
      else setOpening((n) => n + 1);
    } else if (motionOK()) {
      setClosing((n) => n + 1);
    }
  }

  const opened = useRef(0);
  useLayoutEffect(() => {
    if (!opening || opened.current === opening || !ref.current) return;
    opened.current = opening;
    growIn(ref.current);
  }, [opening]);

  const closed = useRef(0);
  const closeAnim = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    // Not closing (any more): a close cut short must not hold it at 0 px.
    if (!closing) { closeAnim.current?.cancel(); closeAnim.current = null; return; }
    if (closed.current === closing || !ref.current) return;
    closed.current = closing;
    closeAnim.current = collapse(ref.current);
  }, [closing]);
  // Unmount once closed: a timer, not `finished` (a hidden tab holds that).
  useEffect(() => {
    if (!closing) return;
    const t = setTimeout(() => setClosing((n) => (n === closing ? 0 : n)), MOTION_MS);
    return () => clearTimeout(t);
  }, [closing]);

  if (!show && !closing) return null;
  return <div ref={ref} className={className}>{children}</div>;
}

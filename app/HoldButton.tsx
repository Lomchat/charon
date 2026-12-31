'use client';
// A button that unlocks after 3 s under the pointer (§14.147), for what cannot
// be undone. The cursor becomes a ring that fills; full, the button lights up
// and answers a click. Leaving before the end starts over. A finger or
// Enter/Space held on it does the same. Never `disabled` meanwhile: a disabled
// button gets no pointer event.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconLock } from './icons';

export const HOLD_MS = 3000;
/** Above the finger that would hide it. */
const TOUCH_LIFT_PX = 58;

type Hold = { x: number; y: number; mouse: boolean };

export default function HoldButton({ disabled, onClick, icon, children }: {
  disabled?: boolean;
  onClick: () => void;
  /** Shown once unlocked, in the padlock's place. */
  icon?: ReactNode;
  children: ReactNode;
}) {
  const [armed, setArmed] = useState(false);
  const [hold, setHold] = useState<Hold | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ring = useRef<HTMLDivElement>(null);
  // The press that unlocked it is not the one that confirms (keyboard).
  const keyDown = useRef(false);

  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHold(null);
  };
  const start = (at: Hold) => {
    if (armed || disabled || timer.current) return;
    timer.current = setTimeout(() => { timer.current = null; setHold(null); setArmed(true); }, HOLD_MS);
    setHold(at);
  };
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const point = (e: PointerEvent): Hold => {
    const mouse = e.pointerType === 'mouse';
    return { x: e.clientX, y: e.clientY - (mouse ? 0 : TOUCH_LIFT_PX), mouse };
  };
  const onMove = (e: PointerEvent<HTMLButtonElement>) => {
    if (armed) return;
    // A finger keeps its capture off the button: no `leave` until it lifts.
    const r = e.currentTarget.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) { stop(); return; }
    const at = point(e);
    start(at);
    if (ring.current) place(ring.current, at);
  };

  return (
    <button type="button" disabled={disabled} aria-disabled={!armed || undefined}
      aria-description={armed ? undefined : `Hold for ${HOLD_MS / 1000} seconds to unlock`}
      className={`st-btn danger hold-btn${armed ? ' is-armed' : ''}${hold?.mouse ? ' is-holding' : ''}`}
      onPointerEnter={(e) => start(point(e))} onPointerMove={onMove} onPointerLeave={stop} onPointerCancel={stop}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (armed && !e.repeat && !keyDown.current) return;
        e.preventDefault();
        if (e.repeat) return;
        keyDown.current = true;
        const r = e.currentTarget.getBoundingClientRect();
        start({ x: r.left + r.width / 2, y: r.top - 30, mouse: false });
      }}
      onKeyUp={(e) => {
        if (!keyDown.current) return;
        keyDown.current = false;
        e.preventDefault();
        stop();
      }}
      onBlur={() => { if (keyDown.current) { keyDown.current = false; stop(); } }}
      onClick={() => { if (armed) onClick(); }}>
      {armed ? icon : <IconLock />}{children}
      {hold && createPortal(<HoldRing at={hold} boxRef={ring} />, document.body)}
    </button>
  );
}

const place = (el: HTMLElement, at: Hold) => { el.style.transform = `translate(${at.x}px, ${at.y}px) translate(-50%, -50%)`; };

function HoldRing({ at, boxRef }: { at: Hold; boxRef: React.RefObject<HTMLDivElement | null> }) {
  const arc = useRef<SVGCircleElement>(null);
  const [left, setLeft] = useState(HOLD_MS / 1000);
  useLayoutEffect(() => {
    if (boxRef.current) place(boxRef.current, at);
    // The hold itself, not a decoration: it runs under reduced motion too.
    arc.current?.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: HOLD_MS, fill: 'forwards' });
    const tick = setInterval(() => setLeft((n) => Math.max(1, n - 1)), 1000);
    return () => clearInterval(tick);
    // `at` = where it starts; the pointer then moves it by hand (onMove).
  }, [at, boxRef]);
  return (
    <div ref={boxRef} className="hold-ring" aria-hidden="true">
      <svg viewBox="0 0 44 44">
        <circle cx="22" cy="22" r="18" />
        <circle ref={arc} className="arc" cx="22" cy="22" r="18" pathLength={1} />
      </svg>
      <b>{left}</b>
    </div>
  );
}

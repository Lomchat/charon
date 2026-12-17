'use client';
import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';

// The charts' tooltip. A store of its own: it follows the pointer, and only it
// re-renders. `above` pins it over a thin strip instead of beside the pointer.

type Tip = { body: ReactNode; x: number; y: number; above?: number } | null;
let tip: Tip = null;
const listeners = new Set<() => void>();
function set(next: Tip): void { tip = next; for (const l of listeners) l(); }
export const showTip = (body: ReactNode, e: { clientX: number; clientY: number }, above?: number) => set({ body, x: e.clientX, y: e.clientY, above });
export const hideTip = () => { if (tip) set(null); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function TipHead({ label, value }: { label: ReactNode; value?: ReactNode }) {
  return <h4><span>{label}</span>{value != null && <b>{value}</b>}</h4>;
}
export function TipRow({ color, label, value, tone }: { color?: string; label: ReactNode; value: ReactNode; tone?: string }) {
  return <div className={tone}><i style={color ? { background: color } : undefined} /><span>{label}</span><b>{value}</b></div>;
}

export default function UsageTip() {
  const t = useSyncExternalStore(subscribe, () => tip, () => null);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !t) return;
    const w = el.offsetWidth; const h = el.offsetHeight;
    const x = Math.max(8, t.x + 16 + w > innerWidth ? t.x - w - 16 : t.x + 16);
    const y = Math.max(8, t.above != null ? t.above - h - 8 : Math.min(innerHeight - h - 8, t.y - h / 2));
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }, [t]);
  return <div ref={ref} className={`us-tip${t ? ' on' : ''}`} aria-hidden="true">{t?.body}</div>;
}

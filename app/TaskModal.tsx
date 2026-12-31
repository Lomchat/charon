'use client';
// The shell both task modals share (BgTasksBar, ScheduledTasksBar) and the
// goal's: the bar's icon, a title, one line of what is in it, its content.
import type { ReactNode } from 'react';
import Modal from './Modal';

const TONE = { work: undefined, scheduled: 'info', goal: 'success' } as const;

export default function TaskModal({ icon, tone, title, subtitle, onClose, children, note, foot, actions, onKey, wide = false }: {
  icon: ReactNode;
  /** The bar's colour: background work vs scheduled tasks. */
  tone: 'work' | 'scheduled' | 'goal';
  title: string;
  subtitle: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** One quiet line at the bottom… */
  note?: ReactNode;
  /** …and the actions beside it. */
  foot?: ReactNode;
  /** Controls in the title bar. */
  actions?: ReactNode;
  onKey?: (e: KeyboardEvent) => void;
  /** The window's size, its content laid out edge to edge. */
  wide?: boolean;
}) {
  return (
    <Modal title={title} sub={subtitle} icon={icon} tone={TONE[tone]} size={wide ? 'full' : 'md'} fill={wide} actions={actions} onKey={onKey}
      className={`task-modal${wide ? ' task-modal-wide' : ''}`} bodyClass="tm-body" note={note} foot={foot} onClose={onClose}>
      {children}
    </Modal>
  );
}

/** A labelled run of cards inside a task modal ("Running", "Finished"). */
export function TaskGroup({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <section className="tm-group">
      <h3 className="tm-group-h">{label}<span>{count}</span></h3>
      <div className="tm-cards">{children}</div>
    </section>
  );
}

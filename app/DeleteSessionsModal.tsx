'use client';
// The question before sessions are deleted for good (§14.93, §14.147), the hub's and
// the desk's: what goes, and what that cuts short. Something still running or
// still to come ⇒ solid red, and a button to hold (HoldButton).
import { useState, type ReactNode } from 'react';
import type { SessionListItem } from '@/lib/types/api';
import ConfirmModal from './ConfirmModal';
import { deleteRisk, type DeleteRisk } from './deleteRisk';
import { IconAlarm, IconSubTree, IconTerminal } from './icons';
import { fmtMoment } from './taskTime';

const pathTail = (s: SessionListItem) => s.cwd.split('/').slice(-2).join('/');
const subName = (s: SessionListItem) => s.name || (s.handle ? `@${s.handle}` : s.id.slice(0, 8));

export default function DeleteSessionsModal({ targets, sessions, onConfirm, onClose }: {
  /** As they were when asked: their live row is read from `sessions`. */
  targets: SessionListItem[];
  /** Every session: a deleted one takes its sub-sessions along. */
  sessions: SessionListItem[];
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const [now] = useState(() => Date.now());
  const chosen = targets.map((t) => sessions.find((s) => s.id === t.id) ?? t);
  const risk = deleteRisk(chosen, sessions, now);
  const total = chosen.length + risk.subs.length;
  const one = chosen.length === 1;
  return (
    <ConfirmModal
      title={one ? 'Delete session' : `Delete ${chosen.length} sessions`}
      confirmLabel={total === 1 ? 'Delete permanently' : `Delete ${total} permanently`}
      busyLabel="Deleting…"
      hold={risk.grave}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      {one ? (
        <div className="confirm-target">
          <span className="ct-name">{chosen[0]!.name || pathTail(chosen[0]!)}</span>
          <span className="ct-sub">{chosen[0]!.cwd}</span>
        </div>
      ) : (
        <ul className="confirm-list">
          {chosen.map((s) => <li key={s.id}>{s.name || pathTail(s)}</li>)}
        </ul>
      )}
      <DeleteWarnings risk={risk} now={now} />
      {risk.idle.length > 0 && (
        <div className="confirm-cascade" role="alert">
          <p>
            <b>{risk.idle.length} {risk.working.length ? 'other ' : ''}sub-session{risk.idle.length === 1 ? '' : 's'}</b>
            {one ? ' of this session' : ' of these sessions'} will be deleted too:
          </p>
          <ul className="confirm-list">
            {risk.idle.map((s) => <li key={s.id}>{subName(s)}</li>)}
          </ul>
        </div>
      )}
      <p className="confirm-text">
        {one ? 'The session and its whole history are deleted for good. To keep them, pause the session instead.'
          : 'These sessions and their whole histories are deleted for good. To keep them, pause them instead.'}
      </p>
    </ConfirmModal>
  );
}

/** What the deletion cuts short, in solid red; nothing when nothing is. */
export function DeleteWarnings({ risk, now }: { risk: DeleteRisk<SessionListItem>; now: number }) {
  if (!risk.grave) return null;
  const { scheduled, working, tasks } = risk;
  const noun = scheduled.every((x) => !x.cli) ? 'reminder' : scheduled.every((x) => x.cli) ? 'task' : 'prompt';
  return (
    <div className="confirm-graves" role="alert">
      {scheduled.length > 0 && (
        <Grave icon={<IconAlarm />} title={scheduled.length === 1 ? `A ${noun} is scheduled` : `${scheduled.length} ${noun}s are scheduled`}
          effect={scheduled.length === 1 ? 'Deleting cancels it' : 'Deleting cancels them'}>
          {scheduled.map((x) => (
            <li key={x.id}><b>{x.at != null ? fmtMoment(x.at, now) : 'now'}</b>{x.every && <> · {x.every}</>} · {x.title}</li>
          ))}
        </Grave>
      )}
      {working.length > 0 && (
        <Grave icon={<IconSubTree />} title={working.length === 1 ? 'A sub-session is still working' : `${working.length} sub-sessions are still working`}
          effect={working.length === 1 ? 'Deleting stops it and deletes it too' : 'Deleting stops them and deletes them too'}>
          {working.map((s) => <li key={s.id}>{subName(s)}</li>)}
        </Grave>
      )}
      {tasks > 0 && (
        <Grave icon={<IconTerminal />} title={tasks === 1 ? 'A background task is still running' : `${tasks} background tasks are still running`}
          effect={tasks === 1 ? 'Deleting stops it' : 'Deleting stops them'} />
      )}
    </div>
  );
}

function Grave({ icon, title, effect, children }: { icon: ReactNode; title: string; effect: string; children?: ReactNode }) {
  return (
    <section className="confirm-grave">
      <header>{icon}<div><b>{title}</b><span>{effect}</span></div></header>
      {children && <ul className="confirm-list">{children}</ul>}
    </section>
  );
}

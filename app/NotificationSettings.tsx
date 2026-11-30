'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NOTIFICATION_EVENTS, SESSION_NOTIFICATION_EVENTS, type ChannelNotificationPreferences, type NotificationEvent } from '@/lib/notificationPreferences';
import { DEFAULT_NOTIFICATION_SOUNDS, NOTIFICATION_SOUNDS, type NotificationSoundSlot } from '@/lib/notificationSounds';
import { IconBellFill, IconPlay, IconTelegram } from './icons';
import { previewNotificationSound } from './notificationSound';

const COPY: Record<NotificationEvent, [string, string]> = {
  updates: ['Updates', 'Available agent, SDK and CLI versions and update results.'],
  session_finished: ['Session finished', 'The response and all background tasks have finished.'],
  session_error: ['Session error', 'A blocking error interrupted the session.'],
  session_background: ['Background tasks running', 'The response finished, but background tasks are still running.'],
  session_message: ['Session messages', 'A session sent you a message (PushNotification).'],
  permission: ['Permission requests', 'An action needs your approval.'],
  question: ['Questions', 'The agent is waiting for your reply.'],
  plan: ['Plan approvals', 'A plan is ready for your approval.'],
  installation: ['Agent installation', 'An agent installation succeeded or failed.'],
  shell_idle: ['Terminal work finished', 'A command you ran returned to the prompt, or a program you typed into (claude, codex…) answered.'],
};
type ChannelControls = {
  value: ChannelNotificationPreferences;
  onChange: (value: ChannelNotificationPreferences) => void;
  busy?: boolean;
  inherit?: boolean;
  onInherit?: (value: boolean) => void;
};

function NotificationSwitch({ checked, onChange, label, disabled }: {
  checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean;
}) {
  return <label className="notification-toggle" title={label}>
    <input className="notification-switch-input" type="checkbox" role="switch" aria-label={label} checked={checked}
      disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span className="notification-switch" aria-hidden="true" />
  </label>;
}

/** One row per event; each delivery channel retains its own persistence/inheritance. */
export function NotificationTable({ browser, telegram, session = false }: {
  browser: ChannelControls; telegram: ChannelControls | null; session?: boolean;
}) {
  const channels = [{ name: 'Browser', controls: browser }, { name: 'Telegram', controls: telegram }];
  const custom = !session || !browser.inherit || (telegram !== null && !telegram.inherit);
  const unavailable = (reason: string) => <span className="notification-unavailable" title={reason} aria-label={reason}>—</span>;
  function cells(label: string, read: (value: ChannelNotificationPreferences) => boolean,
    write: (value: ChannelNotificationPreferences, enabled: boolean) => ChannelNotificationPreferences,
    browserOnly = false) {
    return channels.map(({ name, controls }) => <td key={name}>
      {!controls ? unavailable('Loading Telegram settings')
        : browserOnly && name === 'Telegram' ? unavailable('Sound is managed in the Telegram app')
        : controls.inherit ? unavailable('Using global settings')
        : <NotificationSwitch label={`${name}: ${label}`} checked={read(controls.value)} disabled={controls.busy}
          onChange={(enabled) => controls.onChange(write(controls.value, enabled))} />}
    </td>);
  }
  function row(title: string, description: string | undefined, content: ReactNode) {
    return <tr key={title}><th scope="row"><span>{title}</span>{description && <small>{description}</small>}</th>{content}</tr>;
  }
  function events(sessionEvents: boolean) {
    return NOTIFICATION_EVENTS.filter(({ id }) => SESSION_NOTIFICATION_EVENTS.some((event) => event.id === id) === sessionEvents)
      .map(({ id }) => row(COPY[id][0], COPY[id][1], cells(COPY[id][0], (v) => v.events[id],
        (v, enabled) => ({ ...v, events: { ...v.events, [id]: enabled } }))));
  }
  return <table className="notification-table" aria-label="Notification preferences">
    <colgroup><col /><col className="notification-channel-column" /><col className="notification-channel-column" /></colgroup>
    <thead><tr>
      <th scope="col">Event</th>
      <th scope="col"><span className="notification-column-title"><IconBellFill />Browser</span><small>This browser</small></th>
      <th scope="col"><span className="notification-column-title"><IconTelegram />Telegram</span><small>All devices</small></th>
    </tr></thead>
    {session && <tbody>{row('Use defaults', 'Inherit global settings for each channel.', channels.map(({ name, controls }) => <td key={name}>
      {controls?.onInherit ? <NotificationSwitch label={`${name}: Use defaults`} checked={!!controls.inherit}
        onChange={controls.onInherit} disabled={controls.busy} /> : unavailable('Loading Telegram settings')}
    </td>))}</tbody>}
    {custom && <>
      <tbody>
        {row('Enable notifications', undefined, cells('enable notifications', (v) => v.enabled, (v, enabled) => ({ ...v, enabled })))}
        {!browser.inherit && row('Sound', 'Play a sound when a browser notification arrives.', cells('sound', (v) => v.sound, (v, sound) => ({ ...v, sound }), true))}
      </tbody>
      <tbody><tr className="notification-section-row"><th colSpan={3}>Session events</th></tr>{events(true)}</tbody>
      {!session && <tbody><tr className="notification-section-row"><th colSpan={3}>Agents and terminals</th></tr>{events(false)}</tbody>}
    </>}
  </table>;
}

const soundOf = (id: string, slot: NotificationSoundSlot) => NOTIFICATION_SOUNDS.find((s) => s.id === id)
  ?? NOTIFICATION_SOUNDS.find((s) => s.id === DEFAULT_NOTIFICATION_SOUNDS[slot])!;
const seconds = (n: number) => `${n.toFixed(1)} s`;

/** A slot's chosen sound (Settings › Notifications): ▶ listens, Change opens
 *  every sound (NotificationSoundModal). */
export function NotificationSoundRow({ slot, value, onChange }: {
  slot: NotificationSoundSlot; value: string; onChange: () => void;
}) {
  const sound = soundOf(value, slot);
  return <div className="st-sound-row">
    <span className="st-sound on">
      <button type="button" className="st-sound-play" title="Listen" aria-label={`Listen: ${sound.label}`}
        onClick={() => previewNotificationSound(sound.id, slot)}><IconPlay /></button>
      <span className="st-sound-name">{sound.label}<small>{seconds(sound.seconds)}</small></span>
    </span>
    <button type="button" className="st-btn" onClick={onChange}>Change</button>
  </div>;
}

/** Every sound, its length; ▶ listens, the name picks it and closes. Above
 *  the Settings modal, which leaves Escape to it while it is open. */
export function NotificationSoundModal({ slot, title, value, onPick, onClose }: {
  slot: NotificationSoundSlot; title: string; value: string;
  onPick: (id: string) => void; onClose: () => void;
}) {
  const [playing, setPlaying] = useState<string | null>(null);
  const picked = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { picked.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    if (!playing) return;
    const t = setTimeout(() => setPlaying(null), soundOf(playing, slot).seconds * 1000 + 150);
    return () => clearTimeout(t);
  }, [playing, slot]);
  if (typeof document === 'undefined') return null;
  return createPortal(<div className="app-modal-bg sound-modal-bg" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="app-modal sound-modal" role="dialog" aria-modal="true" aria-labelledby="sound-modal-title">
      <div className="notification-modal-heading">
        <h2 id="sound-modal-title">{title}</h2>
        <button type="button" className="notification-close" onClick={onClose} aria-label="Close" title="Close">✕</button>
      </div>
      <div className="sound-list" role="radiogroup" aria-label={title}>
        {NOTIFICATION_SOUNDS.map((sound) => {
          const on = sound.id === value;
          return <div key={sound.id} className={`sound-item${on ? ' on' : ''}${playing === sound.id ? ' playing' : ''}`}>
            <button type="button" className="sound-item-play" title="Listen" aria-label={`Listen: ${sound.label}`}
              onClick={() => { previewNotificationSound(sound.id, slot); setPlaying(sound.id); }}><IconPlay /></button>
            <button type="button" role="radio" aria-checked={on} ref={on ? picked : undefined} className="sound-item-pick"
              onClick={() => { onPick(sound.id); onClose(); }}>
              <span>{sound.label}</span><small>{seconds(sound.seconds)}</small>
            </button>
          </div>;
        })}
      </div>
    </div>
  </div>, document.body);
}

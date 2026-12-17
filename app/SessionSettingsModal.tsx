'use client';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { normalizeChannelNotifications, type ChannelNotificationPreferences, type SessionNotificationSettings } from '@/lib/notificationPreferences';
import { readBrowserNotifications, saveBrowserNotifications, useBrowserNotifications } from './browserNotifications';
import Modal, { ModalError } from './Modal';
import { IconGear } from './icons';
import { SetCard } from './SettingsKit';
import { NotificationTable } from './NotificationSettings';
import { subscribeAll, subscribeReconnect } from './globalEventStream';

function sessionOverride(value: ChannelNotificationPreferences): ChannelNotificationPreferences {
  return { ...value, events: { ...value.events, session_background: false } };
}

export default function SessionSettingsModal({ session, onClose }: {
  session: { id: string; name: string | null; cwd: string }; onClose: () => void;
}) {
  const browser = useBrowserNotifications();
  const [settings, setSettings] = useState<SessionNotificationSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  useEffect(() => {
    let alive = true;
    let generation = 0;
    const refresh = () => {
      if (saving.current) return;
      const current = ++generation;
      api.sessionNotifications(session.id).then((value) => {
        if (alive && current === generation && !saving.current) { setSettings(value); setError(null); }
      }).catch((e) => { if (alive) setError(e.message); });
    };
    refresh();
    const unsubscribe = subscribeAll((ev) => { if (ev.type === 'settings_changed') refresh(); });
    const reconnect = subscribeReconnect(refresh);
    return () => { alive = false; unsubscribe(); reconnect(); };
  }, [session.id]);
  async function save(channel: 'browser' | 'telegram', value: ChannelNotificationPreferences | null) {
    setBusy(true); saving.current = true; setError(null);
    try {
      if (channel === 'telegram') setSettings(await api.updateSessionNotifications(session.id, value));
      else {
        const current = readBrowserNotifications();
        const sessions = { ...current.sessions };
        if (value) sessions[session.id] = value; else delete sessions[session.id];
        await saveBrowserNotifications({ ...current, sessions });
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { saving.current = false; setBusy(false); }
  }
  const local = browser.sessions?.[session.id];
  return (
    <Modal title="Session settings" icon={<IconGear />} size="md" onClose={onClose}
      sub={session.name || session.cwd.split('/').filter(Boolean).pop() || session.id.slice(0, 8)}
      note="Changes are saved automatically.">
      <SetCard title="Notifications">
        <NotificationTable session
          browser={{ value: local ?? browser, busy, inherit: !local,
            onInherit: (inherit) => void save('browser', inherit ? null : sessionOverride(normalizeChannelNotifications(browser))),
            onChange: (value) => void save('browser', value) }}
          telegram={settings ? { value: settings.telegram ?? settings.defaults, busy, inherit: settings.telegram === null,
            onInherit: (inherit) => void save('telegram', inherit ? null : sessionOverride(settings.defaults)),
            onChange: (value) => void save('telegram', value) } : null} />
        {!settings && <p className="st-foot-note" role="status">Loading Telegram settings…</p>}
      </SetCard>
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}

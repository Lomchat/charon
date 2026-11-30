// The in-app notification sounds a Charon tab plays when a push arrives
// (public/sw.js → HubPanel), chosen hub-wide in Settings › Notifications: one
// for a session that finished (and every other event), one for a session
// stopped by an error. The OS plays its own notification sound besides; a web
// page cannot choose that one.
//
// Files: `public/notif.wav` (the original) and `public/sounds/*.mp3`, from
// Kenney's Interface Sounds and Digital Audio packs (kenney.nl, CC0).

export const NOTIFICATION_SOUNDS = [
  { id: 'classic', label: 'Classic', url: '/notif.wav' },
  { id: 'confirm', label: 'Confirm', url: '/sounds/confirm.mp3' },
  { id: 'crystal', label: 'Crystal', url: '/sounds/crystal.mp3' },
  { id: 'rise', label: 'Rise', url: '/sounds/rise.mp3' },
  { id: 'ping', label: 'Ping', url: '/sounds/ping.mp3' },
  { id: 'two-tone', label: 'Two tones', url: '/sounds/two-tone.mp3' },
  { id: 'chime', label: 'Chime', url: '/sounds/chime.mp3' },
  { id: 'level-up', label: 'Level up', url: '/sounds/level-up.mp3' },
  { id: 'buzz', label: 'Buzz', url: '/sounds/buzz.mp3' },
  { id: 'soft-error', label: 'Soft error', url: '/sounds/soft-error.mp3' },
  { id: 'descend', label: 'Descend', url: '/sounds/descend.mp3' },
] as const;

export type NotificationSoundId = (typeof NOTIFICATION_SOUNDS)[number]['id'];
export type NotificationSoundSlot = 'finished' | 'error';

/** The hub settings holding each slot's sound id. */
export const NOTIFICATION_SOUND_KEYS = {
  finished: 'notifications.sound_finished',
  error: 'notifications.sound_error',
} as const satisfies Record<NotificationSoundSlot, string>;

export const DEFAULT_NOTIFICATION_SOUNDS: Record<NotificationSoundSlot, NotificationSoundId> = {
  finished: 'classic',
  error: 'descend',
};

export function isNotificationSoundId(v: unknown): v is NotificationSoundId {
  return typeof v === 'string' && NOTIFICATION_SOUNDS.some((s) => s.id === v);
}

/** Which slot a notification event sounds with. */
export function notificationSoundSlot(event: string | null | undefined): NotificationSoundSlot {
  return event === 'session_error' ? 'error' : 'finished';
}

/** The file of a slot's chosen sound (an unknown id: the slot's default). */
export function notificationSoundUrl(id: string | null | undefined, slot: NotificationSoundSlot): string {
  const pick = NOTIFICATION_SOUNDS.find((s) => s.id === id)
    ?? NOTIFICATION_SOUNDS.find((s) => s.id === DEFAULT_NOTIFICATION_SOUNDS[slot])!;
  return pick.url;
}

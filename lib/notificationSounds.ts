// The in-app notification sounds a Charon tab plays when a push arrives
// (public/sw.js → HubPanel), chosen hub-wide in Settings › Notifications: one
// for a session that finished (and every other event), one for a session
// stopped by an error. The OS plays its own notification sound besides; a web
// page cannot choose that one.
//
// Files: `public/notif.wav` (the original) and `public/sounds/*.mp3`, the
// akx/Notifications tones (github.com/akx/Notifications, CC0), volume-matched.

/** `seconds`: the file's length, shown in the picker. */
export const NOTIFICATION_SOUNDS = [
  { id: 'classic', label: 'Classic', url: '/notif.wav', seconds: 0.5 },
  { id: 'calm', label: 'Calm', url: '/sounds/calm.mp3', seconds: 1.7 },
  { id: 'chord', label: 'Chord', url: '/sounds/chord.mp3', seconds: 1.0 },
  { id: 'chord-2', label: 'Chord 2', url: '/sounds/chord-2.mp3', seconds: 1.3 },
  { id: 'cloud', label: 'Cloud', url: '/sounds/cloud.mp3', seconds: 1.5 },
  { id: 'glass', label: 'Glass', url: '/sounds/glass.mp3', seconds: 0.9 },
  { id: 'glisten', label: 'Glisten', url: '/sounds/glisten.mp3', seconds: 2.2 },
  { id: 'polite', label: 'Polite', url: '/sounds/polite.mp3', seconds: 0.5 },
  { id: 'koto', label: 'Koto', url: '/sounds/koto.mp3', seconds: 2.3 },
  { id: 'ponderous', label: 'Ponderous', url: '/sounds/ponderous.mp3', seconds: 1.5 },
  { id: 'information-block', label: 'Information Block', url: '/sounds/information-block.mp3', seconds: 1.1 },
  { id: 'information-bell', label: 'Information Bell', url: '/sounds/information-bell.mp3', seconds: 3.7 },
  { id: 'doorbell', label: 'Doorbell', url: '/sounds/doorbell.mp3', seconds: 2.8 },
  { id: 'woodblock', label: 'Woodblock', url: '/sounds/woodblock.mp3', seconds: 2.8 },
  { id: 'sonar', label: 'Sonar', url: '/sounds/sonar.mp3', seconds: 3.1 },
  { id: 'newsflash', label: 'Newsflash', url: '/sounds/newsflash.mp3', seconds: 0.2 },
  { id: 'taptap', label: 'Taptap', url: '/sounds/taptap.mp3', seconds: 0.3 },
  { id: 'unstrung', label: 'Unstrung', url: '/sounds/unstrung.mp3', seconds: 0.2 },
  { id: 'sharp', label: 'Sharp', url: '/sounds/sharp.mp3', seconds: 0.2 },
  { id: 'alarmed', label: 'Alarmed', url: '/sounds/alarmed.mp3', seconds: 0.3 },
  { id: 'whistleronic-down', label: 'Whistleronic Down', url: '/sounds/whistleronic-down.mp3', seconds: 0.5 },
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
  error: 'whistleronic-down',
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

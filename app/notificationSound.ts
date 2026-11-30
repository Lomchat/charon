'use client';
// Plays the in-app notification sound (lib/notificationSounds.ts): the push's
// `notif-sound` message (public/sw.js → HubPanel) and the Settings preview.
// The hub-wide choice arrives with the settings (HubPanel's settings resource).
// A file that cannot play (404, decode, autoplay block) falls back to a
// synthesized beep, so a notification is never silent.
import {
  DEFAULT_NOTIFICATION_SOUNDS, notificationSoundSlot, notificationSoundUrl,
  type NotificationSoundSlot,
} from '@/lib/notificationSounds';

let choice: Record<NotificationSoundSlot, string> = { ...DEFAULT_NOTIFICATION_SOUNDS };
const audios = new Map<string, HTMLAudioElement>();
let preview: HTMLAudioElement | null = null;
// The same notification can reach a tab twice (two pushes for one change):
// swallow a second sound within this window. Short, so distinct
// notifications still each chime.
let lastAt = 0;
const DEBOUNCE_MS = 2000;

/** The hub's saved choice (settings ids; unknown → each slot's default). */
export function setNotificationSoundChoice(next: Partial<Record<NotificationSoundSlot, string | undefined>>): void {
  choice = {
    finished: next.finished ?? DEFAULT_NOTIFICATION_SOUNDS.finished,
    error: next.error ?? DEFAULT_NOTIFICATION_SOUNDS.error,
  };
}

/** A notification of `event` arrived: its slot's sound, once per window. */
export function playNotificationSound(event: string | null | undefined): void {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  if (now - lastAt < DEBOUNCE_MS) return;
  lastAt = now;
  const slot = notificationSoundSlot(event);
  const url = notificationSoundUrl(choice[slot], slot);
  let audio = audios.get(url);
  if (!audio) {
    audio = new Audio(url);
    audio.preload = 'auto';
    audios.set(url, audio);
  }
  play(audio);
}

/** Settings: hear a sound now (the previous preview stops). */
export function previewNotificationSound(id: string, slot: NotificationSoundSlot): void {
  if (typeof window === 'undefined') return;
  preview?.pause();
  preview = new Audio(notificationSoundUrl(id, slot));
  play(preview);
}

function play(audio: HTMLAudioElement) {
  try {
    audio.currentTime = 0;
    const p = audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => playSynthBeep());
  } catch {
    playSynthBeep();
  }
}

// Web Audio, no file to load. One AudioContext (Chrome caps them).
let ctx: AudioContext | null = null;
function playSynthBeep() {
  try {
    ctx ??= new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain).connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(0.12, ctx.currentTime + 0.02);
    gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.18);
    osc.start();
    osc.stop(ctx.currentTime + 0.20);
  } catch { /* no audio at all */ }
}

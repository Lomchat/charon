'use client';
import { useCallback, useSyncExternalStore } from 'react';
import { api, sessionApi } from '@/lib/api';
import type { SessionAttachment } from '@/lib/types/api';
import { transferAttachment } from './attachmentTransfer';
import { getDraft, pushDraft, registerUnsavedSource } from './inputDraftStore';
import { getSummary, subscribeSummaries } from './sync/summaryStore';
import { newClientMessageId } from './sync/transcriptReducer';

// Files on their way into a message (§14.73), and the message waiting for them.
// ─────────────────────────────────────────────────────────────────────────────
// Module state, not component state: the composer unmounts on a session switch
// (or goes hidden) while the bytes keep travelling, and an ARMED message — sent
// while files were still uploading — must leave at 100% wherever the user is.
//
// The drop reserves each file's final path, so it is in the text at once. From
// then on the TEXT is the only truth: a file counts (shows its chip, holds the
// send) iff the message still names its path.
//
// One file at a time per VPS: each is an ssh channel from the hub, and a burst
// of them looks like an attack (§14.30). Big files queue apart, so a capture
// never waits behind a video.

export type AttachmentUpload = {
  key: string;
  name: string;
  size: number;
  /** Absolute path on the VPS; null until the hub reserved it. */
  path: string | null;
  state: 'waiting' | 'uploading' | 'landed' | 'failed';
  /** 0..1 of the bytes on their way to the VPS; 1 once it has the file. */
  sent: number;
  error: string | null;
  /** false: the file itself is refused (empty). */
  retryable: boolean;
  /** An image's local preview. */
  previewUrl: string | null;
};

type Entry = AttachmentUpload & {
  sessionId: string;
  vpsId: string;
  file: File;
  id: string | null;
  abort: AbortController;
  onPath: (path: string) => void;
};

export type ArmedSend = {
  now: boolean;
  /** The permission card the composer stood under at Enter: the send denies
   *  THAT one, never a card that came up while the files travelled. */
  permissionId: string | null;
  /** A Charon `/` command runs in the composer, nowhere else. */
  needsComposer: boolean;
  /** The text as the provider gets it (user commands, skills). */
  prepare: (content: string) => { text: string; codexInputs?: Array<Record<string, unknown>> };
};

type Delivery = { now: boolean; declines: boolean };
type SessionUploads = { uploads: AttachmentUpload[]; armed: boolean };

const BIG_FILE_BYTES = 25 * 1024 * 1024;
/** Past this, an image is not decoded just to draw its thumbnail. */
const PREVIEW_MAX_BYTES = 32 * 1024 * 1024;
const EMPTY: SessionUploads = { uploads: [], armed: false };

const entries = new Map<string, Entry>();
const armed = new Map<string, ArmedSend>();
const composers = new Map<string, (d: Delivery) => void>();
const snapshots = new Map<string, SessionUploads>();
const subs = new Set<() => void>();
const landedSubs = new Set<(sessionId: string, att: SessionAttachment) => void>();
const chains = new Map<string, Promise<void>>();
let nextKey = 1;

const ofSession = (sessionId: string) => [...entries.values()].filter((e) => e.sessionId === sessionId);

function publish(sessionId: string): void {
  const uploads = ofSession(sessionId).map(({ key, name, size, path, state, sent, error, retryable, previewUrl }) =>
    ({ key, name, size, path, state, sent, error, retryable, previewUrl }));
  if (uploads.length || armed.has(sessionId)) snapshots.set(sessionId, { uploads, armed: armed.has(sessionId) });
  else snapshots.delete(sessionId);
  for (const cb of subs) cb();
}

function subscribe(cb: () => void): () => void {
  subs.add(cb);
  return () => { subs.delete(cb); };
}

export function useAttachmentUploads(sessionId: string): SessionUploads {
  const read = useCallback(() => snapshots.get(sessionId) ?? EMPTY, [sessionId]);
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}

/** Files that reached the VPS, as the hub recorded them. */
export function subscribeLanded(sessionId: string, cb: (att: SessionAttachment) => void): () => void {
  const on = (id: string, att: SessionAttachment) => { if (id === sessionId) cb(att); };
  landedSubs.add(on);
  return () => { landedSubs.delete(on); };
}

/** Does the text name this very file? (`a.png` is not named by `a.png.zip`) */
export function namesPath(text: string, path: string): boolean {
  for (let i = text.indexOf(path); i !== -1; i = text.indexOf(path, i + 1)) {
    if (!/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}_])/u.test(text.slice(i + path.length, i + path.length + 2))) return true;
  }
  return false;
}

/** Is this file part of the message? One without a path yet always is. */
export function inMessage(u: Pick<AttachmentUpload, 'path'>, text: string): boolean {
  return u.path === null || namesPath(text, u.path);
}

/** Does it keep the message from leaving? */
export function holdsSend(u: Pick<AttachmentUpload, 'path' | 'state'>, text: string): boolean {
  return u.state !== 'landed' && inMessage(u, text);
}

// ── Uploading ───────────────────────────────────────────────────────────────

/** `onPath` writes a path at the caret; it runs once per file, at its drop. */
export function attachFiles(sessionId: string, vpsId: string, files: File[], onPath: (path: string) => void): void {
  if (!files.length) return;
  const added = files.map((file): Entry => ({
    key: `att-${nextKey++}`, sessionId, vpsId, file, id: null, onPath,
    name: file.name || 'file', size: file.size, path: null, state: 'waiting', sent: 0, error: null, retryable: true,
    previewUrl: file.type.startsWith('image/') && file.size <= PREVIEW_MAX_BYTES ? URL.createObjectURL(file) : null,
    abort: new AbortController(),
  }));
  for (const e of added) entries.set(e.key, e);
  publish(sessionId);
  void reserve(sessionId, added);
}

async function reserve(sessionId: string, batch: Entry[]): Promise<void> {
  try {
    const { files } = await api.reserveSessionAttachments(sessionId, batch.map((e) => ({ name: e.name, size: e.size })));
    batch.forEach((e, i) => {
      const r = files[i];
      if (!r || r.error !== undefined) { fail(e, r?.error ?? 'no path for this file', !r); return; }
      if (!entries.has(e.key)) { void api.deleteSessionAttachment(sessionId, r.id).catch(() => {}); return; }
      Object.assign(e, { id: r.id, name: r.name, path: r.remotePath });
      e.onPath(r.remotePath);
      enqueue(e);
    });
  } catch (err: unknown) {
    for (const e of batch) fail(e, err instanceof Error ? err.message : String(err), true);
  }
  changed(sessionId);
}

function enqueue(e: Entry): void {
  const lane = `${e.vpsId}${e.size > BIG_FILE_BYTES ? ' big' : ''}`;
  chains.set(lane, (chains.get(lane) ?? Promise.resolve()).then(() => run(e)));
}

async function run(e: Entry): Promise<void> {
  if (!entries.has(e.key) || !e.id || e.state !== 'waiting') return;
  e.state = 'uploading';
  publish(e.sessionId);
  try {
    const attachment = await transferAttachment(e.sessionId, e.file, { id: e.id, name: e.name }, {
      signal: e.abort.signal,
      onProgress: (sent) => {
        if (Math.floor(sent * 100) === Math.floor(e.sent * 100)) return;
        e.sent = sent;
        publish(e.sessionId);
      },
    });
    Object.assign(e, { state: 'landed', sent: 1 });
    for (const cb of landedSubs) cb(e.sessionId, attachment);
  } catch (err: unknown) {
    fail(e, err instanceof Error ? err.message : String(err), true);
  }
  changed(e.sessionId);
}

function fail(e: Entry, error: string, retryable: boolean): void {
  if (!entries.has(e.key)) return;
  Object.assign(e, { state: 'failed', error: error.slice(0, 200), retryable });
  // A message naming a file that is not there must not leave by itself.
  if (inMessage(e, getDraft(e.sessionId))) armed.delete(e.sessionId);
}

export function retryUpload(key: string): void {
  const e = entries.get(key);
  if (!e || e.state !== 'failed') return;
  Object.assign(e, { state: 'waiting', sent: 0, error: null, abort: new AbortController() });
  publish(e.sessionId);
  if (e.path) enqueue(e); else void reserve(e.sessionId, [e]);
}

/** Called off (or cleared, once landed). The caller takes its path out of the text. */
export function dropUpload(key: string): void {
  const e = entries.get(key);
  if (!e) return;
  forget(e);
  if (e.state !== 'landed') {
    e.abort.abort();
    // Frees its name, and undoes a push already on its way to the VPS.
    if (e.id) void api.deleteSessionAttachment(e.sessionId, e.id).catch(() => {});
  }
  changed(e.sessionId);
}

function forget(e: Entry): void {
  entries.delete(e.key);
  if (e.previewUrl) URL.revokeObjectURL(e.previewUrl);
}

/** The message left: its files are the transcript's now. One still travelling
 *  (its path was taken out of the text) goes on to the Files tab. */
export function settleSentUploads(sessionId: string): void {
  for (const e of ofSession(sessionId)) if (e.state === 'landed' || e.state === 'failed') forget(e);
  publish(sessionId);
}

// ── The armed message ───────────────────────────────────────────────────────

/** Enter while files travel: the message leaves by itself once they are there. */
export function armSend(sessionId: string, send: ArmedSend): void {
  armed.set(sessionId, send);
  watchGates();
  changed(sessionId);
}

/** The user took the message back (a key, Escape, the button). */
export function disarmSend(sessionId: string): void {
  if (armed.delete(sessionId)) publish(sessionId);
}

/** The mounted composer sends its own text (bubble, motion, commands); without
 *  one the store does. */
export function registerComposer(sessionId: string, deliver: (d: Delivery) => void): () => void {
  composers.set(sessionId, deliver);
  queueMicrotask(() => tryDeliver(sessionId));
  return () => { if (composers.get(sessionId) === deliver) composers.delete(sessionId); };
}

let watching = false;
function watchGates(): void {
  if (watching) return;
  watching = true;
  // Out of the store's own notify: a delivery writes to it.
  subscribeSummaries(() => {
    if (armed.size) queueMicrotask(() => { for (const id of [...armed.keys()]) tryDeliver(id); });
  });
}

function changed(sessionId: string): void {
  publish(sessionId);
  tryDeliver(sessionId);
}

function tryDeliver(sessionId: string): void {
  const a = armed.get(sessionId);
  if (!a) return;
  const content = getDraft(sessionId);
  if (ofSession(sessionId).some((e) => holdsSend(e, content))) return;
  // A card that came up after Enter is answered first: this message was not
  // written to it, and sending under a permission denies it (§14.18).
  const gates = (getSummary(sessionId)?.gates ?? []).filter((g) => g.blocking);
  const declines = a.permissionId !== null && gates.some((g) => g.id === a.permissionId);
  if (gates.length && !declines) return;
  const composer = composers.get(sessionId);
  if (!composer && a.needsComposer) return;
  armed.delete(sessionId);
  publish(sessionId);
  if (!content.trim()) return;
  if (composer) composer({ now: a.now, declines });
  else void sendOffScreen(sessionId, content.trim(), a, declines);
}

async function sendOffScreen(sessionId: string, content: string, a: ArmedSend, declines: boolean): Promise<void> {
  pushDraft(sessionId, '');
  settleSentUploads(sessionId);
  const { text, codexInputs } = a.prepare(content);
  try {
    await sessionApi.sendInput(sessionId, text, newClientMessageId(), codexInputs, a.now, declines);
  } catch {
    // Back in its box (the sidebar's ✎ shows it), unless something was typed since.
    if (!getDraft(sessionId)) pushDraft(sessionId, content);
  }
}

// A reload loses the bytes, and a message the user believes sent.
const uploading = () => [...entries.values()].some((e) => e.state === 'waiting' || e.state === 'uploading');
registerUnsavedSource(() => armed.size > 0 || uploading());
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (ev) => {
    if (!armed.size && !uploading()) return;
    ev.preventDefault();
    ev.returnValue = '';
  });
}

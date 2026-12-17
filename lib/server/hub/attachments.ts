import 'server-only';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { agentSessions, db, sessionAttachments, type AgentSession, type AgentSessionAttachment, type Vps } from '@/lib/db';
import type { AttachmentReservation, SessionAttachment } from '@/lib/types/api';
import { listAgentClients } from '../agent/AgentClientPool';
import { FS_UPLOAD_AGENT_VERSION } from '@/lib/fsUpload';
import { compareVersions } from '@/lib/version';
import { beginUpload, cancelUpload, uploadReceived, writeUploadChunk } from './fsUpload';
import { sshExec, shQuote } from './sshExec';
// Naming rules live in a PLAIN module so they stay unit-testable (this file
// imports lib/db → server-only → unloadable under vitest). cf. verifyParse.ts.
import { previewMimeFor, sanitizeAttachmentName, uniqueRemoteName } from './attachmentNames';
import { CHARON_UPLOADS_DIR, charonDirCommand } from './charonDir';
export { sanitizeAttachmentName } from './attachmentNames';

// Session attachments — "give the agent a file, not a content block".
// ─────────────────────────────────────────────────────────────────────────────
// The whole feature rests on one observation: BOTH backends already know how to
// pick a file up off their own filesystem, so we never have to teach the
// protocol about images.
//   - Claude Code's `Read` handles images, PDF, notebooks and text natively
//     (it builds the API `image` / `document` blocks itself, with its own
//     resize + byte-budget pipeline — so we don't own that problem either).
//   - Codex's built-in `view_image` loads a local image into the conversation;
//     `shell` covers everything else.
// Consequence: `send_input` stays a plain string and the agent pyz is
// untouched. We upload, we write the PATH into the prompt, the agent does the
// rest. Deliberately NO mime filtering — "is this file usable" is the agent's
// verdict to give, in its own words, not a 415 from us.
//
// Why the file lands INSIDE the session cwd: `view_image` resolves relative to
// the session environment and the Codex sandbox levels (read-only /
// workspace-write) are scoped to the workspace, so a path outside the cwd is a
// bet on both backends at once. `.charon/uploads/` keeps it in one obvious,
// greppable place the user can delete wholesale, out of git (charonDir.ts).
// Older rows keep their absolute `.charon-uploads/` path.

// No size cap: the bytes ride the explorer's channel (fsUpload.ts), a chunk at
// a time, so neither the hub nor the ssh command ever holds a whole file.
// Up to this size the hub also keeps a COPY: "download what I sent" then works
// with the VPS unreachable or the file deleted there. Beyond, the VPS has the
// only one, and its downloads are streamed from it.
export const HUB_COPY_MAX_BYTES = 25 * 1024 * 1024;

// Hub-side blob root, derived from DATABASE_URL so it follows a relocated data
// directory (Docker bind-mount, custom DATABASE_URL) instead of hard-coding
// ./data. Mirrors what lib/db/index.ts does with the same env var.
function uploadsRoot(): string {
  const dbPath = process.env.DATABASE_URL || './data/charon.db';
  return path.resolve(path.dirname(dbPath), 'uploads');
}

/** A row as the browser may see it. */
export function attachmentPayload(a: AgentSessionAttachment): SessionAttachment {
  return {
    id: a.id,
    name: a.name,
    remotePath: a.remotePath,
    size: a.size,
    mime: a.mime ?? '',
    // Resolved here, not client-side: the client must not own the decision of
    // what may be rendered inline (cf. attachmentNames.ts § PREVIEW_MIME).
    previewMime: previewMimeFor(a.name),
    createdAt: a.createdAt,
  };
}

export function listAttachments(sessionId: string): AgentSessionAttachment[] {
  return db
    .select()
    .from(sessionAttachments)
    .where(eq(sessionAttachments.sessionId, sessionId))
    .orderBy(asc(sessionAttachments.createdAt))
    .all();
}

export function getAttachment(sessionId: string, id: string): AgentSessionAttachment | null {
  return (
    db
      .select()
      .from(sessionAttachments)
      .where(and(eq(sessionAttachments.sessionId, sessionId), eq(sessionAttachments.id, id)))
      .get() ?? null
  );
}

/** Absolute path of the hub-side blob, or null if the row has none. */
export function attachmentBlobPath(att: AgentSessionAttachment): string | null {
  if (!att.localPath) return null;
  // localPath is stored relative to the uploads root and was written by us —
  // resolve + containment check anyway, so a hand-edited DB row can't turn a
  // download route into an arbitrary-file read.
  const root = uploadsRoot();
  const abs = path.resolve(root, att.localPath);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

// ── Names handed out before the bytes ───────────────────────────────────────
// The composer writes the path at the DROP, while the upload runs behind it:
// the final name is settled first and held until the row exists. Two sessions
// of one folder share `.charon/uploads/`, so a name is taken by ANY session of
// that folder, by a live reservation, or by a file already on the disk (a
// deleted session's, another hub's) — `mv -f` would replace it silently.
type Reservation = {
  id: string; sessionId: string; vpsId: string; dir: string; name: string;
  at: number;
  /** The live channel (fsUpload.ts) and what it carries. */
  uploadId: string | null; size: number; mime: string;
  /** The hub copy is being kept beside it. */
  copy: boolean;
  /** A begin or a chunk is in flight: a cancel lets it undo itself. */
  busy: boolean;
  cancelled: boolean;
};
const g = globalThis as unknown as { __charonAttachmentNames?: Map<string, Reservation> };
const reservations = (g.__charonAttachmentNames ??= new Map<string, Reservation>());
/** An abandoned one (tab closed) frees its name after this. */
const RESERVATION_TTL_MS = 6 * 3600_000;
/** The disk is asked through the live agent, never waited for. */
const DISK_NAMES_TIMEOUT_MS = 1_500;

function uploadsDir(session: AgentSession): string {
  const cwd = String(session.cwd || '').replace(/\/+$/, '');
  if (!cwd) throw new Error('session has no cwd');
  return `${cwd}/${CHARON_UPLOADS_DIR}`;
}

/** Names no new file may take in that folder (the disk excepted). */
function takenNames(vpsId: string, dir: string): Set<string> {
  const taken = new Set<string>();
  for (const r of reservations.values()) {
    if (Date.now() - r.at > RESERVATION_TTL_MS) release(r);
    else if (r.vpsId === vpsId && r.dir === dir) taken.add(r.name);
  }
  const rows = db.select({ remotePath: sessionAttachments.remotePath }).from(sessionAttachments)
    .innerJoin(agentSessions, eq(agentSessions.id, sessionAttachments.sessionId))
    .where(eq(agentSessions.vpsId, vpsId)).all();
  for (const { remotePath } of rows) {
    if (path.posix.dirname(remotePath) === dir) taken.add(path.posix.basename(remotePath));
  }
  return taken;
}

async function namesOnDisk(session: AgentSession, vps: Vps): Promise<string[]> {
  const client = listAgentClients().find((c) => c.vps.id === vps.id && c.status === 'connected');
  if (!client) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), DISK_NAMES_TIMEOUT_MS); });
  const listed = client
    .call<{ ok?: boolean; entries?: { name: string }[] }>('fs_list',
      { root: session.cwd, path: CHARON_UPLOADS_DIR, with_git: false }, { timeoutMs: DISK_NAMES_TIMEOUT_MS })
    .catch(() => null);
  const res = await Promise.race([listed, late]);
  clearTimeout(timer);
  return res?.ok && Array.isArray(res.entries) ? res.entries.map((e) => e.name) : [];
}

function hold(session: AgentSession, dir: string, name: string, id: string = randomUUID()): Reservation {
  const r: Reservation = {
    id, sessionId: session.id, vpsId: session.vpsId, dir, name, at: Date.now(),
    uploadId: null, size: 0, mime: '', copy: false, busy: false, cancelled: false,
  };
  reservations.set(id, r);
  return r;
}

/** One answer per file, in order: its id and path, or why it cannot go. */
export async function reserveAttachments(
  session: AgentSession, vps: Vps, files: { name: string; size: number }[],
): Promise<AttachmentReservation[]> {
  const dir = uploadsDir(session);
  const onDisk = await namesOnDisk(session, vps);
  // No await from here on: two drops can never be handed the same name.
  const taken = takenNames(session.vpsId, dir);
  for (const n of onDisk) taken.add(n);
  return files.map((f) => {
    if (f.size <= 0) return { error: 'empty file' };
    const name = uniqueRemoteName(taken, sanitizeAttachmentName(f.name));
    taken.add(name);
    const r = hold(session, dir, name);
    return { id: r.id, name, remotePath: `${dir}/${name}` };
  });
}

/** The name is free again; a half-written hub copy goes. */
function release(r: Reservation): void {
  reservations.delete(r.id);
  if (r.copy) void fs.rm(partPath(r), { force: true }).catch(() => {});
}

/** The upload was called off. What is in flight (a begin, the last chunk's
 *  commit) undoes itself. False = no such reservation. */
export function cancelReservation(sessionId: string, id: string): boolean {
  const r = reservations.get(id);
  if (!r || r.sessionId !== sessionId) return false;
  r.cancelled = true;
  // The channel dies with a short stdin: the VPS keeps nothing (fsUpload.ts).
  if (r.uploadId) cancelUpload(r.vpsId, r.uploadId);
  if (!r.busy) release(r);
  return true;
}

/** The name this upload writes to. A reservation the hub no longer holds (it
 *  restarted) is taken again under the SAME name — its path is already in the
 *  message — or refused. */
function claimName(session: AgentSession, reserved: { id: string; name: string }): Reservation {
  const held = reservations.get(reserved.id);
  if (held) {
    if (held.sessionId !== session.id || held.name !== reserved.name) throw new Error('reservation mismatch');
    return held;
  }
  const dir = uploadsDir(session);
  if (sanitizeAttachmentName(reserved.name) !== reserved.name || takenNames(session.vpsId, dir).has(reserved.name)) {
    throw new Error(NAME_TAKEN);
  }
  return hold(session, dir, reserved.name, reserved.id);
}

const NAME_TAKEN = 'its name was taken meanwhile: attach the file again';

/** The hub no longer holds this upload (it restarted, the browser went quiet
 *  for too long): the browser begins it again. */
export class UploadGone extends Error { constructor() { super('the upload was interrupted'); } }
/** The previous chunk is still being written: the browser asks again. */
export class UploadBusy extends Error { constructor() { super('a chunk is already being written'); } }

export type AttachmentProgress = { received: number; attachment?: undefined } | { attachment: AgentSessionAttachment };

/**
 * Open (or pick up) the upload of a reserved file; `received` says where its
 * next chunk starts. The VPS writes a temporary file beside the target and
 * commits it atomically, never over an existing one (agent `--receive-file`).
 */
export async function beginAttachment(
  session: AgentSession, vps: Vps, reserved: { id: string; name: string }, file: { size: number; mime: string },
): Promise<AttachmentProgress> {
  // A retry of an upload whose last answer was lost.
  const landed = getAttachment(session.id, reserved.id);
  if (landed) return { attachment: landed };
  if (file.size <= 0) throw new Error('empty file');
  if (compareVersions(vps.agentVersion, FS_UPLOAD_AGENT_VERSION) < 0) {
    throw new Error(`update this machine's agent to ${FS_UPLOAD_AGENT_VERSION} to attach files`);
  }
  const claim = claimName(session, reserved);
  if (claim.busy) throw new UploadBusy();
  const at = claim.uploadId && claim.size === file.size ? uploadReceived(vps.id, claim.uploadId) : null;
  if (at != null) return { received: at };

  Object.assign(claim, { busy: true, uploadId: null, size: file.size, mime: file.mime,
    copy: file.size <= HUB_COPY_MAX_BYTES, at: Date.now() });
  try {
    const open = () => beginUpload(vps, { root: claim.dir, path: claim.name, size: file.size, overwrite: false });
    let opened = await open();
    if (!opened.ok && (opened.reason === 'missing' || opened.reason === 'bad_path')) {
      // The first file of this folder: `.charon/uploads/` and its git exclusion.
      const made = await sshExec(vps, charonDirCommand(claim.dir.slice(0, -CHARON_UPLOADS_DIR.length - 1), CHARON_UPLOADS_DIR));
      if (!made.ok) throw new Error((made.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 300) || opened.error);
      opened = await open();
    }
    if (!opened.ok) throw new Error(opened.reason === 'exists' ? NAME_TAKEN : opened.error);
    claim.uploadId = opened.uploadId ?? null;
    if (claim.cancelled) {
      if (claim.uploadId) cancelUpload(vps.id, claim.uploadId);
      throw new Error('upload cancelled');
    }
    return { received: 0 };
  } finally {
    claim.busy = false;
    if (claim.cancelled) release(claim);
  }
}

/**
 * One chunk. The one that completes the file answers once the VPS committed
 * it, with the attachment: the row is inserted LAST, so a row always means
 * "this file really is on the VPS at this path". A chunk out of step answers
 * where the upload stands.
 */
export async function writeAttachmentChunk(
  session: AgentSession, vps: Vps, id: string, offset: number, bytes: Buffer,
): Promise<AttachmentProgress> {
  const landed = getAttachment(session.id, id);
  if (landed) return { attachment: landed };
  const claim = reservations.get(id);
  if (!claim || claim.sessionId !== session.id || !claim.uploadId) throw new UploadGone();
  if (claim.busy) throw new UploadBusy();
  claim.busy = true;
  claim.at = Date.now();
  try {
    if (claim.copy) await writeCopy(claim, offset, bytes);
    const r = await writeUploadChunk(vps.id, claim.uploadId, offset, bytes);
    if (!r.ok) {
      if (claim.cancelled) throw new Error('upload cancelled');
      if (r.received != null) return { received: r.received };
      claim.uploadId = null;
      if (r.reason === 'gone') throw new UploadGone();
      throw new Error(`upload to ${vps.name} failed: ${r.error}`);
    }
    if (!r.done) return { received: r.received ?? offset + bytes.length };

    claim.uploadId = null;
    const remotePath = `${claim.dir}/${claim.name}`;
    const localPath = await commitCopy(claim);
    if (claim.cancelled) {
      // Called off during the commit: gone from both sides BEFORE its name is free.
      if (localPath) await fs.rm(path.join(uploadsRoot(), localPath), { force: true }).catch(() => {});
      await unlinkRemoteAttachment(vps, remotePath);
      throw new Error('upload cancelled');
    }
    const row: AgentSessionAttachment = {
      id, sessionId: session.id, name: claim.name, remotePath, localPath,
      size: claim.size, mime: claim.mime, createdAt: Math.floor(Date.now() / 1000),
    };
    db.insert(sessionAttachments).values(row).run();
    claim.copy = false;   // it is the row's now
    release(claim);
    return { attachment: row };
  } finally {
    claim.busy = false;
    if (claim.cancelled) release(claim);
  }
}

// The hub copy: a convenience, so its failure (disk full…) never fails the upload.
const copyPath = (r: Reservation) => path.join(r.sessionId, `${r.id}__${r.name}`);
const partPath = (r: Reservation) => path.join(uploadsRoot(), `${copyPath(r)}.part`);

async function writeCopy(r: Reservation, offset: number, bytes: Buffer): Promise<void> {
  try {
    await fs.mkdir(path.dirname(partPath(r)), { recursive: true });
    const file = await fs.open(partPath(r), offset === 0 ? 'w' : 'r+');
    try { await file.write(bytes, 0, bytes.length, offset); } finally { await file.close(); }
  } catch (e) {
    console.warn(`[attachments] no hub copy of ${r.name}: ${(e as Error).message}`);
    void fs.rm(partPath(r), { force: true }).catch(() => {});
    r.copy = false;
  }
}

async function commitCopy(r: Reservation): Promise<string | null> {
  if (!r.copy) return null;
  try {
    await fs.rename(partPath(r), path.join(uploadsRoot(), copyPath(r)));
    return copyPath(r);
  } catch { return null; }
}

/**
 * Forget an attachment: DB row + hub blob + best-effort remote unlink.
 *
 * The remote unlink is best-effort ON PURPOSE. The VPS may be unreachable, and
 * refusing to clean up the hub side because of that would leave the user stuck
 * with an entry they can't remove. The remote file is inside the user's own
 * `.charon/uploads/` directory, visible and deletable by hand.
 */
export async function removeAttachment(sessionId: string, id: string): Promise<boolean> {
  const att = getAttachment(sessionId, id);
  if (!att) return false;
  db.delete(sessionAttachments)
    .where(and(eq(sessionAttachments.sessionId, sessionId), eq(sessionAttachments.id, id)))
    .run();
  const blob = attachmentBlobPath(att);
  if (blob) await fs.rm(blob, { force: true }).catch(() => {});
  return true;
}

/** Best-effort remote unlink, fired after the row is gone. */
export async function unlinkRemoteAttachment(vps: Vps, remotePath: string): Promise<void> {
  await sshExec(vps, `rm -f ${shQuote(remotePath)}`, { timeoutMs: 15_000 }).catch(() => {});
}

/**
 * Drop every hub blob of a session. Called from deleteSession — the rows go
 * away by FK cascade, but the files on disk would otherwise leak forever.
 */
export async function purgeSessionBlobs(sessionId: string): Promise<void> {
  // sessionId is a UUID we generated, but resolve+contain anyway rather than
  // trusting it to be safe to join.
  const root = uploadsRoot();
  const dir = path.resolve(root, sessionId);
  if (dir !== root && !dir.startsWith(root + path.sep)) return;
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

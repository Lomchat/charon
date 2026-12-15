import 'server-only';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { agentSessions, db, sessionAttachments, type AgentSession, type AgentSessionAttachment, type Vps } from '@/lib/db';
import type { AttachmentReservation } from '@/lib/types/api';
import { listAgentClients } from '../agent/AgentClientPool';
import { sshExec, shQuote } from './sshExec';
// Naming rules live in a PLAIN module so they stay unit-testable (this file
// imports lib/db → server-only → unloadable under vitest). cf. verifyParse.ts.
import { sanitizeAttachmentName, uniqueRemoteName } from './attachmentNames';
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

// Hard cap per file. The blob crosses SSH base64-encoded (+33%), so 25 MB of
// file is ~34 MB on the wire — comfortably inside a single `base64 -d` pipe,
// and far below anything that would make the hub's memory footprint interesting.
// This is NOT a type/kind restriction: any 25 MB file goes through, whatever it
// contains.
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// Hub-side blob root, derived from DATABASE_URL so it follows a relocated data
// directory (Docker bind-mount, custom DATABASE_URL) instead of hard-coding
// ./data. Mirrors what lib/db/index.ts does with the same env var.
function uploadsRoot(): string {
  const dbPath = process.env.DATABASE_URL || './data/charon.db';
  return path.resolve(path.dirname(dbPath), 'uploads');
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
  at: number; uploading: boolean; cancelled: boolean;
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
    if (!r.uploading && Date.now() - r.at > RESERVATION_TTL_MS) reservations.delete(r.id);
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
    id, sessionId: session.id, vpsId: session.vpsId, dir, name, at: Date.now(), uploading: false, cancelled: false,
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
    if (f.size > MAX_ATTACHMENT_BYTES) return { error: `over ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB` };
    const name = uniqueRemoteName(taken, sanitizeAttachmentName(f.name));
    taken.add(name);
    const r = hold(session, dir, name);
    return { id: r.id, name, remotePath: `${dir}/${name}` };
  });
}

/** The upload was called off. One already on its way to the VPS rolls itself
 *  back when it lands (createAttachment). False = no such reservation. */
export function cancelReservation(sessionId: string, id: string): boolean {
  const r = reservations.get(id);
  if (!r || r.sessionId !== sessionId) return false;
  r.cancelled = true;
  if (!r.uploading) reservations.delete(id);
  return true;
}

/** The name this upload writes to. A reservation the hub no longer holds (it
 *  restarted) is taken again under the SAME name — its path is already in the
 *  message — or refused. */
function claimName(session: AgentSession, fileName: string, reserved?: { id: string; name: string }): Reservation {
  const dir = uploadsDir(session);
  if (!reserved) return hold(session, dir, uniqueRemoteName(takenNames(session.vpsId, dir), sanitizeAttachmentName(fileName)));
  const held = reservations.get(reserved.id);
  if (held) {
    if (held.sessionId !== session.id || held.name !== reserved.name) throw new Error('reservation mismatch');
    if (held.uploading) throw new Error('already uploading');
    return held;
  }
  if (sanitizeAttachmentName(reserved.name) !== reserved.name || takenNames(session.vpsId, dir).has(reserved.name)) {
    throw new Error('its name was taken meanwhile: attach the file again');
  }
  return hold(session, dir, reserved.name, reserved.id);
}

/**
 * Store a file for a session: hub copy + VPS copy + DB row.
 *
 * Order matters. The hub copy is written first (cheap, local, easy to roll
 * back), then the VPS push — because the VPS is the one that can fail for
 * interesting reasons (ssh down, disk full, cwd gone). The DB row is inserted
 * LAST, so a row always means "this file really is on the VPS at this path".
 * A half-uploaded attachment showing up in the Files tab, pointing at a path
 * the agent would fail to read, is worse than a clean error.
 *
 * `reserved` (reserveAttachments): the id and name the composer already wrote;
 * the id becomes the row's, so a POST retried after an ambiguous failure
 * answers the file that landed.
 */
export async function createAttachment(
  session: AgentSession,
  vps: Vps,
  file: { name: string; mime: string; bytes: Buffer },
  reserved?: { id: string; name: string },
): Promise<AgentSessionAttachment> {
  const landed = reserved && getAttachment(session.id, reserved.id);
  if (landed) return landed;
  if (file.bytes.length === 0) throw new Error('empty file');
  if (file.bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`file too large (${fmtBytes(file.bytes.length)} > ${fmtBytes(MAX_ATTACHMENT_BYTES)})`);
  }
  const claim = claimName(session, file.name, reserved);
  claim.uploading = true;
  try {
    const row = await pushAttachment(session, vps, file, claim);
    reservations.delete(claim.id);
    return row;
  } catch (e) {
    // A reserved name outlives the failure (its retry needs it); one taken
    // for this call only, or called off, does not.
    if (!reserved || claim.cancelled) reservations.delete(claim.id);
    throw e;
  } finally {
    claim.uploading = false;
    claim.at = Date.now();
  }
}

async function pushAttachment(
  session: AgentSession, vps: Vps, file: { mime: string; bytes: Buffer }, claim: Reservation,
): Promise<AgentSessionAttachment> {
  const { id, dir, name: remoteName } = claim;
  const cwd = dir.slice(0, -CHARON_UPLOADS_DIR.length - 1);
  const remotePath = `${dir}/${remoteName}`;

  // 1. Hub copy.
  const relDir = path.join(session.id);
  const absDir = path.join(uploadsRoot(), relDir);
  await fs.mkdir(absDir, { recursive: true });
  const relPath = path.join(relDir, `${id}__${remoteName}`);
  await fs.writeFile(path.join(uploadsRoot(), relPath), file.bytes);

  // 2. VPS copy, through the same base64-over-ssh-stdin pipe the agent deploy
  //    uses (bootstrap.ts). Written to a temp name then moved, so a truncated
  //    transfer can never leave a partial file at a path we then advertise to
  //    the agent as readable. Every interpolated value is shQuote'd (§14.11).
  const tmpPath = `${remotePath}.charon-part`;
  const cmd = [
    charonDirCommand(cwd, CHARON_UPLOADS_DIR),
    `base64 -d > ${shQuote(tmpPath)}`,
    `mv -f ${shQuote(tmpPath)} ${shQuote(remotePath)}`,
  ].join(' && ');
  // Budget: a slow link still has to finish. 60s floor + 4s per MB, so a 25 MB
  // file gets ~160s rather than dying at the default 30s.
  const timeoutMs = 60_000 + Math.ceil(file.bytes.length / (1024 * 1024)) * 4_000;
  const res = await sshExec(vps, cmd, { stdin: file.bytes.toString('base64'), timeoutMs });
  if (!res.ok) {
    // Roll the hub blob back — no row will exist, so it would be unreferenced.
    await fs.rm(path.join(uploadsRoot(), relPath), { force: true }).catch(() => {});
    const detail = (res.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 300);
    throw new Error(`upload to ${vps.name} failed${detail ? ': ' + detail : ''}`);
  }
  // Called off while it crossed: gone from both sides BEFORE its name is free.
  if (claim.cancelled) {
    await fs.rm(path.join(uploadsRoot(), relPath), { force: true }).catch(() => {});
    await unlinkRemoteAttachment(vps, remotePath);
    throw new Error('upload cancelled');
  }

  // 3. Row.
  const row: AgentSessionAttachment = {
    id,
    sessionId: session.id,
    name: remoteName,
    remotePath,
    localPath: relPath,
    size: file.bytes.length,
    mime: file.mime || '',
    createdAt: Math.floor(Date.now() / 1000),
  };
  db.insert(sessionAttachments).values(row).run();
  return row;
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

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

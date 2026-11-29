import { requireAccountProfile, accountProfileDirectory } from '@/lib/server/agent/accountProfiles';
import { eq } from 'drizzle-orm';
import { db, vps as vpsTable, sessionMessages, sessionLogs } from '@/lib/db';
import { requireApiSession } from '@/lib/server/session';
import { importExistingSession } from '@/lib/server/agent/sessionOps';
import { importJsonlMessages } from '@/lib/server/hub/importJsonl';
import { importCodexRolloutMessages } from '@/lib/server/hub/importCodexRollout';
import { importCursorAgentMessages } from '@/lib/server/hub/importCursorAgent';
import { importAntigravityMessages } from '@/lib/server/hub/importAntigravity';
import {
  asSessionProvider, isSessionMode, type SessionProvider,
} from '@/lib/sessionCapabilities';

// Storage remains provider-specific; exhaustive dispatch prevents an importer
// from being omitted when the provider union grows (§14.102).
type HistoryImporter = (
  vps: Parameters<typeof importJsonlMessages>[0],
  nativeId: string,
  cwd?: string,
  profileDir?: string,
) => ReturnType<typeof importJsonlMessages>;
const HISTORY_IMPORTERS: Record<SessionProvider, HistoryImporter> = {
  claude: importJsonlMessages,
  codex: importCodexRolloutMessages,
  // Cursor's store is the SDK's own, so its history comes back over the agent
  // RPC rather than off disk (§14.103).
  cursor: importCursorAgentMessages,
  // agy replays its own conversation over the agent RPC (`session/load`).
  antigravity: importAntigravityMessages,
};
import { deriveMessageStorage } from '@/lib/server/hub/messageWire';

// POST /api/sessions/import
// Body: { vpsId, nativeSessionId, cwd, name?, kind?, permissionMode? }
//
// 1. Creates an agent_sessions row with status='sleeping' and the nativeSessionId
//    (on a kind='codex' row that column holds the Codex THREAD id — §14.59)
// 2. Fetches the transcript from the VPS and inserts the historical messages in
//    DB -> the chat displays the history immediately after import.
//    Claude: ~/.claude/projects/<slug>/<uuid>.jsonl
//    Codex:  ~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl
// 3. On a later resume, the agent calls start_session(claude_session_id=...)
//    → ClaudeSDKClient(resume=…) or codex thread_resume(), so the conversation
//    continues with its real context on the backend side too.
export async function POST(req: Request) {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const body = await req.json();
  const vpsId = String(body.vpsId ?? '').trim();
  // `claudeSessionId` = the pre-rename field, still sent by a tab opened before a deploy.
  const nativeSessionId = String(body.nativeSessionId ?? body.claudeSessionId ?? '').trim();
  const cwd = String(body.cwd ?? '').trim();
  if (!vpsId || !nativeSessionId || !cwd) {
    return Response.json({ error: 'vpsId, nativeSessionId, cwd required' }, { status: 400 });
  }
  const kind = asSessionProvider(body.kind);

  const [v] = db.select().from(vpsTable).where(eq(vpsTable.id, vpsId)).all();
  if (!v) return Response.json({ error: 'vps not found' }, { status: 404 });

  try {
    const profile = requireAccountProfile(vpsId, kind, body.accountProfile);
    const profileDir = profile.number > 1 ? await accountProfileDirectory(vpsId, kind, profile.id) : undefined;
    if (profile.number > 1 && !profileDir) throw new Error('Account profile directory unavailable');
    // The mode namespaces are disjoint. If there is no explicit valid mode,
    // importExistingSession resolves the installation default.
    const permissionMode = isSessionMode(kind, body.permissionMode)
      ? body.permissionMode
      : undefined;
    const id = await importExistingSession({
      vpsId, cwd, nativeSessionId, kind,
      name: body.name ? String(body.name) : null,
      permissionMode, accountProfile: profile.id,
    });

    // Fetch + insert messages (best-effort: if it fails, the session is
    // still importable, just without visible history).
    let importedCount = 0;
    let importError: string | undefined;
    try {
      const r = await HISTORY_IMPORTERS[kind](v, nativeSessionId, cwd, profileDir);
      if (!r.ok) {
        importError = r.error;
      } else if (r.messages.length > 0) {
        // Bulk insert inside a transaction
        db.transaction((tx) => {
          for (const m of r.messages) {
            tx.insert(sessionMessages).values({
              sessionId: id,
              role: m.role,
              content: m.content,
              ...deriveMessageStorage(m.role, m.content),
              ...(m.ts ? { createdAt: m.ts } : {}),
              // ts_ms is the chronological key (§14.71) and must always be
              // set: without it an imported transcript would collapse onto a
              // single watermark instead of keeping its real timeline.
              // `m.ts` is unix SECONDS, like createdAt above.
              tsMs: m.ts ? m.ts * 1000 : Date.now(),
            }).run();
          }
        });
        importedCount = r.messages.length;
      }
      db.insert(sessionLogs).values({
        sessionId: id, level: importError ? 'warn' : 'info', event: 'import_history',
        detail: JSON.stringify({ count: importedCount, error: importError }),
      }).run();
    } catch (e: any) {
      importError = e?.message ?? String(e);
      db.insert(sessionLogs).values({
        sessionId: id, level: 'warn', event: 'import_history',
        detail: JSON.stringify({ error: importError }),
      }).run();
    }

    return Response.json({
      id,
      messagesImported: importedCount,
      importError,
    });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}

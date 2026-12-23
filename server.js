/**
 * The hub's process: ONE Node HTTP server.
 *   - every HTTP request → the Hono app (dist/server/index.cjs, built from
 *     server/http/: auth gate, pages, API, client build files);
 *   - `/api/shells/<id>/ws` upgrades → the shell WebSocket bridge below.
 * Dev (NODE_ENV != production): the UI is served by Vite (hot reload) in
 * front of the same app (`npm run dev`, scripts/dev.mjs).
 *
 * Architecture for `/api/shells/<id>/ws`:
 *   - Auth: direct SQLite read of the `sessions` table (the cookie value
 *     IS the session id, validated against expires_at; same logic as the
 *     HTTP gate, inlined here because the gate never sees an Upgrade).
 *   - Per WS connection: spawn its own `ssh ... charon-agent.pyz --connect`
 *     line-delimited JSON-RPC pipe to the agent — but all connections to a
 *     given VPS share one SSH ControlMaster (see sshShared.js), so opening
 *     a WS after the persistent AgentClient is up costs ~0 handshakes.
 *     `shell_subscribe` replays the durable-log TAIL (after_seq:0 +
 *     tail_bytes) on every (re)connect. Multiple WS tabs to the same shell
 *     = multiple agent clients, each independently subscribed. Cheap
 *     (~50KB RAM per Python connection agent-side) and isolation-friendly.
 *   - Wire protocol on the WS:
 *       Server → Browser:
 *         · binary frame  = raw shell output bytes (utf-8)
 *         · text frame    = JSON control: {type:'status'|'exit', ...}
 *       Browser → Server:
 *         · binary frame  = raw input bytes (keystrokes)
 *         · text frame    = JSON control: {type:'resize', cols, rows}
 *     Using binary for the high-volume data path avoids any JSON parse
 *     in the hot loop; control messages stay readable for debugging.
 */
// `.env` for `npm run dev`/`start` by hand; under systemd the unit's
// EnvironmentFile already set every key, and dotenv never overrides one.
require('dotenv').config({ quiet: true });
const { createServer } = require('node:http');
const { parse } = require('node:url');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const Database = require('better-sqlite3');

// §14.134: Node gives each address family 250 ms, then ABANDONS it for the
// next one. On a box without an IPv6 route, one lost SYN to a dual-stack host
// (api.telegram.org…) fails the whole request. Every outbound fetch reads this.
require('node:net').setDefaultAutoSelectFamilyAttemptTimeout(2500);

const dev = process.env.NODE_ENV !== 'production';
const hostname = process.env.HOST || '127.0.0.1';
const port = parseInt(process.env.PORT || '10556', 10);

// §12: never start on a weak MASTER_PASSWORD, in any environment. It is the
// login AND the key of every stored secret, so changing it on an existing hub
// goes through scripts/rotate-master-password.mjs, which re-encrypts them.
{
  const { masterPasswordProblem } = require('./lib/server/masterPasswordRule.js');
  const problem = masterPasswordProblem(process.env.MASTER_PASSWORD);
  if (problem) {
    console.error(`[config] ✖ ${problem}: refusing to start.`);
    console.error('[config]   New hub: put a long passphrase in .env.');
    console.error('[config]   Existing hub: stop it, then `node scripts/rotate-master-password.mjs` changes it and keeps the stored secrets.');
    process.exit(78); // EX_CONFIG
  }
}


// ── DB (auth + shell metadata) ────────────────────────────────────────────
const dbPath = process.env.DATABASE_URL || './data/charon.db';
const db = new Database(dbPath);
db.pragma('busy_timeout = 5000');
// Prepared statements (hot path: every WS upgrade hits sessionValid).
const STMT_SESSION = db.prepare('SELECT expires_at FROM sessions WHERE id = ?');
const STMT_SHELL = db.prepare('SELECT id, vps_id FROM shells WHERE id = ?');
const STMT_VPS = db.prepare('SELECT id, transport, ip, ssh_user, ssh_port FROM vps WHERE id = ?');
// Phantom-shell retirement: when the agent answers `shell_subscribe` with
// "shell not found", the shell is gone for good (bash exited / VPS rebooted)
// but a stale DB row would keep the sidebar entry alive and the browser
// reconnect-looping. Prune it right here — server.js already owns a SQLite
// handle — and tell the browser via a terminal {type:'gone'} control frame.
const STMT_DELETE_SHELL = db.prepare('DELETE FROM shells WHERE id = ?');
// Custom ssh key path (settings) — consumed by the WS shell proxy (P1.2).
const STMT_KEYPATH = db.prepare("SELECT value FROM app_settings WHERE key = 'ssh.private_key_path'");
// NOTE: there is deliberately NO replay cursor for shells (the vestigial
// `shells.last_seen_seq` column was dropped in migration 0016). The
// browser's xterm is the ONLY place the rendered scrollback lives — there
// is no Charon-side DB of the output — so on every (re)connect we replay
// the durable-log TAIL (after_seq:0 + tail_bytes) and the browser rebuilds
// its scrollback from scratch. An incremental cursor would replay "only
// what's new since last time", which for a freshly-recreated xterm
// (session switch, F5, reconnect) is nothing → blank terminal. See
// CLAUDE.md §14 gotcha 37.

const { readCookie } = require('./lib/server/cookieHeader.js');

// The cookie carries the RAW token; sessions.id stores its HMAC (see
// lib/server/sessionHash.js — shared with lib/server/auth.ts).
const { hashSessionToken } = require('./lib/server/sessionHash.js');
// Hub-wide auth switch (§12) — the same module the HTTP gate reads,
// because the gate never sees an Upgrade request and this gate would
// otherwise keep asking for a cookie the open hub no longer issues.
const { isAuthRequired, openHubKnowsHost } = require('./lib/server/authGate.js');
function sessionValid(id) {
  // No password configured for this hub ⇒ nothing to validate. `originAllowed`
  // still guards the handshake: it is not authentication, and cross-site WS
  // hijacking is exactly what it exists for.
  if (!isAuthRequired()) return true;
  if (!id || typeof id !== 'string') return false;
  const row = STMT_SESSION.get(hashSessionToken(id));
  if (!row) return false;
  return row.expires_at >= Math.floor(Date.now() / 1000);
}

// SSH plumbing shared with lib/server/agent/AgentClient.ts — single source
// of truth (options, remote python lookup, ControlMaster mux). The per-VPS
// ControlMaster socket means a WS open piggybacks on the persistent
// AgentClient's already-open TCP+handshake (~0ms instead of 200-2000ms).
// ServerAlive here is snappier (3 × 20s) than the AgentClient's (4 × 30s)
// so dead WS links surface fast and the browser can reconnect.
const { buildAgentSshArgs } = require('./lib/server/agent/sshShared.js');
const { machineCommand } = require('./lib/server/agent/machineTransport.js');

// How many bytes of trailing shell OUTPUT to replay on (re)connect (agent
// >= 0.9.0 `tail_bytes`). 512 KB comfortably fills xterm's 10k-line
// scrollback while making a reopen near-instant (vs. re-streaming the whole
// multi-MB log) and slashing VPS→hub egress. See CLAUDE.md §14 gotcha 37.
const SHELL_REPLAY_TAIL_BYTES = 512 * 1024;

function handleShellWs(ws, shellId) {
  const shellRow = STMT_SHELL.get(shellId);
  if (!shellRow) {
    // No DB row: the shell was already retired (or never existed). `gone` +
    // a CLEAN close (1000) — the browser treats 1000 as terminal, anything
    // else as "transient, reconnect with backoff" (which for a dead shell
    // means looping forever).
    try { ws.send(JSON.stringify({ type: 'gone' })); } catch {}
    try { ws.close(1000, 'shell not found'); } catch {}
    return;
  }
  const vpsRow = STMT_VPS.get(shellRow.vps_id);
  if (!vpsRow) { try { ws.close(1011, 'vps not found'); } catch {} return; }

  // Custom private key (ssh.private_key_path setting) — P1.2: the WS shell
  // proxy must authenticate exactly like the AgentClient does, else shells
  // break on any host using a non-default key. Read from DB per WS open
  // (cheap, and settings edits apply without a restart).
  let keyPath = null;
  try { keyPath = STMT_KEYPATH.get()?.value || null; } catch {}
  const sshArgs = buildAgentSshArgs(
    { ip: vpsRow.ip, sshUser: vpsRow.ssh_user, sshPort: vpsRow.ssh_port },
    { serverAliveInterval: 20, serverAliveCountMax: 3, keyPath },
  );
  const run = machineCommand(vpsRow, sshArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  const ssh = spawn(run.file, run.args, run.options);

  let nextRpcId = 1;
  let stdoutBuf = '';
  let alive = true;
  let subscribeRpcId = 0;

  const sendRpc = (method, params) => {
    if (!alive) return 0;
    const id = nextRpcId++;
    try {
      ssh.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    } catch {}
    return id;
  };

  // Replay the TAIL of the durable log (agent >= 0.9.0). Reopening a busy
  // shell used to re-stream the WHOLE log (tens of MB) → the user watched it
  // scroll for seconds before reaching the bottom, AND it re-egressed all
  // those bytes VPS→hub on every (re)connect. `tail_bytes` asks the agent for
  // only the last ~512 KB of OUTPUT (enough to fill xterm's 10k-line
  // scrollback), so a reopen is near-instant. We STILL send `after_seq: 0`:
  // older agents (< 0.9.0) ignore the unknown `tail_bytes` param and fall
  // back to the full-log replay (prior behavior — correct, just slower). The
  // browser wipes its xterm on the `replay_begin` we forward below, then
  // rebuilds the scrollback, so a fresh xterm (session switch, F5) AND an
  // in-place reconnect both end up showing the tail with no duplication.
  // (Contrast with Claude sessions, where SQLite is the source of truth and
  // an incremental after_seq cursor is correct.) See CLAUDE.md §14 gotcha 37.
  subscribeRpcId = sendRpc('shell_subscribe', { shell_id: shellId, after_seq: 0, tail_bytes: SHELL_REPLAY_TAIL_BYTES });

  // ── WS backpressure (P0.5) ────────────────────────────────────────────
  // ws.send is fire-and-forget: a slow browser link lets bufferedAmount grow
  // without limit while a busy shell streams (yes(1), build logs…) — hub
  // memory balloons per stuck tab. When the socket backs up past HIGH, pause
  // the ssh stdout stream (TCP backpressure propagates to the agent, whose
  // own bounded send-queue protects it) and poll until it drains below LOW.
  const BP_HIGH_BYTES = 4 * 1024 * 1024;
  const BP_LOW_BYTES = 512 * 1024;
  let bpTimer = null;
  const checkBackpressure = () => {
    if (bpTimer || ws.bufferedAmount <= BP_HIGH_BYTES) return;
    try { ssh.stdout.pause(); } catch {}
    bpTimer = setInterval(() => {
      if (ws.readyState !== 1 /* OPEN */ || ws.bufferedAmount < BP_LOW_BYTES) {
        clearInterval(bpTimer); bpTimer = null;
        try { ssh.stdout.resume(); } catch {}
      }
    }, 100);
  };

  ssh.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      // RPC responses: only the initial shell_subscribe matters — an error
      // there means the agent does NOT know this shell (it died while no
      // one was reconciling: VPS reboot, bash exit, holder killed). Retire
      // the phantom DB row and end cleanly so the browser shows "ended"
      // instead of reconnect-looping. input/resize responses stay ignored.
      if (typeof msg.id === 'number') {
        if (msg.id === subscribeRpcId && msg.error) {
          console.warn(`[charon ws] shell ${shellId} unknown to agent (${msg.error.message ?? msg.error.code}) — pruning`);
          try { STMT_DELETE_SHELL.run(shellId); } catch {}
          try { ws.send(JSON.stringify({ type: 'gone' })); } catch {}
          try { ws.close(1000, 'shell gone'); } catch {}
        }
        continue;
      }
      if (typeof msg.event === 'string') {
        if (msg.event === 'shell_output') {
          // Binary frame = raw bytes (utf-8). No JSON parse cost on the
          // browser side, just term.write().
          try { ws.send(Buffer.from(msg.data, 'utf8')); } catch {}
          checkBackpressure();
        } else if (msg.event === 'shell_status') {
          try { ws.send(JSON.stringify({ type: 'status', status: msg.status, cols: msg.cols, rows: msg.rows, pid: msg.pid })); } catch {}
        } else if (msg.event === 'shell_exit') {
          try { ws.send(JSON.stringify({ type: 'exit', code: msg.code })); } catch {}
          try { ws.close(1000, 'shell exited'); } catch {}
        } else if (msg.event === 'shell_idle') {
          // Transient "the shell finished something" signal (agent >= 0.8.0).
          // The push/telegram notification is sent server-side via the
          // persistent AgentClient's shell_watch (see shellNotify.ts); here we
          // just forward it to the browser as a control frame for an optional
          // in-terminal hint. Never replayed (the agent doesn't log it).
          try { ws.send(JSON.stringify({ type: 'idle', idleSeconds: msg.idle_seconds, burstSeconds: msg.burst_seconds, burstBytes: msg.burst_bytes })); } catch {}
        } else if (msg.event === 'replay_begin') {
          // Tell the browser to wipe its xterm before the full-history
          // replay so an in-place reconnect doesn't double the scrollback.
          try { ws.send(JSON.stringify({ type: 'replay_begin' })); } catch {}
        } else if (msg.event === 'replay_end') {
          try { ws.send(JSON.stringify({ type: 'replay_end' })); } catch {}
        }
      }
    }
  });
  ssh.stderr.on('data', () => { /* swallow — agent logs to its own file */ });
  ssh.on('exit', () => {
    alive = false;
    try { ws.close(1011, 'ssh closed'); } catch {}
  });

  ws.on('message', (data, isBinary) => {
    if (!alive) return;
    if (isBinary) {
      // Raw keystroke bytes. Buffer → utf-8 string for the JSON-RPC.
      const txt = Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
      sendRpc('shell_input', { shell_id: shellId, data: txt });
      return;
    }
    // Text frame = JSON control.
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m && m.type === 'resize' && Number.isFinite(m.cols) && Number.isFinite(m.rows)) {
      sendRpc('shell_resize', { shell_id: shellId, cols: m.cols, rows: m.rows });
    } else if (m && m.type === 'input' && typeof m.data === 'string') {
      // Convenience fallback: input as text. Same effect as binary.
      sendRpc('shell_input', { shell_id: shellId, data: m.data });
    }
  });

  const teardown = () => {
    if (!alive) return;
    alive = false;
    if (bpTimer) { clearInterval(bpTimer); bpTimer = null; }
    try { sendRpc('shell_unsubscribe', { shell_id: shellId }); } catch {}
    try { ssh.stdin.end(); } catch {}
    try { ssh.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { ssh.kill('SIGKILL'); } catch {} }, 1500);
  };
  ws.on('close', teardown);
  ws.on('error', teardown);
}

// ── Boot ──────────────────────────────────────────────────────────────────
// ── WS Origin allow-list (P1.4) ─────────────────────────────────────────────
// SameSite=lax does NOT protect WebSocket handshakes (the upgrade is a
// GET-like navigation → the cookie rides along cross-site). A hostile page
// could otherwise open ws://hub/api/shells/<id>/ws with the victim's cookie
// (cross-site WebSocket hijacking). Browsers always send Origin on WS: when
// present it must match the request Host, a forwarded host, or the
// configured public URL. Absent Origin (curl, native clients) → allowed,
// the session cookie is still required.
const STMT_PUBURL = db.prepare("SELECT value FROM app_settings WHERE key = 'app.public_url'");
function publicUrl() { try { return STMT_PUBURL.get()?.value || null; } catch { return null; } }
function originAllowed(req) {
  // An open hub also refuses names it does not know (DNS rebinding, §12).
  if (!isAuthRequired() && !openHubKnowsHost(req.headers.host, publicUrl())) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  let oHost;
  try { oHost = new URL(origin).host; } catch { return false; }
  const allowed = new Set();
  if (req.headers.host) allowed.add(req.headers.host);
  const xfh = req.headers['x-forwarded-host'];
  if (typeof xfh === 'string') for (const h of xfh.split(',')) allowed.add(h.trim());
  try {
    const pu = publicUrl();
    if (pu) allowed.add(new URL(pu).host);
  } catch {}
  return allowed.has(oHost);
}

// The HTTP side: the Hono app over the client build (production), or behind
// Vite's dev middleware (development).
async function httpListener() {
  const hub = require('./dist/server/index.cjs');
  if (!dev) {
    const clientDir = path.join(__dirname, 'dist', 'client');
    const app = hub.createHttpApp({
      templates: hub.prodTemplates(clientDir),
      clientDir,
      assetArchiveDir: path.join(__dirname, 'dist', 'assets-archive'),
    });
    return { hub, listener: hub.getRequestListener(app.fetch, { overrideGlobalObjects: false }) };
  }
  const { createServer: createVite } = await import('vite');
  const vite = await createVite({ root: __dirname, server: { middlewareMode: true }, appType: 'custom' });
  const app = hub.createHttpApp({ templates: hub.devTemplates(vite, __dirname), clientDir: null, assetArchiveDir: null });
  const honoListener = hub.getRequestListener(app.fetch, { overrideGlobalObjects: false });
  return { hub, listener: (req, res) => vite.middlewares(req, res, () => honoListener(req, res)) };
}

httpListener().then(({ hub, listener }) => {
  // BEFORE the first request (§14.45): agents connect at process boot.
  hub.bootHub();
  const server = createServer(listener);
  // maxPayload (P0.5): inbound frames are keystrokes + tiny JSON control —
  // 1 MiB is generous (a huge clipboard paste) and bounds a hostile frame.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  // Whatever an unauthenticated handshake makes throw costs that socket, never the hub.
  server.on('upgrade', (req, socket, head) => {
    try { onUpgrade(req, socket, head); } catch (e) {
      console.warn('[charon] refused a malformed WebSocket handshake:', e && e.message);
      socket.destroy();
    }
  });
  const onUpgrade = (req, socket, head) => {
    const { pathname } = parse(req.url || '');
    const m = pathname && pathname.match(/^\/api\/shells\/([a-f0-9]+)\/ws$/);
    if (!m) { socket.destroy(); return; }
    if (!originAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const sid = readCookie(req.headers.cookie, 'charon_session');
    if (!sessionValid(sid)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleShellWs(ws, m[1]));
  };

  server.listen(port, hostname, () => {
    console.log(`[charon] ready on http://${hostname}:${port}  (ws: /api/shells/<id>/ws)`);
  });
}).catch((e) => {
  console.error('[charon] failed to start:', e);
  process.exit(1);
});

// Screenshot capture for the README. Demo hub must be up on :10999 (demo.db,
// or set DEMO_BASE) with CHARON_DISABLE_AUTOCONNECT=1, and the isolated demo
// agent running (scripts/demo-agent-setup.sh). 100% fictitious data.
// Output → docs/img/.
//
// What this captures:
//   dashboard.png   the whole desktop, in the default theme (Nordic Tokyo)
//   editor.png      a file open in the editor, its explorer beside it
//   diff.png        the full-screen diff reader
//   shell.png       a LIVE terminal
//   mobile-*.png    the SAME UI on a phone
//   theme-*.png     the same in the four other themes (docs/screenshots.md)
//
// `This computer` is LIVE against the demo agent (files, git, terminal); the
// rest of the fleet is fictitious and unreachable on purpose.
//
// The sidebar is rendered in its DEFAULT compact mode ("details" OFF — forced
// here via localStorage so the shot matches the shipped default on any build).
// Browser fixtures supply account usage and session/runtime SSE snapshots.
// Files, Git, editor and terminal remain live against the isolated agent.
import { chromium } from 'playwright';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';

const BASE = process.env.DEMO_BASE || 'http://127.0.0.1:10999';
const OUT = 'docs/img';
const DB = process.env.DEMO_DB || './data/demo.db';
if (!/demo/.test(DB)) throw new Error('Capture requires a dedicated demo DB');
if (!['127.0.0.1', 'localhost'].includes(new URL(BASE).hostname)) throw new Error('Capture requires a local demo hub');
const LIVE_VPS = 'v_eu1';                 // the real local agent (see demo-seed)
const REPO = '/srv/checkout-service';     // its project (see demo-agent-setup.sh)
mkdirSync(OUT, { recursive: true });

const COOKIE = {
  name: 'charon_session', value: 'demo-session-screenshot',
  domain: new URL(BASE).hostname, path: '/', httpOnly: true, secure: false, sameSite: 'Lax',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();

// ── Fictitious accounts, their gauges and the context window ────────────────
const account = (id, provider, name, plan) => ({
  id, provider, number: 1, name, email: 'ada@example.com', displayName: 'Ada', organization: null, plan,
  accountKey: id, status: 'ok', lastError: null, accessExpiresAt: null, loginExpiresAt: null, lastRefreshAt: null,
  createdAt: 0, alwaysShow: false,
});
const gauges = (id, provider, plan, five, week) => ({
  ok: true, fetchedAt: Date.now(), provider, subscriptionType: plan, scope: 'account', accountProfile: id, accountKey: id,
  fiveHour: { utilization: five, resetsAt: iso(2.4 * 3600e3) },
  sevenDay: { utilization: week, resetsAt: iso(3.1 * 86400e3) },
  limits: [
    { kind: 'session', group: 'session', percent: five, severity: 'normal', resetsAt: iso(2.4 * 3600e3) },
    { kind: 'weekly_all', group: 'weekly', percent: week, severity: 'normal', resetsAt: iso(3.1 * 86400e3) },
  ],
});
// The ids demo-seed.mjs gives the sessions.
const CLAUDE = 'c1a0de0000000001', CODEX = 'c0de000000000001';
const accountsAnswer = {
  endpointAccounts: [],
  accounts: [account(CLAUDE, 'claude', '', 'max'), account(CODEX, 'codex', '', 'pro')],
  usage: { [CLAUDE]: gauges(CLAUDE, 'claude', 'max', 41, 63), [CODEX]: gauges(CODEX, 'codex', 'pro', 29, 47) },
  migration: { waiting: 0, unmatched: 0 }, resetNoticesSeen: [],
};
// The same two logins, as each machine's sessions see them.
const profilesAnswer = {
  profiles: ['v_eu1', 'v_api', 'v_stg', 'v_ml'].flatMap((vpsId) => accountsAnswer.accounts.map((a) => ({
    id: a.id, vpsId, provider: a.provider, name: a.name, number: 1, loggedIn: true, accountKey: a.id,
    displayName: a.displayName, email: a.email, plan: a.plan, organization: null, alwaysShow: false,
  }))),
};
const contextAnswer = { ok: true, total_tokens: 62_400, max_tokens: 200_000, percentage: 31.2, model: 'claude-opus-5-5' };

// ── Keep the demo DB in its seeded, healthy state before every shot ─────────
// Reset persisted fixtures before navigation; browser runtime snapshots also
// prevent background probes of fictitious VPSes from changing the scene.
const SESSION_STATUS = {
  s_auth: 'active', s_review: 'active', s_tests: 'thinking', s_build: 'active',
  s_mig: 'sleeping', s_docs: 'sleeping', s_pipe: 'sleeping',
};
// The seed's pending permission is dropped: its popup would cover the explorer.
function resetDemoState() {
  const db = new Database(DB);
  db.pragma('busy_timeout = 5000');
  db.prepare(`UPDATE vps SET agent_status='ok', agent_last_error=NULL, codex_available=1, claude_logged_in=1, codex_logged_in=1`).run();
  const up = db.prepare(`UPDATE agent_sessions SET status=? WHERE id=?`);
  for (const [id, st] of Object.entries(SESSION_STATUS)) up.run(st, id);
  db.prepare(`DELETE FROM session_pending_permissions WHERE id=?`).run('perm-1');
  db.close();
}
// File tabs opened by a previous shot would linger in the (shared, persisted)
// tab bar and change every later capture. Drop them between shots.
function closeFileTabs() {
  const db = new Database(DB);
  db.pragma('busy_timeout = 5000');
  try { db.prepare(`DELETE FROM tabs WHERE kind='file'`).run(); } catch {}
  db.close();
}

const browser = await chromium.launch({ executablePath: process.env.DEMO_CHROMIUM || undefined });
// SHOTS=editor,git → re-capture just those (names without .png).
const ONLY = (process.env.SHOTS || '').split(',').map((s) => s.trim()).filter(Boolean);

async function shot(ctxOpts, fn, file, opts = {}) {
  if (ONLY.length && !ONLY.includes(file.replace(/\.png$/, ''))) return;
  resetDemoState();
  if (!opts.keepFileTabs) closeFileTabs();
  const context = await browser.newContext({ colorScheme: 'dark', deviceScaleFactor: 2, ...ctxOpts });
  await context.addCookies([COOKIE]);
  // Compact sidebar = the shipped default ("details" OFF). Forced so the shot is
  // correct on any build (older builds still defaulted details ON).
  await context.addInitScript(() => {
    try { localStorage.setItem('hub.claude.showDetails.v1', '0'); } catch {}
  });
  await context.route('**/api/accounts', (route) => route.fulfill({ json: accountsAnswer }));
  const usageOf = (provider) => accountsAnswer.usage[provider === 'codex' ? CODEX : CLAUDE];
  await context.route('**/api/usage', (route) => route.fulfill({ json: {
    readings: (route.request().postDataJSON()?.targets ?? []).map((t) => ({ ...t, usage: usageOf(t.provider) })),
  } }));
  await context.route('**/api/vps/*/usage*', (route) => route.fulfill({ json: {
    usage: usageOf('claude'), codexUsage: usageOf('codex'), byProvider: { claude: usageOf('claude'), codex: usageOf('codex') },
  } }));
  await context.route('**/api/account-profiles*', (route) => route.fulfill({ json: profilesAnswer }));
  await context.route('**/api/sessions/*/context*', (route) => route.fulfill({ json: contextAnswer }));
  // Demo sessions have no provider process; keep their runtime fixture stable
  // while the real agent continues to serve files, Git and terminal traffic.
  const snapshotResponse = await context.request.get(`${BASE}/api/sessions`);
  if (!snapshotResponse.ok()) throw new Error('Cannot load demo sessions');
  const snapshot = await snapshotResponse.json();
  if (!snapshot.sessions.some((s) => s.id === 's_auth') ||
      snapshot.sessions.some((s) => !(s.id in SESSION_STATUS))) {
    await context.close();
    await browser.close();
    throw new Error('DEMO_BASE does not point to the seeded demo hub');
  }
  snapshot.meta = { builtPyzSha: snapshot.meta.builtPyzSha, builtAgentVersion: snapshot.meta.builtAgentVersion };
  snapshot.vpsRuntime = snapshot.vpsRuntime.map((v) => ({ ...v,
    agentStatus: 'ok', agentLastError: null, claudeLoggedIn: 1,
    codexAvailable: 1, codexLoggedIn: 1,
  }));
  await context.route(/\/api\/sessions(?:\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, meta: snapshot.meta, vpsRuntime: snapshot.vpsRuntime } });
  });
  const events = [
    ...snapshot.vpsRuntime.map((v) => ({ ...v, type: 'vps_status', sessionId: v.id })),
    ...Object.entries(SESSION_STATUS).map(([sessionId, status]) => ({ type: 'status', sessionId, status })),
    { type: 'model_notices', notices: [] },
  ];
  await context.route('**/api/events?*', (route) => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n' + events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
  }));
  const page = await context.newPage();
  try {
    await warmAgent(page);
    resetDemoState();
    const theme = opts.theme || 'nordic';
    await open(page);
    const status = await page.evaluate(async (id) => (await fetch('/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ 'app.theme': id }),
    })).status, theme);
    if (status !== 200) throw new Error(`Theme selection failed: ${status}`);
    await fn(page);
    await page.waitForFunction((id) => document.documentElement.dataset.theme === id, theme);
    await page.mouse.move(0, 0);
    if (await page.getByText('machine unreachable (ssh)', { exact: true }).isVisible()) throw new Error('Unhealthy demo fixture');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${OUT}/${file}`, animations: 'disabled', timeout: 60000 });
    console.log('✓ ' + file);
  } catch (e) {
    process.exitCode = 1;
    console.error('✗', file, String(e).slice(0, 400));
  }
  await context.close();
}

// `domcontentloaded` — NEVER networkidle (the SSE keeps the network busy forever).
async function open(page, path = '/') {
  // The demo hub SSRs while it is also opening SSH to the live box; the first
  // navigation after a warm-up occasionally blows a short timeout. Retry once.
  try {
    await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch {
    await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 45000 });
  }
}
const clickSession = async (page, label) => {
  const el = page.getByText(label, { exact: false }).first();
  await el.waitFor({ timeout: 12000 });
  await el.click();
};
// Tool panel tabs are icon-only when inactive; aria-label is the stable handle
// ('files' is the explorer, 'attach' the attachments — see ToolPanel § TABS).
const toolTab = (page, label) => page.locator(`.tp-tabs button[aria-label="${label}"]`);
// The pane re-renders under the pointer while the chat scrolls into place, so a
// plain click occasionally never lands. Retry, then force.
async function clickToolTab(page, label) {
  const b = toolTab(page, label);
  try { await b.click({ timeout: 5000 }); return; } catch {}
  // Last resort: a DOM click, immune to whatever is overlapping the panel
  // (the cross-session permission popup renders exactly over these tabs).
  await page.evaluate((l) => {
    document.querySelector(`.tp-tabs button[aria-label="${l}"]`)?.click();
  }, label);
  await sleep(400);
}
const treeRow = (page, name) => page.locator('.tt-name', { hasText: new RegExp(`^${name}$`) }).first();
// The panel's tabs TOGGLE: clicking the one already open folds the panel.
async function showTree(page) {
  if (!await treeRow(page, 'src').isVisible().catch(() => false)) await clickToolTab(page, 'files');
  await treeRow(page, 'src').waitFor({ timeout: 12000 });
}
// The first RPC to the live agent opens the SSH connection; git/tree calls made
// before it is up answer 'offline'. Warm it, then load the page.
async function warmAgent(page) {
  await page.request.get(`${BASE}/api/vps/${LIVE_VPS}/fs/list?root=${encodeURIComponent(REPO)}&path=`)
    .catch(() => {});
  await sleep(1200);
}

const PROMPT = 'Refactor the auth middleware';
async function openHero(page, query = '/?session=s_auth') {
  await warmAgent(page);
  await open(page, query);
  await page.getByText(PROMPT, { exact: false }).first().waitFor({ timeout: 12000 });
  await sleep(1500);   // let the chat settle: it steals clicks while it scrolls
}

// 1) The whole desktop.
await shot({ viewport: { width: 1760, height: 990 } }, async (page) => {
  await openHero(page);
  await showTree(page);
  await sleep(1200);
}, 'dashboard.png');

// 2) The editor — LIVE: the file the seeded conversation just created.
await shot({ viewport: { width: 1760, height: 990 } }, async (page) => {
  await openHero(page);
  await showTree(page);
  await treeRow(page, 'src').click({ timeout: 8000 });
  await treeRow(page, 'middleware').click({ timeout: 8000 });
  await treeRow(page, 'rateLimit\\.ts').dblclick({ timeout: 8000 });
  await page.locator('.cm-content').first().waitFor({ timeout: 12000 });
  await page.evaluate(() => getSelection()?.removeAllRanges());   // the double click selects text
  await sleep(1500);
}, 'editor.png');

// 3) The diff reader — opened from the git tab.
await shot({ viewport: { width: 1760, height: 660 } }, async (page) => {
  await openHero(page);
  await clickToolTab(page, 'git');
  await page.locator('.git-tab .gt-files li').first().waitFor({ timeout: 12000 });
  await page.locator('.git-tab .gt-open').first().click({ timeout: 8000 });
  await page.locator('.app-modal.dvm').first().waitFor({ timeout: 10000 });
  await sleep(1000);
}, 'diff.png');

// 4) Shell — a LIVE terminal on the demo agent, beside that box's sessions.
//    Created on demand so the shell tab/card appears next to them.
await shot({ viewport: { width: 1760, height: 990 } }, async (page) => {
  await open(page);
  // Mutations go through the PAGE's own fetch, not page.request: the session
  // cookie is SameSite=Lax, so an APIRequestContext POST/DELETE from
  // about:blank silently drops it and every call 401s.
  await page.evaluate(async () => {
    const j = await (await fetch('/api/vps/v_eu1/shells')).json().catch(() => ({ shells: [] }));
    // Otherwise every run stacks another 'deploy shell' card on the box.
    for (const sh of j.shells ?? []) await fetch('/api/shells/' + sh.id, { method: 'DELETE' });
    await fetch('/api/vps/v_eu1/shells', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '/srv/checkout-service', name: 'deploy shell' }),
    });
  }).catch(() => {});
  await sleep(1500);        // let the holder spawn
  await open(page);
  await clickSession(page, 'deploy shell');
  await page.locator('.xterm').first().waitFor({ timeout: 12000 });
  await sleep(2500); // WS connect + replay
  await page.locator('.xterm').first().click();
  // No `ls -l` (its owner column would print the demo user) and no line
  // carrying a URL (the wrapped-URL helper would pop over the shot).
  const cmds = [
    "export PS1='\\[\\e[38;5;75m\\]you@this-computer\\[\\e[0m\\]:\\[\\e[38;5;150m\\]\\w\\[\\e[0m\\]$ '",
    'clear', 'ls', 'git status -sb', 'git log --oneline -4', 'head -n 3 deploy.log',
    'git diff --stat',
  ];
  for (const c of cmds) { await page.keyboard.type(c); await page.keyboard.press('Enter'); await sleep(700); }
  // Typing takes long enough for the unreachable fictitious boxes to go red
  // (3 failed reconnects, §14.34). Re-green them and reload — the terminal
  // comes back from its durable tail replay, the health chips come back clean.
  resetDemoState();
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.locator('.xterm').first().waitFor({ timeout: 12000 });
  await sleep(2600);
}, 'shell.png');

// 5) Mobile — the SAME responsive UI at a phone width. The session list is an
//     off-canvas drawer opened with the ☰ header button.
await shot({ viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true }, async (page) => {
  await open(page, '/?session=s_auth');
  await page.getByLabel('open navigation').click({ timeout: 12000 });
  await page.getByText('refactor auth middleware', { exact: false }).first().waitFor({ timeout: 12000 });
  await sleep(1500);
}, 'mobile-select.png');

// 6) Mobile — deep-link into the chat (full-screen conversation + prompt bar).
await shot({ viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true }, async (page) => {
  await open(page, '/?session=s_auth');
  await page.getByText('Refactor the auth middleware', { exact: false }).first().waitFor({ timeout: 12000 });
  await sleep(2200);
}, 'mobile-chat.png');

// The dashboard in the other themes, selected through the
// normal settings API so CSS, editor, terminal and browser chrome stay in sync.
for (const theme of ['daylight', 'etonc', 'cupertino', 'cupertino-night']) {
  await shot({ viewport: { width: 1760, height: 990 } }, async (page) => {
    await open(page, '/?session=s_auth');
    await page.getByText('Refactor the auth middleware', { exact: false }).first().waitFor();
    await treeRow(page, 'src').waitFor();
    await sleep(1800);
    await page.locator('.app-chat').evaluate((el) => { el.scrollTop = 0; });
  }, `theme-${theme}.png`, { theme });
}
await browser.close();
console.log('done');

#!/usr/bin/env node
// The whole installed product, on a machine that has nothing (CI: Linux, macOS,
// WSL2). Expects install.sh to have just run; drives the hub over HTTP only.
//
//   node scripts/install-test.mjs [--providers] [--purge]
//
// One path, in the order a person lives it: the one-time link signs in, this
// computer installs itself, a terminal runs a command and survives a restart
// of the hub AND of the agent, files and git answer, a Claude session runs a
// tool and a Codex one answers (against a fake API on this machine: no account,
// no cost), and --purge leaves nothing behind. --providers also installs Cursor
// and Antigravity: their runtimes are per system, their sign-in is not tested.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const HOME = process.env.CHARON_HOME || path.join(os.homedir(), '.local', 'share', 'charon');
const CHARON = path.join(HOME, 'current', 'bin', 'charon');
const { WebSocket } = createRequire(path.join(HOME, 'current', 'app', 'server.js'))('ws');
const MAC = process.platform === 'darwin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const charon = (...args) => execFileSync(CHARON, args, { encoding: 'utf8' });
const started = Date.now();
const log = (s) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s] ${s}`);
const check = (ok, what, detail = '') => { if (!ok) throw new Error(`${what}${detail ? `: ${String(detail).slice(0, 1500)}` : ''}`); log(`ok  ${what}`); };

// A pooled connection of the hub that just restarted is dead: ask again.
const ask = async (url, init) => {
  try { return await fetch(url, init); } catch (e) {
    if (!/closed|ECONNRESET|EPIPE/.test(`${e.cause?.code} ${e.cause?.message}`)) throw new Error(`${url}: ${e.cause ?? e}`);
    return fetch(url, init);
  }
};

let base = '';
let cookie = '';
async function signIn() {
  const link = charon('link').match(/http:\S+/)[0].replace('localhost', '127.0.0.1');
  base = new URL(link).origin;
  const r = await ask(link, { redirect: 'manual' });
  cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
  check(r.status === 303 && cookie, 'the one-time link signs in', `${r.status} ${r.headers.get('location')}`);
  const again = await ask(link, { redirect: 'manual' });
  check(again.headers.get('location') === '/login', 'and only once');
}
async function api(method, p, body) {
  const r = await ask(base + p, {
    method, headers: { cookie, origin: base, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : null;
}
async function until(what, seconds, probe) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(700)) {
    try { last = await probe(); if (last) return last; } catch (e) { last = e.message; }
  }
  throw new Error(`timeout: ${what} (last: ${JSON.stringify(last)?.slice(0, 1500)})`);
}

/** A terminal as the browser drives it: returns what it printed. */
function terminal(shellId, input, want, seconds = 30) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/shells/${shellId}/ws`, { headers: { cookie, origin: base } });
    let out = '';
    const done = (fn, v) => { clearTimeout(timer); ws.close(); fn(v); };
    const timer = setTimeout(() => done(reject, new Error(`terminal: no ${want} in ${JSON.stringify(out.slice(-800))}`)), seconds * 1000);
    ws.on('error', (e) => done(reject, e));
    ws.on('open', () => { if (input) setTimeout(() => ws.send(Buffer.from(input)), 1500); });
    ws.on('message', (data, isBinary) => {
      if (isBinary) { out += data.toString(); if (want.test(out)) done(resolve, out); }
    });
  });
}

/** The Claude and OpenAI APIs, as little as a turn needs (Claude: one tool call). */
function fakeApi(command) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      const json = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (req.url.startsWith('/v1/models')) return json({ data: [{ id: 'fake-model', context_window: 200000 }] });
      if (req.url.startsWith('/v1/responses')) {
        const item = { type: 'message', role: 'assistant', id: 'item_1', status: 'completed', content: [{ type: 'output_text', text: 'codex answers here', annotations: [] }] };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const push = (type, v) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...v })}\n\n`);
        push('response.created', { response: { id: 'resp_1' } });
        push('response.output_item.done', { output_index: 0, item });
        push('response.completed', { response: { id: 'resp_1', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
        return res.end();
      }
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); return res.end('{}'); }
      if (req.url.includes('count_tokens')) return json({ input_tokens: 10 });
      const body = JSON.parse(raw || '{}');
      const last = body.messages?.at(-1);
      const answered = Array.isArray(last?.content) && last.content.some((b) => b.type === 'tool_result');
      const tools = (body.tools ?? []).map((t) => t.name);
      const block = tools.includes('Bash') && !answered
        ? { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command, description: 'install test' } }
        : { type: 'text', text: 'all done here' };
      if (!body.stream) return json({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [block], stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, v) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...v })}\n\n`);
      send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      if (block.type === 'tool_use') {
        send('content_block_start', { index: 0, content_block: { ...block, input: {} } });
        send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      } else {
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } });
      send('message_stop', {});
      return res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` })));
}

async function main() {
  await signIn();
  const { installs } = await api('GET', '/api/installs');
  check(installs.length === 1 && installs[0].vpsName === 'This computer', 'this computer is the first machine');
  const vpsId = installs[0].vpsId;
  const result = await until('the agent installs', 420, async () => {
    const i = (await api('GET', '/api/installs')).installs[0];
    return i.status === 'running' ? null : i;
  });
  check(result.status === 'success', 'its agent installs itself', JSON.stringify(result));

  const project = fs.mkdtempSync(path.join(fs.realpathSync(os.homedir()), 'charon-install-test-'));
  execFileSync('git', ['init', '-q', project]);
  fs.writeFileSync(path.join(project, 'hello.txt'), 'hello\n');

  const shell = await until('a terminal opens', 60, () => api('POST', `/api/vps/${vpsId}/shells`, { cwd: project }));
  const out = await terminal(shell.id, 'cd . && echo "pid=$$ shell=$0 $((40+2))-ok"; command -v git\r', /pid=\d+ shell=\S+ 42-ok/);
  const pid = out.match(/pid=(\d+) shell=(\S+) 42-ok/);
  check(pid, `a terminal runs commands (${pid?.[2]})`);

  const list = await api('GET', `/api/vps/${vpsId}/fs/list?root=${encodeURIComponent(project)}&path=`);
  check(JSON.stringify(list).includes('hello.txt'), 'the explorer lists files', JSON.stringify(list));
  const git = await api('GET', `/api/vps/${vpsId}/git/status?cwd=${encodeURIComponent(project)}`);
  check(JSON.stringify(git).includes('hello.txt'), 'git status answers', JSON.stringify(git));

  // A Claude turn with a real tool call, on a fake API.
  const proof = path.join(project, 'made-by-claude.txt');
  const fake = await fakeApi(`printf works > "${proof}"`);
  const { endpoint } = await api('POST', '/api/custom-endpoints', { vpsId, endpoint: { name: 'fake', baseUrl: fake.url, auth: 'api-key', token: 'install-test-token', model: 'fake-model' } });
  const session = await api('POST', '/api/sessions', { vpsId, cwd: project, kind: 'claude', permissionMode: 'bypass', endpoint: { savedId: endpoint.id, model: 'fake-model' } });
  const sid = session.id ?? session.session?.id;
  const readOf = (id) => api('GET', `/api/sessions/${id}`);
  const read = () => readOf(sid);
  const statusOf = async (id) => { const r = await readOf(id); return r.session?.liveStatus ?? r.session?.status; };
  await until('the Claude session starts', 120, async () => ['active', 'thinking'].includes(await statusOf(sid)));
  await api('POST', `/api/sessions/${sid}/input`, { content: 'go', clientMessageId: `install-test-${Date.now()}` });
  await until('the Claude turn ends', 120, async () => JSON.stringify(await read()).includes('all done here'))
    .catch(async (e) => { throw new Error(`${e.message}\nrequests: ${fake.requests.join(', ')}\n${JSON.stringify(await read()).slice(0, 3000)}`); });
  check(fs.existsSync(proof) && fs.readFileSync(proof, 'utf8') === 'works', 'a Claude session runs a tool here');
  const mode = fs.statSync(proof).mode & 0o777;
  check((mode & 0o044) === 0o044, 'files it writes keep the usual permissions', mode.toString(8));

  const machine = () => api('PATCH', `/api/vps/${vpsId}`, {});
  check((await machine()).codexAvailable === 1, 'Codex is installed', JSON.stringify(await machine()));
  const codex = await api('POST', '/api/sessions', { vpsId, cwd: project, kind: 'codex', endpoint: { savedId: endpoint.id, model: 'fake-model' } });
  const cid = codex.id ?? codex.session?.id;
  await until('the Codex session starts', 120, async () => ['active', 'thinking'].includes(await statusOf(cid)));
  await api('POST', `/api/sessions/${cid}/input`, { content: 'go', clientMessageId: `install-test-${Date.now()}` });
  await until('the Codex turn ends', 120, async () => JSON.stringify(await readOf(cid)).includes('codex answers here'))
    .catch(async (e) => { throw new Error(`${e.message}\nrequests: ${fake.requests.join(', ')}\n${JSON.stringify(await readOf(cid)).slice(0, 3000)}`); });
  log('ok  a Codex session answers here');
  await api('DELETE', `/api/sessions/${cid}`);

  if (process.argv.includes('--providers')) {
    await api('POST', '/api/settings', { 'cursor.enabled': 'true', 'antigravity.enabled': 'true' });
    const r = await api('POST', `/api/vps/${vpsId}/agent/update`);
    const m = await machine();
    check(m.cursorAvailable === 1 && m.antigravityAvailable === 1, `Cursor ${m.cursorSdkVersion} and Antigravity ${m.antigravityVersion} run here`, JSON.stringify([r, m]));
  }

  charon('restart');
  await signIn();
  await terminal(shell.id, 'echo "again=$$"\r', new RegExp(`again=${pid[1]}\\b`));
  check(true, 'the terminal survives a restart of the hub');

  if (MAC) execFileSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/io.github.lomchat.charon.agent`]);
  else if (spawnSync('systemctl', ['--user', 'restart', 'charon-agent']).status !== 0) log('--  no systemd: agent restart skipped');
  await until('the terminal survives a restart of the agent', 90, () => terminal(shell.id, 'echo "third=$$"\r', new RegExp(`third=${pid[1]}\\b`), 10));
  log('ok  the terminal survives a restart of the agent');
  await until('the Claude session is still there', 60, async () => ['active', 'sleeping'].includes(await statusOf(sid)));
  log('ok  so does the Claude session');
  await api('DELETE', `/api/sessions/${sid}`);
  fake.server.close();

  if (process.argv.includes('--purge')) {
    charon('uninstall', '--purge');
    await sleep(2000);
    const left = [HOME, path.join(os.homedir(), '.charon')].filter((p) => fs.existsSync(p));
    const procs = spawnSync('ps', ['-U', String(process.getuid()), '-o', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /\.charon\/|share\/charon\//.test(l) && !l.includes('install-test'));
    check(!left.length && !procs.length, 'uninstall --purge leaves nothing', [...left, ...procs].join('\n'));
  }
  fs.rmSync(project, { recursive: true, force: true });
  log('everything works');
  process.exit(0);
}
main().catch((e) => { console.error(`\nFAILED: ${e.stack ?? e}`); process.exit(1); });

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-host-'));
process.env.INEED_CONFIG_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createHost, startHttp, startTelegram } = await import('../src/serve.js');
const headers = { 'content-type': 'application/json', authorization: 'Bearer fixture' };
const gate = () => { let open; const promise = new Promise(r => { open = r; }); return { open, promise }; };
async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}
const answer = (res, content = 'OK') => res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
const cfg = baseUrl => ({ baseUrl, model: 'fixture', maxSteps: 3, mcp: false, memory: false, humanize: false });
async function api(t, host) {
  const server = await startHttp(host, { port: 0, token: 'fixture' });
  t.after(server.close);
  return `http://127.0.0.1:${server.port}`;
}
const get = (base, route, ms = 5000) => fetch(base + route, { headers, signal: AbortSignal.timeout(ms) });
const post = (base, text) => fetch(base + '/task', { method: 'POST', headers, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000) });
const watch = (base, id) => get(base, '/events?task=' + encodeURIComponent(id), 2000);
const frames = async response => {
  assert.equal(response.status, 200);
  return (await response.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
};

for (const phase of ['queued', 'running', 'finished', 'error']) {
  test(`filtered SSE: ${phase} subscriber receives one terminal event and EOF`, async t => {
    const pending = [], started = gate(), second = gate();
    const provider = await listen(t, (req, res) => { req.resume(); pending.push(res); (pending.length === 1 ? started : second).open(); });
    const host = createHost(cfg(provider), { cwd: root });
    const base = await api(t, host);
    const first = host.submit('first');
    await started.promise;
    const run = phase === 'queued' ? host.submit('second') : first;
    if (phase === 'finished') { answer(pending.shift()); await run; }
    const stream = await watch(base, run.id);
    if (phase === 'queued') {
      assert.deepEqual(await (await get(base, '/health')).json(), { ok: true, version: 1, busy: true, queued: 1 });
      answer(pending[0]); await second.promise; pending.shift();
    }
    if (phase === 'error') { const res = pending.shift(); res.writeHead(400); res.end('fixture error'); }
    else if (pending.length) answer(pending.shift());
    const events = await frames(stream);
    assert.deepEqual(events.map(e => e.type || 'ready'), phase === 'error' ? ['ready', 'started', 'error'] : ['ready', 'started', 'text', 'done']);
    assert.ok(events.every(e => e.task === run.id));
    assert.deepEqual(events.at(-1).changed, []);
    assert.equal(events.at(-1)[phase === 'error' ? 'partial' : 'aborted'], phase === 'error');
  });
}

test('IDs are unique across hosts; pending IDs survive completion-history eviction', async t => {
  const release = gate(), started = gate();
  const provider = await listen(t, async (req, res) => { req.resume(); started.open(); await release.promise; answer(res); });
  const host = createHost(cfg(provider), { cwd: root });
  const base = await api(t, host);
  const tasks = Array.from({ length: 36 }, (_, i) => host.submit('task ' + i));
  await started.promise;
  try { assert.ok(tasks.every(run => host.replay(run.id)), 'all accepted IDs must be addressable'); }
  finally { release.open(); await Promise.all(tasks); }
  const other = createHost(cfg(provider), { cwd: root }).submit('other'); await other;
  assert.notEqual(other.id, tasks[0].id);
  for (const id of [tasks[0].id, other.id]) assert.equal((await watch(base, id)).status, 404);
  assert.ok(host.replay(tasks.at(-32).id));
});

test('Telegram stop cancels its outstanding poll without accepting more work', { timeout: 5000 }, async t => {
  const polling = gate(), closed = gate();
  const bot = await listen(t, (req, res) => {
    req.resume();
    if (!req.url.endsWith('/getUpdates')) return res.end('{"ok":true,"result":{}}');
    polling.open(res); res.on('close', closed.open);
  });
  let calls = 0;
  const tg = await startTelegram({ submit() { calls++; return Promise.resolve({ answer: 'OK' }); } }, { token: 'fixture', chats: ['42'], apiBase: bot });
  const poll = await polling.promise; tg.stop();
  const didClose = await Promise.race([closed.promise.then(() => true), new Promise(r => setTimeout(r, 500, false))]);
  if (!didClose) poll.end(JSON.stringify({ ok: true, result: [{ update_id: 1, message: { chat: { id: 42 }, text: 'late' } }] }));
  assert.equal(didClose, true); assert.equal(calls, 0);
});

test('shutdown refuses new HTTP work and reports queued cancellation', async t => {
  const started = gate();
  const provider = await listen(t, req => { req.resume(); started.open(); });
  const host = createHost(cfg(provider), { cwd: root });
  const base = await api(t, host);
  const first = host.submit('running'); await started.promise;
  const queued = await (await post(base, 'waiting')).json();
  const stopping = host.stop(1000);
  const denied = await post(base, 'late'); await stopping;
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).id, undefined);
  assert.equal((await first).aborted, true);
  const events = await frames(await watch(base, queued.id));
  assert.deepEqual(events.map(e => e.type || 'ready'), ['ready', 'done']);
  assert.equal(events.at(-1).aborted, true);
  assert.deepEqual(await (await get(base, '/health')).json(), { ok: true, version: 1, busy: false, queued: 0 });
});

test('split UTF-8 and byte limit apply to the whole JSON body', async t => {
  const seen = [];
  const base = await api(t, { submit(text) { seen.push(text); return { id: 'fixture' }; } });
  const body = Buffer.from(JSON.stringify({ text: 'café 🫖' }));
  const reply = await new Promise((resolve, reject) => {
    const req = http.request(base + '/task', { method: 'POST', headers }, res => {
      let data = ''; res.on('data', c => { data += c; }); res.on('end', () => resolve(JSON.parse(data)));
    });
    req.on('error', reject);
    const split = body.indexOf(Buffer.from('é')) + 1;
    req.write(body.subarray(0, split)); req.end(body.subarray(split));
  });
  assert.equal(reply.accepted, 'café 🫖'); assert.equal(seen[0], reply.accepted);
  const fit = 'é'.repeat(49994) + 'a';
  assert.equal(Buffer.byteLength(JSON.stringify({ text: fit })), 100000);
  assert.equal((await post(base, fit)).status, 202);
  assert.equal((await post(base, fit + 'a')).status, 413);
});

test('POST requires a nonblank JSON string; preview preserves complete characters', async t => {
  const base = await api(t, { submit() { return { id: 'fixture' }; } });
  for (const text of [123, {}, [], null, '   ']) assert.equal((await post(base, text)).status, 400);
  const text = 'a'.repeat(119) + '🫖z';
  assert.equal((await (await post(base, text)).json()).accepted, text.slice(0, -1));
});

for (const policy of ['ask', 'allow']) {
  test(`remote ${policy}: verify file and shell effects`, async t => {
    const cwd = fs.mkdtempSync(path.join(root, 'perm-'));
    const provider = await listen(t, async (req, res) => {
      let raw = ''; for await (const part of req) raw += part;
      if (JSON.parse(raw).messages.some(m => m.role === 'tool')) return answer(res);
      const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        call('write_file', { path: 'sample.txt', content: 'fixture' }), call('shell', { command: 'echo fixture' })
      ] } }] }));
    });
    const host = createHost({ ...cfg(provider), permEdit: policy, permShell: policy }, { cwd });
    const result = await host.submit('fixture actions');
    assert.equal(result.answer, 'OK');
    assert.deepEqual([fs.existsSync(path.join(cwd, 'sample.txt')), result.ran.length], policy === 'ask' ? [false, 0] : [true, 1]);
  });
}

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
async function launch(t, args, ready, provider, extra = {}) {
  const cwd = fs.mkdtempSync(path.join(root, 'cli-'));
  fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify(cfg(provider)));
  const child = spawn(process.execPath, [cli, ...args], { cwd, env: { HOME: cwd, INEED_CONFIG_DIR: cwd, NO_COLOR: '1', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  t.after(async () => { if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  let output = ''; const listening = gate();
  child.stdout.on('data', data => { output += data; if (output.includes(ready)) listening.open(); });
  await Promise.race([listening.promise, exited.then(() => { throw new Error('CLI exited before listening'); })]);
  return { child, exited, output: () => output };
}

test('serve SIGTERM delivers running and queued terminal events before exit', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const started = gate();
  const provider = await listen(t, req => { req.resume(); started.open(); });
  const probe = http.createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(r => probe.close(r));
  const app = await launch(t, ['serve', '--token', 'fixture', '--port', String(port)], 'listening on', provider);
  const base = `http://127.0.0.1:${port}`;
  const first = await (await post(base, 'running')).json(); await started.promise;
  const next = await (await post(base, 'waiting')).json();
  const streams = await Promise.all([first, next].map(r => watch(base, r.id)));
  app.child.kill('SIGTERM');
  const [active, waiting] = await Promise.all(streams.map(frames));
  assert.equal(active.at(-1).aborted, true);
  assert.deepEqual(waiting.map(e => e.type || 'ready'), ['ready', 'done']); assert.equal(waiting.at(-1).aborted, true);
  assert.deepEqual(await app.exited, [0, null]); assert.match(app.output(), /Stopped\./);
});

test('telegram SIGTERM exits during a synthetic long poll', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const poll = gate();
  const bot = await listen(t, (req, res) => { req.resume(); if (req.url.endsWith('/getUpdates')) poll.open(); else res.end('{"ok":true,"result":{}}'); });
  const app = await launch(t, ['telegram', '--token', 'fixture', '--chats', '42'], 'listening for Telegram', bot, { INEED_TELEGRAM_API: bot });
  await poll.promise; app.child.kill('SIGTERM');
  assert.deepEqual(await app.exited, [0, null]); assert.match(app.output(), /Stopped\./);
});

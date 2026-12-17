import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findAgent, connect } from '../src/acp.js';
import { acpTurn, closeAcp } from '../src/acpsession.js';

function fixture(t, mode) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-lifecycle-'));
  const stub = fileURLToPath(new URL('./fixtures/audit-acp-agent.mjs', import.meta.url));
  const log = path.join(cwd, '.events');
  const agent = findAgent('oc');
  const { commands, args } = agent;
  agent.commands = [process.execPath]; agent.args = [stub, 'fixture', mode];
  const env = { AUDIT_LOG: log };
  t.after(() => { closeAcp(); Object.assign(agent, { commands, args }); fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 }); });
  const events = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { cwd, env, events, connect: opts => connect({ command: process.execPath, args: agent.args, cwd, env, ...opts }),
    turn: opts => acpTurn({ model: 'oc:mock', text: 'fixture', cwd, env, fallback: false, ...opts }) };
}
test('already cancelled: never start an ACP child', async t => {
  const f = fixture(t, 'ok');
  assert.equal((await f.turn({ signal: AbortSignal.abort() })).aborted, true);
  assert.deepEqual(f.events(), []);
});
test('interrupt during initialize terminates the opening child before session/new', async t => {
  const f = fixture(t, 'slow');
  const ctrl = new AbortController(); const turn = f.turn({ signal: ctrl.signal });
  for (let n = 0; n < 200 && !f.events().some(e => e.method === 'initialize'); n++) await delay(10);
  assert.ok(f.events().some(e => e.method === 'initialize'));
  const start = Date.now(); ctrl.abort();
  assert.equal((await turn).aborted, true); assert.ok(Date.now() - start < 1500);
  assert.ok(!f.events().some(e => e.method === 'session/new'));
});
test('handshake deadline rejects without user intervention', async t => {
  const f = fixture(t, 'slow');
  await assert.rejects(async () => { const { agent } = await f.connect({ handshakeMs: 200 }); agent.stop(); }, /timed out/i);
  assert.ok(!f.events().some(e => e.method === 'session/new'));
});
test('normal ACP cancelled stopReason is a stopped task', async t => {
  const f = fixture(t, 'cancel'); const r = await f.turn({});
  assert.equal(r.aborted, true); assert.equal(r.stopReason, 'stopped');
});
test('dirty tracked file edited again and removed untracked path are both reported', async t => {
  const f = fixture(t, 'edit'); const git = (...args) => execFileSync('git', args, { cwd: f.cwd, stdio: 'pipe' });
  git('init', '-q'); fs.writeFileSync(path.join(f.cwd, 'tracked'), 'one');
  git('add', 'tracked');
  fs.writeFileSync(path.join(f.cwd, 'tracked'), 'two'); fs.writeFileSync(path.join(f.cwd, 'temporary'), 'fixture');
  const r = await f.turn({}); assert.ok(r.changed.includes('tracked')); assert.ok(r.changed.includes('temporary'));
});

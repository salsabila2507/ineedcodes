import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const file = rel => fileURLToPath(new URL(rel, import.meta.url));
const preload = new URL('./fixtures/audit-acp-preload.mjs', import.meta.url).href;
function fixture(t, model = 'mock') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-route-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cfg = path.join(home, 'config.json'), log = path.join(home, 'log');
  const profiles = { a: { baseUrl: 'https://a.invalid/v1', apiKey: 'A-TEST', model }, b: { baseUrl: 'https://b.invalid/v1', apiKey: 'B-TEST', model: 'mock' } };
  const config = (provider = 'a') => fs.writeFileSync(cfg, JSON.stringify({ providers: profiles, provider, memory: false, mcp: false, tui: false }));
  config(); fs.writeFileSync(log, '');
  const run = async (input, args = [], vars = {}) => {
    const child = spawn(process.execPath, ['--import', preload, file('../src/cli.js'), ...args], {
      cwd: home, timeout: 12000, killSignal: 'SIGKILL',
      env: { PATH: process.env.PATH, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home } : {}), HOME: home,
        INEED_CONFIG_DIR: home, NO_COLOR: '1', AUDIT_LOG: log, ...vars }
    });
    let stdout = '', stderr = '', pending = '';
    const lines = input.trimEnd().split('\n');
    let expect = '❯';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk; pending += chunk;
      if (expect && pending.includes(expect) && lines.length) {
        const line = lines.shift(); pending = '';
        expect = line === '/model' ? 'empty = keep current' : line.startsWith('/config model') ? 'model: '
          : line.startsWith('/config baseurl') ? 'base URL: ' : line.startsWith('/provider ') ? 'Provider: '
          : line === '/exit' ? null : '❯';
        child.stdin.write(line + '\n');
      }
    });
    child.stderr.on('data', c => { stderr += c; });
    const [status, signal] = await once(child, 'close');
    assert.equal(signal, null, stdout.slice(-700) + stderr); return { status, stderr, stdout };
  };
  const events = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { run, events, config, cfg, home };
}
const chats = (f, id) => f.events().filter(e => e.id === id && e.body);
const ok = child => assert.equal(child.status, 0, child.stderr);

test('new provider gets its own key and next prompt, not the previous conversation', async t => {
  const f = fixture(t);
  ok(await f.run('story-alpha\n/provider b\nstory-beta\n/exit\n'));
  const [b] = chats(f, 'b.invalid'); assert.equal(b.auth, 'Bearer B-TEST');
  assert.match(JSON.stringify(b.body), /story-beta/); assert.doesNotMatch(JSON.stringify(b.body), /story-alpha/);
});
test('editing base URL clears the old credential and starts fresh (including same host, new path)', async t => {
  const f = fixture(t);
  ok(await f.run('story-alpha\n/config baseurl https://a.invalid/other\nstory-beta\n/exit\n'));
  const b = chats(f, 'a.invalid').find(e => e.pathname.startsWith('/other/'));
  assert.ok(b); assert.equal(b.auth, undefined); assert.doesNotMatch(JSON.stringify(b.body), /story-alpha/);
  assert.equal(JSON.parse(fs.readFileSync(f.cfg)).providers.a.apiKey, '');
});
test('base URL override without a new key cannot borrow the saved key', async t => {
  const f = fixture(t); ok(await f.run('new-turn\n/exit\n', [], { INEED_BASE_URL: 'https://b.invalid/v1' }));
  assert.equal(chats(f, 'b.invalid')[0].auth, undefined);
  assert.equal(JSON.parse(fs.readFileSync(f.cfg)).providers.a.apiKey, 'A-TEST');
});
for (const way of ['--resume', '/resume', 'legacy']) test('saved route checked before transmission: ' + way, async t => {
  const f = fixture(t); ok(await f.run('saved-alpha\n/exit\n'));
  const dir = path.join(f.home, 'sessions');
  const [saved] = fs.readdirSync(dir); const id = saved.replace('.json', '');
  if (way === 'legacy') {
    const { history } = JSON.parse(fs.readFileSync(path.join(dir, saved)));
    fs.writeFileSync(path.join(dir, saved), JSON.stringify({ id, model: 'mock', history }));
  } else f.config('b');
  ok(await f.run((way === '--resume' ? '' : '/resume ' + id + '\n') + 'new-turn\n/exit\n', way === '--resume' ? [way] : []));
  const last = chats(f, way === 'legacy' ? 'a.invalid' : 'b.invalid').at(-1);
  assert.match(JSON.stringify(last.body), /new-turn/); assert.doesNotMatch(JSON.stringify(last.body), /saved-alpha/);
  assert.match(fs.readFileSync(path.join(dir, saved), 'utf8'), /saved-alpha/);
});
test('same endpoint restore retains conversation', async t => {
  const f = fixture(t); ok(await f.run('saved-alpha\n/exit\n')); ok(await f.run('next-turn\n/exit\n', ['--resume']));
  assert.match(JSON.stringify(chats(f, 'a.invalid').at(-1).body), /saved-alpha/);
});
test('ACP compaction never contacts API; switching to API does not forward ACP history', async t => {
  const f = fixture(t, 'oc:mock'); const text = 'agent-only-' + 'x'.repeat(8300);
  ok(await f.run(`${text}\n${text}\n${text}\n/compact\n/config model mock\nAPI-only\n/exit\n`));
  assert.equal(f.events().filter(e => e.method === 'session/prompt').length, 3);
  const sent = chats(f, 'a.invalid'); assert.equal(sent.length, 1); assert.doesNotMatch(JSON.stringify(sent), /agent-only-/);
});
test('switching from API to ACP does not forward a brief', async t => {
  const f = fixture(t); ok(await f.run('api-only\n/config model oc:mock\nnext-agent-turn\n/exit\n'));
  const prompt = f.events().find(e => e.method === 'session/prompt'); assert.equal(prompt.params.prompt[0].text, 'next-agent-turn');
});
test('catalog and noninteractive session never start personOnly', async t => {
  const f = fixture(t); ok(await f.run('/model\n\n/config model agy:mock\nmanual-only\n/exit\n'));
  assert.ok(f.events().some(e => e.id === 'opencode' && e.method === 'session/new'));
  assert.ok(!f.events().some(e => e.id === 'antigravity'));
});
test('failed ACP does not forward the current task to another agent', async t => {
  const f = fixture(t, 'oc:mock'); ok(await f.run('only-for-opencode\n/exit\n', [], { AUDIT_MODE: 'fail' }));
  assert.deepEqual(f.events().filter(e => e.method === 'session/prompt').map(e => e.id), ['opencode']);
});
test('API-only one-shot path refuses an ACP selection before HTTP', async t => {
  const f = fixture(t, 'oc:mock');
  const child = await f.run('', ['--child', 'fixture task']);
  assert.equal(child.status, 1); assert.match(child.stderr, /ACP/i); assert.deepEqual(f.events(), []);
});
test('API requests disallow implicit redirect of prompt bodies', async t => {
  const f = fixture(t); ok(await f.run('fixture task\n/exit\n'));
  assert.equal(chats(f, 'a.invalid')[0].redirect, 'error');
});
test('wizard retry asks for the new endpoint key before listing or testing', async t => {
  const f = fixture(t);
  const source = `import { wizard } from ${JSON.stringify(new URL('../src/wizard.js', import.meta.url).href)};
    const answers = ['https://a.invalid/v1','A-TEST','mock','b','https://b.invalid/v1','B-TEST'];
    await wizard(async () => { if (!answers.length) throw Error('unexpected prompt'); return answers.shift(); }, { save:false, modelSuffix:'' });`;
  const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e', source], { cwd: f.home,
    env: { HOME: f.home, INEED_CONFIG_DIR: f.home, AUDIT_LOG: path.join(f.home, 'log'), AUDIT_MODE: 'wizard-retry' } });
  child.stdout.resume(); let err = ''; child.stderr.on('data', c => { err += c; });
  assert.deepEqual(await once(child, 'close'), [0, null], err);
  const b = f.events().filter(e => e.id === 'b.invalid'); assert.equal(b.length, 2);
  assert.ok(b.every(e => e.auth === 'Bearer B-TEST'));
});
test('memory recalled from a global adapter is filtered to its originating endpoint', async t => {
  const f = fixture(t);
  const icm = path.join(f.home, 'memory.cjs');
  fs.writeFileSync(icm, `const fs = require('node:fs'); const [op,text] = process.argv.slice(2);
    if (op === 'remember') fs.appendFileSync('facts', text + '\\n');
    if (op === 'recall') console.log(fs.readFileSync('facts','utf8'));`);
  const source = `import {getMemoryProvider} from ${JSON.stringify(new URL('../src/memory.js', import.meta.url).href)};
    const a=getMemoryProvider({provider:'a',baseUrl:'https://a.invalid/v1'}), b=getMemoryProvider({provider:'b',baseUrl:'https://b.invalid/v1'});
    await a.store('only-for-alpha'); await b.store('only-for-beta');
    console.log(await b.recall('find fixture facts'));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { cwd: f.home, env: { INEED_ICM_PATH: icm } });
  let out = ''; child.stdout.on('data', c => { out += c; }); assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.match(out, /only-for-beta/); assert.doesNotMatch(out, /only-for-alpha/);
});

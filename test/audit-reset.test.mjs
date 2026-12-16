import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const url = 'http://127.0.0.1:1/v1';
const profiles = { one: { baseUrl: url, model: 'alpha' }, two: { baseUrl: url, model: 'beta' } };
const original = Buffer.from(JSON.stringify({ providers: profiles, provider: 'two', mode: 'plan' }, null, '\t') + '\r\n');

async function run(t, args, input, failSave = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-reset-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const cfg = path.join(dir, 'config.json');
  const observed = path.join(dir, 'observed');
  fs.writeFileSync(cfg, original);
  const preload = path.join(dir, 'mock.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    globalThis.fetch = async (url) => {
      if (!String(url).startsWith(${JSON.stringify(url + '/')})) throw new Error('outside fixture');
      fs.writeFileSync(${JSON.stringify(observed)}, fs.existsSync(${JSON.stringify(cfg)}) ? fs.readFileSync(${JSON.stringify(cfg)}) : 'missing');
      return Response.json(String(url).endsWith('/models') ? {data:[{id:'fresh-mini'}]} : {choices:[{message:{role:'assistant',content:'OK'}}]});
    };
    if (${failSave}) {
      const rename = fs.renameSync;
      fs.renameSync = (src, dst) => { if (dst === ${JSON.stringify(cfg)}) throw new Error('fixture rename refused'); return rename(src, dst); };
      syncBuiltinESMExports();
    }
  `);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
    cwd: dir, timeout: 5000,
    env: { HOME: dir, USERPROFILE: dir, INEED_CONFIG_DIR: dir, NO_COLOR: '1' }
  });
  let out = '';
  let sent = false;
  child.stderr.on('data', b => { out += b; });
  child.stdout.on('data', b => {
    out += b;
    if (typeof input !== 'string' && !sent && out.includes(input.when)) {
      sent = true;
      child.stdin.end(input.answer);
    }
  });
  if (typeof input === 'string') child.stdin.end(input);
  else if (input.before) child.stdin.write(input.before);
  const [status, signal] = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, sig) => resolve([code, sig]));
  });
  assert.equal(signal, null, 'CLI did not finish: ' + out.slice(-300));
  return { out, status, read: () => fs.readFileSync(cfg),
    observed: () => fs.readFileSync(observed), leftovers: fs.readdirSync(dir).filter(s => s.startsWith('config.json.tmp-')) };
}

for (const session of [false, true]) {
  const args = session ? [] : ['--reset'];
  const name = session ? '/reset' : '--reset';
  const prefix = session ? '/reset\n' : '';
  const confirm = answer => ({ before: prefix, when: '[y/N]', answer });
  for (const [scenario, answers] of [['default no', '\n'], ['no', 'n\n'], ['wizard cancel', 'yes\nq\n'], ['EOF', 'yes\n']]) {
    test(`${name}: ${scenario} keeps both profiles byte for byte`, async t => {
      const resume = session && scenario !== 'EOF';
      const r = await run(t, args, confirm(answers + (resume ? '/provider\n/exit\n' : '')));
      assert.deepEqual(r.read(), original);
      assert.match(r.out, /\[y\/N\]/);
      if (resume) assert.match(r.out, /active:\s*two/);
    });
  }
  test(`${name}: only replaces profiles after wizard success`, async t => {
    const r = await run(t, args, confirm(`yes\n${url}\nfixture\n\n` + (session ? '/exit\n' : '')));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.observed(), original);
    const saved = JSON.parse(r.read());
    assert.deepEqual(Object.keys(saved.providers), ['default']);
    assert.equal(saved.model, 'fresh-mini');
    assert.equal(saved.mode, 'build');
  });
  test(`${name}: failed rename preserves original and cleans staging file`, async t => {
    const r = await run(t, args, confirm(`y\n${url}\nfixture\n\n` + (session ? '/provider\n/exit\n' : '')), true);
    assert.deepEqual(r.read(), original);
    assert.deepEqual(r.leftovers, []);
    if (session) assert.match(r.out, /active:\s*two/);
    else assert.notEqual(r.status, 0);
  });
}

test('/provider add: cancel at name returns to the same session', async t => {
  const r = await run(t, [], '/provider add\nbatal\n/provider\n/exit\n');
  assert.deepEqual(r.read(), original);
  assert.doesNotMatch(r.out, /Setting up provider "batal"/);
  assert.match(r.out, /active:\s*two/);
});

test('/reset: a yes pasted with the command does not open the wizard', async t => {
  const r = await run(t, [], '/reset\ny\n');
  assert.deepEqual(r.read(), original);
  assert.match(r.out, /Cancelled/);
  assert.doesNotMatch(r.out, /1\. Pick a provider/);
});

for (const session of [false, true]) {
  const args = session ? [] : ['provider', 'add', 'three'];
  const prefix = session ? '/provider add three\n' : '';
  const tail = session ? '/provider\n/exit\n' : '';
  for (const [name, answer] of [['cancel', 'q\n' + tail], ['EOF before model', '']]) {
    test(`${session ? '/' : ''}provider add: ${name} leaves exact config`, async t => {
      const r = await run(t, args, `${prefix}${url}\nfixture\n${answer}`);
      assert.deepEqual(r.read(), original);
      if (session && name === 'cancel') assert.match(r.out, /active:\s*two/);
    });
  }
  test(`${session ? '/' : ''}provider add: commits only completed profile`, async t => {
    const r = await run(t, args, `${prefix}${url}\nfixture\n\n${tail}`);
    assert.deepEqual(r.observed(), original);
    assert.equal(r.status, 0, r.out);
    const saved = JSON.parse(r.read());
    assert.deepEqual(Object.keys(saved.providers), ['one', 'two', 'three']);
    assert.equal(saved.provider, 'three');
    assert.equal(saved.model, 'fresh-mini');
    assert.equal(saved.mode, 'plan');
    if (session) assert.match(r.out, /active:\s*three/);
  });
  test(`${session ? '/' : ''}provider add: failed save retains active profile`, async t => {
    const r = await run(t, args, `${prefix}${url}\nfixture\n\n${tail}`, true);
    assert.deepEqual(r.read(), original);
    assert.deepEqual(r.leftovers, []);
    if (session) assert.match(r.out, /active:\s*two/);
    else assert.notEqual(r.status, 0);
  });
}

test('Ctrl+C during the model test cancels, unlike explicit skip-and-save', async t => {
  const { timedTest } = await import('../src/wizard.js');
  t.after(() => process.stdin.pause());
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    const abort = new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('fixture cancelled')), { once: true }));
    setImmediate(() => process.stdin.emit('keypress', '\x03', { ctrl: true, name: 'c' }));
    return abort;
  });
  await assert.rejects(timedTest({ baseUrl: url, model: 'fresh-mini' }, { interactive: true, timeoutMs: 1000 }), { aborted: true });
});

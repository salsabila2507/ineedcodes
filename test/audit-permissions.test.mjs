import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(import.meta.url);
const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));
const prompt = '[n] no:';

// The child runs the real session + readline + tool executor. The parent releases
// each synthetic model response separately, without HTTP or a provider account.
if (process.argv[2] === 'session') {
  if (process.argv[3] === 'tui') {
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.stdout.columns = 110;
    process.stdout.rows = 40;
  }
  globalThis.fetch = async (_url, { body }) => {
    const last = JSON.parse(body).messages.at(-1);
    let message = { role: 'assistant', content: 'Finished.' };
    if (last.role === 'user') {
      process.send({ kind: 'request' });
      const [{ tool, args }] = await once(process, 'message');
      message = { role: 'assistant', content: null, tool_calls: [{ id: 'sample', type: 'function',
        function: { name: tool, arguments: JSON.stringify(args) } }] };
    } else if (last.role === 'tool') process.send({ result: last.content });
    return Response.json({ choices: [{ message }] });
  };
  const { startSession } = await import('../src/session.js');
  await startSession({ baseUrl: 'http://fixture.invalid/v1', model: 'fixture', apiKey: 'fixture', stream: false,
    memory: false, humanize: false, mcp: process.argv[4] === 'mcp', tui: process.argv[3] === 'tui' });
  process.stdin.on('data', chunk => { if (String(chunk) === 'y') process.send({ kind: 'partial' }); });
  process.send({ kind: 'ready' });
} else {
  test('input: fresh questions ignore queued lines and stop with their request', async () => {
    const { PassThrough } = await import('node:stream');
    const { createInterface } = await import('node:readline');
    const { makeInput } = await import('../src/ui.js');
    const input = new PassThrough();
    const rl = createInterface({ input });
    const ask = makeInput(rl);
    try {
      input.write('y\n');
      const opts = { fresh: true, onEof: 'n' };
      const ctrl = new AbortController();
      const first = ask('Sample A?', { ...opts, signal: ctrl.signal });
      ctrl.abort();
      assert.equal(await first, 'n');
      const second = ask('Sample B?', opts);
      input.write('n\ny\n');
      assert.equal(await second, 'n');
      const third = ask('Sample C?', opts);
      input.end();
      assert.equal(await third, 'n');
    } finally { rl.close(); }
  });

  async function session(t, mode = 'plain', mcpEnabled = false) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-'));
    const mcp = path.join(cwd, 'mcp.json');
    fs.writeFileSync(mcp, JSON.stringify({ fixture: { command: process.execPath, args: [fixture('mini-mcp.mjs')] } }));
    const child = fork(file, ['session', mode, mcpEnabled ? 'mcp' : 'files'], { cwd, silent: true, execArgv: [], env: {
      HOME: cwd, USERPROFILE: cwd, INEED_CONFIG_DIR: cwd, INEED_MCP_CONFIG: mcp,
      TERM: 'xterm', NO_COLOR: mode === 'tui' ? '0' : '1'
    } });
    const closed = once(child, 'close');
    t.after(async () => {
      child.stdin.end('/exit' + (mode === 'tui' ? '\r' : '\n'));
      const timer = setTimeout(() => child.kill(), 1500);
      try { await closed; } finally { clearTimeout(timer); }
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
    });
    let output = '', cursor = 0;
    child.stdout.setEncoding('utf8').on('data', s => { output += s; });
    child.stderr.setEncoding('utf8').on('data', s => { output += s; });
    async function see(text) {
      const start = Date.now();
      while (!output.includes(text, cursor)) {
        assert.ok(Date.now() - start < 4000, 'missing ' + text + ': ' + output.slice(-450));
        await new Promise(r => setTimeout(r, 10));
      }
      cursor = output.indexOf(text, cursor) + text.length;
    }
    const message = async () => (await once(child, 'message'))[0];
    assert.deepEqual(await message(), { kind: 'ready' });
    const line = s => child.stdin.write(s + (mode === 'tui' ? '\r' : '\n'));
    const start = async () => { line('sample task'); assert.deepEqual(await message(), { kind: 'request' }); };
    const write = name => child.send({ tool: 'write_file', args: { path: name, content: 'fixture' } });
    return { child, cwd, see, line, start, write, message };
  }

  for (const mode of ['plain', 'tui']) {
    test(mode + ': a submitted answer before the question cannot grant an edit', { timeout: 8000 }, async t => {
      const s = await session(t, mode);
      await s.start();
      s.line('a');
      // The TUI debounces unbracketed terminal input. Confirm dispatch before releasing the question.
      await s.see('question');
      const result = s.message();
      s.write('early.txt');
      const first = await Promise.race([s.see(prompt).then(() => 'asked'), result.then(() => 'ran')]);
      assert.equal(first, 'asked');
      s.line('n');
      assert.match((await result).result, /^Denied/);
      assert.equal(fs.existsSync(path.join(s.cwd, 'early.txt')), false);
    });

    test(mode + ': a fresh yes permits just the displayed edit', { timeout: 8000 }, async t => {
      const s = await session(t, mode);
      for (const [name, reply] of [['one.txt', 'y'], ['two.txt', 'n']]) {
        await s.start(); s.write(name); await s.see(prompt);
        const result = s.message(); s.line(reply); await result;
        await s.see('Done');
        assert.equal(fs.existsSync(path.join(s.cwd, name)), reply === 'y');
      }
    });

    test(mode + ': Enter cannot submit a yes started before the question', { timeout: 8000 }, async t => {
      const s = await session(t, mode);
      await s.start(); s.child.stdin.write('y'); assert.deepEqual(await s.message(), { kind: 'partial' });
      s.write('partial.txt'); await s.see(prompt);
      const result = s.message(); s.line('');
      assert.match((await result).result, /^Denied/);
      assert.equal(fs.existsSync(path.join(s.cwd, 'partial.txt')), false);
    });
  }

  for (const [tool, reset] of [['write_file', '/perm safe'], ['mcp_fixture_echo', '/perm shell ask'], ['write_file', '/config edit ask']]) {
    test(`${reset} revokes an active ${tool} grant`, { timeout: 8000 }, async t => {
      const s = await session(t, 'plain', tool.startsWith('mcp'));
      const call = () => s.child.send({ tool, args: tool === 'write_file' ? { path: 'out.txt', content: 'ok' } : { message: 'hello' } });
      await s.start(); call(); await s.see(prompt);
      const granted = s.message(); s.line('a');
      const first = (await granted).result;
      assert.doesNotMatch(first, /Denied|Error|Unknown/);
      if (tool.startsWith('mcp')) assert.match(first, /ECHO:hello/);
      await s.see('Done');
      s.line(reset); await s.see(reset === '/perm safe' ? 'ask first.' : reset.startsWith('/config') ? 'edit perm: ask' : 'ask.');
      await s.start(); const result = s.message(); call();
      assert.equal(await Promise.race([s.see(prompt).then(() => 'asked'), result.then(() => 'ran')]), 'asked');
      s.line('n'); assert.match((await result).result, /^Denied/);
    });
  }

  test('ACP cannot select allow_always for a one-time answer', async t => {
    const { AGENTS } = await import('../src/acp.js');
    const { acpTurn, closeAcp } = await import('../src/acpsession.js');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-acp-'));
    const agent = { id: 'fixture', short: 'fixture', name: 'fixture', commands: [process.execPath], args: [fixture('fake-acp.mjs')] };
    AGENTS.push(agent);
    t.after(() => { closeAcp(); AGENTS.pop(); fs.rmSync(cwd, { recursive: true, force: true }); });
    const r = await acpTurn({ model: 'fixture:fake-1', text: 'sample', cwd, fallback: false,
      env: { HOME: cwd, FAKE_ACP_MODE: 'always-only' }, hooks: { onApprove: async () => true } });
    assert.match(r.answer, /PERM:(?:cancelled|no-once)/);
  });
}

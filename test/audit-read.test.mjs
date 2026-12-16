import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('provider sees all requested text or a resumable character offset, even on one long line', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.INEED_CONFIG_DIR = path.join(dir, 'config');
  const { runObjective } = await import('../src/agent.js');
  const source = 'abc\n' + 'n'.repeat(59995) + '🌱' + 'sample'.repeat(2000);
  const medium = source.slice(0, 24000);
  fs.writeFileSync(path.join(dir, 'large.txt'), source);
  fs.writeFileSync(path.join(dir, 'medium.txt'), medium);
  const received = [];
  function tool(name, args) {
    return { tool_calls: [{ id: String(received.length), type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
  }
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    const last = JSON.parse(opts.body).messages.at(-1);
    if (last.role === 'tool') received.push(last.content);
    const n = received.length;
    let msg;
    if (n === 0) msg = tool('read_file', { path: 'medium.txt' });
    if (n === 1) msg = tool('read_file', { path: 'large.txt' });
    if (n === 2 || n === 4) msg = tool('read_file', { path: 'large.txt', offsetChars: Number(/offsetChars=(\d+)/.exec(last.content)?.[1]) });
    if (n === 3) msg = tool('read_file_range', { path: 'large.txt', offset: 2, limit: 1 });
    return Response.json({ choices: [{ message: { role: 'assistant', ...(msg ?? { content: 'Done' }) } }] });
  });
  const cfg = { baseUrl: 'https://fixture.invalid', model: 'fixture', mcp: false, memory: false };
  await runObjective(cfg, 'Read sample text files', dir, [], {});
  assert.equal(received[0].length, medium.length);
  assert.equal(received[0], medium);
  for (const i of [1, 3]) {
    const cut = Number(/offsetChars=(\d+)/.exec(received[i])?.[1]);
    assert.ok(cut > 0 && cut < source.length);
    assert.ok(received[i].includes(source.slice(i === 1 ? 0 : 4, cut)));
    assert.ok(received[i].isWellFormed());
    assert.equal(received[i + 1], source.slice(cut));
  }
});

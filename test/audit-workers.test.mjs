import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-workers-'));
process.env.INEED_CONFIG_DIR = path.join(dir, 'config');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { runObjective } = await import('../src/agent.js');
const cfg = { baseUrl: 'https://fixture.invalid', apiKey: 'fixture', model: 'fixture', mcp: false, memory: false };
const call = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const workers = ['alpha', 'beta', 'gamma'].map(id => call('spawn_agent', { role: 'research', objective: id }, id));
const task = (settings = {}, hooks = {}, extra = {}) => runObjective({ ...cfg, ...settings }, 'Read the sample notes', dir, [], hooks, extra);

function backend(t, reply) {
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, cfg.baseUrl + '/chat/completions');
    const { messages } = JSON.parse(opts.body);
    const result = await reply(messages);
    return Response.json({ choices: [{ message: { role: 'assistant', ...result } }], usage: { prompt_tokens: 30, completion_tokens: 10 } });
  });
}

test('all workers complete in bounded batches; no refusal replaces the last report', async t => {
  let active = 0, peak = 0;
  const started = [], reports = [];
  backend(t, async messages => {
    if (messages[0].content.includes('spawned by the lead agent')) {
      started.push(messages.at(-1).content);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { content: 'Sample reviewed' };
    }
    if (messages.at(-1).role === 'user') return { tool_calls: workers };
    reports.push(...messages.filter(m => m.role === 'tool'));
    return { content: 'Finished' };
  });
  const result = await task({ maxWorkers: 2 });
  assert.deepEqual(started, ['alpha', 'beta', 'gamma']);
  assert.equal(peak, 2);
  assert.deepEqual(reports.map(m => m.tool_call_id), started);
  assert.ok(reports.every(m => m.content.includes('[completed]')));
  assert.equal(result.aborted, false);
});

test('shared budget counts in-flight workers and stops new batches and lead requests', async t => {
  let requests = 0;
  const totals = [];
  backend(t, () => ++requests === 1 ? { tool_calls: workers } : { content: 'Reviewed' });
  const result = await task({ maxWorkers: 2, tokenBudget: 100 }, { onUsage: u => totals.push(u.input + u.output) });
  assert.equal(requests, 3);
  assert.deepEqual(totals, [40, 80, 120]);
  assert.deepEqual(result.usage, { input: 90, output: 30 });
  assert.equal(result.stopReason, 'budget');
});

test('rewrite usage reaches exact budget before next tool and lead request', async t => {
  let requests = 0;
  const copy = 'The sample notes describe the local garden in plain language.';
  backend(t, messages => {
    requests++;
    if (messages.length === 1) return { content: copy };
    if (requests === 1) return { tool_calls: [call('write_file', { path: 'copy.md', content: copy }), call('write_file', { path: 'after.txt', content: 'Later' }, 'later')] };
    return { content: 'Finished' };
  });
  const result = await task({ tokenBudget: 80, permEdit: 'allow' });
  assert.equal(requests, 2);
  assert.deepEqual(result.usage, { input: 60, output: 20 });
  assert.equal(result.stopReason, 'budget');
  assert.equal(fs.existsSync(path.join(dir, 'after.txt')), false);
});

test('skipMemory suppresses durable recall and storage for lead and writing workers', async t => {
  const { ICMAdapter } = await import('../src/memory.js');
  t.mock.method(ICMAdapter, 'recall', async () => '');
  t.mock.method(ICMAdapter, 'store', async () => true);
  backend(t, messages => {
    if (messages.at(-1).role === 'tool') return { content: 'Saved sample notes' };
    if (messages[0].content.includes('spawned by the lead agent')) return { tool_calls: [call('write_file', { path: 'worker.txt', content: 'worker' })] };
    return { tool_calls: [call('spawn_agent', { role: 'implement', objective: 'Write sample worker note' }), call('write_file', { path: 'lead.txt', content: 'lead' })] };
  });
  const settings = { memory: true, permEdit: 'allow', humanize: false };
  const before = process.env.INEED_NO_MEMORY;
  delete process.env.INEED_NO_MEMORY;
  try {
    for (const [extra, expected] of [[{}, 2], [{ skipMemory: true }, 2]]) {
      const res = await task(settings, {}, extra);
      assert.equal(res.aborted, false);
      assert.deepEqual([ICMAdapter.recall.mock.callCount(), ICMAdapter.store.mock.callCount()], [expected, expected]);
    }
  } finally {
    if (before !== undefined) process.env.INEED_NO_MEMORY = before;
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat, fetchModels } from '../src/provider.js';

test('provider catalog and conversation requests forbid HTTP redirects', async t => {
  const reqs = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    reqs.push(opts.redirect);
    return Response.json(url.endsWith('/models') ? { data: [{ id: 'test-model' }] } : { choices: [{ message: { content: 'Hi' } }] });
  });
  const cfg = { baseUrl: 'https://fixture.invalid/v1', model: 'test-model', apiKey: 'fixture' };
  await fetchModels(cfg);
  await chat(cfg, [{ role: 'user', content: 'Hello' }]);
  assert.deepEqual(reqs, ['error', 'error']);
});

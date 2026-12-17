import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { humanizeFile } from '../src/humanize.js';

async function rewrite(t, ext, src, reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes.' + ext);
  fs.writeFileSync(file, src);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: reply } }] }));
  await humanizeFile(reply ? { apiKey: 'fixture', model: 'fixture', baseUrl: 'https://fixture.invalid' } : {}, file, undefined, { root: dir });
  return fs.readFileSync(file, 'utf8');
}

for (const [name, src, reply] of [
  ['lost price', 'The annual sample subscription costs 49 dollars per year.', 'A free annual sample subscription is available for everyone.'],
  ['changed currency', 'The annual sample subscription costs 49 dollars per year.', 'The annual sample subscription costs 49 euros per year.'],
  ['swapped prices', 'The annual subscription costs 49 dollars.\nThe monthly subscription costs 19 dollars.', 'The annual subscription costs 19 dollars.\nThe monthly subscription costs 49 dollars.'],
  ['changed URL', 'The documentation lives at https://docs.example/plan for everyone.', 'The documentation lives at https://docs.example/plans for everyone.']
]) for (const ext of ['md', 'html']) test(`${ext}: reject ${name}`, async t => {
  const original = ext === 'md' ? src : src.split('\n').map(s => `<p>${s}</p>`).join('');
  assert.equal(await rewrite(t, ext, original, reply), original);
});

test('Markdown rules preserve relative, reference and bare link destinations', async t => {
  const original = '[Notes](docs/cutting-edge.md) and [guides][ref].\n[ref]: docs/world-class.md\nVisit https://docs.example/seamless/ for details.';
  assert.equal(await rewrite(t, 'md', original), original);
});

test('ordinary prose still accepts a safe rewrite', async t => {
  const original = 'Our sample notes explain how the garden is maintained.';
  const revised = 'Our notes explain how we look after the garden.';
  assert.equal(await rewrite(t, 'md', original, revised), revised);
});

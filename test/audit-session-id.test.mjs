import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

test('sessions saved in one minute always return the ID of their own checkpoint', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.INEED_CONFIG_DIR = dir;
  const { newSessionId, saveSession, loadSession, deleteSession, listSessions } = await import('../src/sessions.js');
  const RealDate = Date;
  let tick = 0;
  globalThis.Date = class extends RealDate {
    constructor() { super(2026, 11, 10, 9, 40); }
    static now() { return ++tick; }
  };
  t.after(() => { globalThis.Date = RealDate; });
  const base = newSessionId();
  const ids = new Set();
  for (let i = 0; i < 105; i++) {
    const id = saveSession({ history: [{ role: 'user', content: String(i) }] });
    assert.ok(!ids.has(id), `checkpoint ${i} shares ${id}`);
    ids.add(id);
    assert.equal(loadSession(id)?.history[0].content, String(i));
  }
  const id = [...ids].at(-1);
  assert.equal(saveSession({ id, history: ['updated'] }), id);
  assert.deepEqual(loadSession(id).history, ['updated']);
  assert.equal(loadSession(base).history[0].content, '0');
  assert.ok(listSessions().some(s => s.id === id));
  assert.equal(deleteSession(id), true);

  const files = fs.readdirSync(path.join(dir, 'sessions')).sort();
  const occupied = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('occupied'), { code: 'EEXIST' }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveSession({ history: ['not saved'] }), /not saved/i);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'sessions')).sort(), files);
  } finally { occupied.mock.restore(); syncBuiltinESMExports(); }
});

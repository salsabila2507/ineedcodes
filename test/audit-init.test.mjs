import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInit } from '../src/init.js';

const begin = '<!-- ineed:report begin -->';
const end = '<!-- ineed:report end -->';

function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-init-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return { cwd, file: path.join(cwd, 'AGENTS.md') };
}

for (const [name, original] of [
  ['common title', Buffer.from('# AGENTS.md\n\nDo not rename.  \n\n\n')],
  ['BOM, CRLF, non-UTF8 byte, no final newline', Buffer.concat([Buffer.from('\ufeff# AGENTS.md\r\n\r\n日本語 $1 $&: '), Buffer.from([0xff])])],
  ['legacy document and edited notes', Buffer.from('# AGENTS.md\n\nKeep edits here.\n\n<!-- ineed:init begin -->\r\n\r\n$& $1\r\n\r\n<!-- ineed:init end -->\r\n  ')],
]) {
  test(`two init runs preserve every original byte: ${name}`, t => {
    const { cwd, file } = project(t);
    fs.writeFileSync(file, original);
    let previous;
    for (let round = 1; round <= 2; round++) {
      runInit(cwd);
      const bytes = fs.readFileSync(file);
      assert.deepEqual(bytes.subarray(0, original.length), original);
      assert.equal(bytes.indexOf(begin), bytes.lastIndexOf(begin));
      assert.ok(bytes.indexOf(begin) >= original.length);
      if (previous) assert.deepEqual(bytes, previous);
      previous = bytes;
    }
  });
}

test('refresh changes the scan but neither side of its owned block', t => {
  const { cwd, file } = project(t);
  const prefix = Buffer.from('Preface\r\n\r\n\r\n');
  const tail = Buffer.from('\r\n\r\n## Appendix\r\n  NO TRIM  ');
  runInit(cwd);
  const fresh = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.concat([prefix, fresh, tail]));
  const original = fs.readFileSync(file);
  fs.writeFileSync(path.join(cwd, 'package.json'), '{"scripts":{"test":"node --test"}}');
  runInit(cwd);
  const next = fs.readFileSync(file);
  assert.deepEqual(next.subarray(0, next.indexOf(begin)), prefix);
  assert.deepEqual(next.subarray(next.indexOf(end) + end.length), original.subarray(original.indexOf(end) + end.length));
  assert.match(next.toString(), /npm run test/);
  assert.equal(next.indexOf(begin), next.lastIndexOf(begin));
});

test('ambiguous generated markers never trigger a guessed replacement', t => {
  const { cwd, file } = project(t);
  for (const source of [`${begin}\nmanual`, `${begin}\n${begin}\nmanual\n${end}`, `${end}\nmanual\n${begin}`]) {
    fs.writeFileSync(file, source);
    assert.throws(() => runInit(cwd), /marker/i);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

for (const session of [false, true]) {
  test(`${session ? '/init' : 'ineed init'} keeps the original across two command runs`, t => {
    const { cwd, file } = project(t);
    const env = { HOME: cwd, USERPROFILE: cwd, INEED_CONFIG_DIR: path.join(cwd, '.cfg'), NO_COLOR: '1' };
    if (session) {
      fs.mkdirSync(env.INEED_CONFIG_DIR);
      fs.writeFileSync(path.join(env.INEED_CONFIG_DIR, 'config.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', model: 'fixture' }));
    }
    const before = '# AGENTS.md\r\n\r\nUse only fixture data.  \r\n';
    fs.writeFileSync(file, before);
    let previous;
    for (let round = 0; round < 2; round++) {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), ...(session ? [] : ['init'])], {
        cwd, env, encoding: 'utf8', input: session ? '/init\n/exit\n' : '', timeout: 5000
      });
      assert.ifError(r.error);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /AGENTS.md updated/);
      const saved = fs.readFileSync(file, 'utf8');
      assert.ok(saved.startsWith(before));
      if (previous) assert.equal(saved, previous);
      previous = saved;
    }
  });
}

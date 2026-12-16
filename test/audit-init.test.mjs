import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

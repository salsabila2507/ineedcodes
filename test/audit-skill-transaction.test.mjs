import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-transaction-'));
process.env.INEED_CONFIG_DIR = path.join(root, 'config');
const { skillsSync } = await import('../src/skillssync.js');
const dest = path.join(process.env.INEED_CONFIG_DIR, 'skills');
const repo = path.join(root, 'source');
const source = path.join(repo, 'optional/skills-security');
const digest = value => createHash('sha256').update(value).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
const manifest = path.join(source, 'manifest.json');
const inventory = {};
for (const name of ['cards', 'paper']) {
  const text = `---\nname: ${name}\ngated: true\n---\nNeutral paper sample.\n`;
  fs.mkdirSync(path.join(source, name), { recursive: true });
  fs.writeFileSync(path.join(source, name, 'SKILL.md'), text);
  inventory[name + '/SKILL.md'] = digest(text);
}
git('init', '-q');
fs.writeFileSync(path.join(repo, '.gitattributes'), '* -text\n');
git('config', 'user.name', 'Local fixture');
git('config', 'user.email', 'fixture@example.invalid');
const commit = (files, extra) => {
  fs.writeFileSync(manifest, JSON.stringify({ version: 1, files, ...extra }));
  git('add', '.'); git('commit', '--allow-empty', '-qm', 'synthetic source');
};
const run = () => skillsSync({ repo });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

for (const kind of ['missing', 'unexpected', 'wrong digest', 'inspection-only']) {
  test('staging manifest rejects ' + kind + ' before modifying the destination', t => {
    const keep = Buffer.from('personal note\r\n');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'mine.txt'), keep);
    t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
    const files = { ...inventory };
    if (kind === 'missing') files['paper/notes.txt'] = digest('paper');
    if (kind === 'unexpected') delete files['cards/SKILL.md'];
    if (kind === 'wrong digest') files['paper/SKILL.md'] = digest('other');
    commit(files, { inspectionOnly: kind === 'inspection-only' });
    const result = run();
    assert.equal(result.ok, false);
    assert.match(result.error, /manifest/i);
    assert.deepEqual(fs.readdirSync(dest), ['mine.txt']);
    assert.deepEqual(fs.readFileSync(path.join(dest, 'mine.txt')), keep);
  });
}

test('a failed import leaves neither partial skills nor changes to personal bytes', t => {
  commit(inventory);
  fs.mkdirSync(dest, { recursive: true });
  const keep = Buffer.from('owner\r\n');
  fs.writeFileSync(path.join(dest, 'personal.txt'), keep);
  const original = fs.cpSync;
  let copied = 0;
  const stub = t.mock.method(fs, 'cpSync', (...args) => {
    if (++copied === 2) throw new Error('fixture I/O failure');
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = run();
    assert.match(result.error, /fixture I\/O failure/);
    assert.deepEqual(fs.readdirSync(dest), ['personal.txt']);
    assert.deepEqual(fs.readFileSync(path.join(dest, 'personal.txt')), keep);
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
  let links = 0;
  const link = fs.linkSync;
  const failPublish = t.mock.method(fs, 'linkSync', (...args) => {
    if (++links === 2) throw new Error('fixture publish failure');
    return link(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.match(run().error, /fixture publish failure/);
    assert.deepEqual(fs.readdirSync(dest), ['personal.txt']);
    assert.deepEqual(fs.readFileSync(path.join(dest, 'personal.txt')), keep);
  } finally { failPublish.mock.restore(); syncBuiltinESMExports(); }
  const rm = fs.rmSync;
  const cleanup = t.mock.method(fs, 'rmSync', (target, ...args) => {
    if (path.basename(target).startsWith('.skill-stage-')) throw Object.assign(new Error('fixture cleanup busy'), { code: 'EBUSY' });
    return rm(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const result = run();
    assert.equal(result.ok, true, result.error);
    assert.match(result.warning, /cleanup/);
  } finally { cleanup.mock.restore(); syncBuiltinESMExports(); }
  for (const file of Object.keys(inventory)) assert.equal(digest(fs.readFileSync(path.join(dest, file))), inventory[file]);
});

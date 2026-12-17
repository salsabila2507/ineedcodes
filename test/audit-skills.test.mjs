import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(dir, name, gate = '') {
  const dest = path.join(dir, name);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'SKILL.md'), `---\nname: ${name}\n${gate}---\nNeutral fixture.\n`);
}

test('legacy generator stages outside HOME and marks output gated (static check only)', () => {
  const source = fs.readFileSync(new URL('../scripts/build-security-skills.mjs', import.meta.url), 'utf8');
  const guard = source.indexOf('Refusing legacy home output');
  assert.ok(guard !== -1 && guard < source.indexOf('fs.mkdirSync('));
  assert.match(source, /const OUT = fs\.mkdtempSync\(path\.join\(tmp,/);
  assert.match(source, /'gated: true'/);
});

for (const kind of ['empty', 'missing-gate', 'collision']) {
  test(`sync refuses ${kind} before touching global state`, async t => {
    const root = sandbox(t);
    const cfg = path.join(root, 'cfg');
    process.env.INEED_CONFIG_DIR = cfg;
    const src = path.join(root, 'repo', 'optional', 'skills-security');
    fs.mkdirSync(src, { recursive: true });
    if (kind !== 'empty') fixture(src, 'alpha', kind === 'missing-gate' ? '' : 'gated: true\n');
    const sentinel = path.join(cfg, 'skills', 'beta', 'SKILL.md');
    if (kind === 'collision') {
      fixture(src, 'beta', 'gated: true\n');
      fs.mkdirSync(path.dirname(sentinel), { recursive: true });
      fs.writeFileSync(sentinel, 'user-owned');
    }
    // Model only the old Git filesystem result. No command or network access.
    const stub = t.mock.method(childProcess, 'spawnSync', (_, args) => {
      if (args[0] === 'clone') fs.cpSync(path.join(root, 'repo'), args.at(-1), { recursive: true });
      return { status: 0, stdout: 'fixture' };
    });
    syncBuiltinESMExports();
    t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
    // Separate copies isolate CONFIG_DIR at import time in each case.
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    for (const file of ['skillssync.js', 'config.js']) fs.copyFileSync(new URL(`../src/${file}`, import.meta.url), path.join(root, file));
    const { skillsSync } = await import(pathToFileURL(path.join(root, 'skillssync.js')));
    const r = skillsSync({ repo: path.join(root, 'repo') });
    if (kind === 'collision') {
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'user-owned');
      assert.deepEqual(fs.readdirSync(path.join(cfg, 'skills')), ['beta']);
    } else assert.equal(fs.existsSync(cfg), false);
    assert.equal(r.ok, false);

  });
}

test('unsigned global metadata stays gated, personal opt-in works, bundled pack stays out', async t => {
  const root = sandbox(t);
  const pkg = path.join(root, 'pkg');
  const src = path.join(pkg, 'src');
  const cfg = path.join(root, '.ineedcodes');
  const project = path.join(root, 'project');
  process.env.INEED_CONFIG_DIR = cfg;
  process.env.INEED_DEV_KEYWORD = 'fixture-keyword';
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"type":"module"}');
  for (const f of ['skills.js', 'config.js']) fs.copyFileSync(new URL(`../src/${f}`, import.meta.url), path.join(src, f));
  fixture(path.join(cfg, 'skills'), 'legacy');
  fixture(path.join(cfg, 'skills'), 'my-notes', 'gated: false\n');
  fixture(path.join(pkg, 'optional', 'skills-security'), 'optional-demo', 'gated: true\n');
  fixture(path.join(project, '.ineedcodes', 'skills'), 'format-demo');
  fixture(path.join(project, '.ineedcodes', 'skills'), 'bad-gate', 'gated: unknown\n');
  const { listSkills } = await import(pathToFileURL(path.join(src, 'skills.js')));
  for (const objective of ['', 'fixture-keyword']) {
    const legacy = objective ? ['legacy'] : [];
    assert.deepEqual(listSkills(project, objective).map(x => x.name).sort(), ['format-demo', 'humanizer', ...legacy, 'my-notes']);
    assert.deepEqual(listSkills(root, objective).map(x => x.name).sort(), ['humanizer', ...legacy, 'my-notes']);
  }
});

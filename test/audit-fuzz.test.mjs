import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const [name, body] of [
  ['nonzero exit', 'process.exitCode = 7'],
  ['missing persisted effect', 'process.exitCode = 0'],
]) {
  test(`fuzz rejects a clean-looking CLI with ${name}`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fuzz fixture '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'test'));
    fs.copyFileSync(fileURLToPath(new URL('./fuzz.mjs', import.meta.url)), path.join(root, 'test/fuzz.mjs'));
    fs.writeFileSync(path.join(root, 'src/cli.js'), `process.stdin.resume();process.stdin.on('end',()=>{${body}})`);
    const report = path.join(root, 'result.json');
    const run = spawnSync(process.execPath, [path.join(root, 'test/fuzz.mjs')], {
      env: { ...process.env, HOME: root, USERPROFILE: root, FUZZ_REPORT: report, FUZZ_ITERATIONS: '1', FUZZ_WORKERS: '1' },
      timeout: 30_000, encoding: 'utf8',
    });
    assert.equal(run.status, 1, run.stderr || run.stdout);
    const [sample] = JSON.parse(fs.readFileSync(report)).samples;
    assert.equal(sample.code, name === 'nonzero exit' ? 7 : 0);
    assert.equal(sample.timedOut, false);
    assert.equal(sample.signal, null);
    assert.equal(sample.effectOk, false);
  });
}

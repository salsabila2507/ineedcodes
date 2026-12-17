import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('process_start checks and runs a relative executable in the job directory', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-proc-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'job');
  fs.mkdirSync(cwd);
  const win = process.platform === 'win32';
  const file = win ? 'check.cmd' : 'check.sh';
  fs.writeFileSync(path.join(cwd, file), win ? '@echo fixture-ok\r\n' : '#!/bin/sh\necho fixture-ok\n', { mode: 0o700 });
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH };
  if (win) Object.assign(env, { SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec });
  const mod = new URL('../src/processes.js', import.meta.url);
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runProcTool } from ${JSON.stringify(mod.href)};
    const cwd = process.argv[1], name = 'audit';
    console.log(runProcTool('process_start', { name, command: process.argv[2] }, cwd).output);
    for (let i = 0; i < 100; i++) {
      if (!runProcTool('process_status', {}).output.includes('(running)')) break;
      await new Promise(r => setTimeout(r, 25));
    }
    console.log(runProcTool('process_output', { name }, cwd).output);
  `, cwd, (win ? '.\\' : './') + file], { env, encoding: 'utf8', timeout: 8000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Started "audit"/);
  assert.match(r.stdout, /fixture-ok/);
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2] ?? 'all';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-test-home-'));
const win = process.platform === 'win32';
const tmp = path.join(dir, 'tmp');
fs.mkdirSync(tmp);
const env = {
  HOME: dir, USERPROFILE: dir, TMPDIR: tmp, TEMP: tmp, TMP: tmp, CI: '1',
  XDG_CONFIG_HOME: path.join(dir, 'config'), APPDATA: path.join(dir, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(dir, 'AppData', 'Local'), INEED_CONFIG_DIR: path.join(dir, 'ineed'),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_ALLOW_PROTOCOL: 'file',
  npm_config_offline: 'true', npm_config_ignore_scripts: 'true', npm_config_cache: path.join(dir, 'npm-cache'),
  NODE_OPTIONS: '--require ' + JSON.stringify(path.join(root, 'test/loopback-only.cjs').split(path.sep).join('/')),
};
for (const key of ['SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'USERNAME', 'USER', 'LANG', 'LC_ALL', 'npm_execpath', 'FUZZ_REPORT', 'FUZZ_SEED', 'FUZZ_ITERATIONS', 'FUZZ_WORKERS']) {
  if (process.env[key]) env[key] = process.env[key];
}
// Never discover an installed ACP agent or ICM on the developer's PATH.
const bin = path.join(dir, 'bin');
fs.mkdirSync(bin);
const search = process.env.PATH.split(path.delimiter);
function locate(cmd) {
  for (const directory of search) {
    const p = path.join(directory, cmd);
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
}
try {
  if (win) {
    // Built-in OS utilities, Node and Git only; avoid npm's global shim directory.
    const git = locate('git.exe');
    const node = path.join(bin, 'node.exe');
    fs.copyFileSync(process.execPath, node);
    env.PATH = [bin, git && path.dirname(git), path.join(env.SystemRoot, 'System32')].filter(Boolean).join(path.delimiter);
  } else {
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    for (const cmd of ['git', 'tar', 'gzip', 'python3', 'script', 'which', 'sh', 'bash', 'env', 'sleep', 'dirname', 'basename', 'uname', 'tty', 'stty', 'ps', 'echo', 'cat', 'ls', 'chmod', 'rm', 'mkdir', 'sed', 'tr', 'wc', 'head', 'tail', 'grep']) {
      const p = locate(cmd);
      if (p) fs.symlinkSync(p, path.join(bin, cmd));
    }
    env.PATH = bin;
  }
  const audit = fs.readdirSync(path.join(root, 'test')).filter(f => f.endsWith('.test.mjs')).sort().map(f => 'test/' + f);
  const groups = { audit: [['--test', ...audit]], fuzz: [['test/fuzz.mjs']], smoke: [['test/smoke.mjs']], pack: [['test/pack.mjs']] };
  const steps = mode === 'all' ? [...groups.smoke, ...groups.pack, ...groups.audit] : groups[mode];
  if (!steps) throw new Error(`Unknown suite: ${mode}`);
  for (const args of steps) {
    const child = spawnSync(process.execPath, args, { env, cwd: root, stdio: 'inherit' });
    if (child.status !== 0) { process.exitCode = child.status ?? 1; break; }
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

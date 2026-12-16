// skillssync.js: download the optional security skills from the source repository
// into ~/.ineedcodes/skills. The npm package ships a clean core (the security pack
// is not bundled), so these skills are an explicit, opt-in download that never
// happens automatically. Override the source with INEED_SKILLS_REPO (tests, forks).

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONFIG_DIR } from './config.js';

const DEFAULT_REPO = 'https://github.com/salsabila2507/ineedcodes.git';
// the optional security pack lives under optional/skills-security in the repo
const SKILLS_SUBDIR = ['optional', 'skills-security'];

function metadataOK(dir) {
  const file = path.join(dir, 'SKILL.md');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const buf = Buffer.alloc(8192);
  const fd = fs.openSync(file, 'r');
  let n;
  try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
  const header = buf.toString('utf8', 0, n).replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1];
  const gates = header?.split('\n').filter(line => /^\s*gated\s*:/i.test(line));
  return gates?.length === 1 && /^gated:\s*true\s*$/.test(gates[0]);
}

function onlyRegularFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).every(e =>
    e.isFile() || (e.isDirectory() && onlyRegularFiles(path.join(dir, e.name))));
}

export function skillsSync(opts = {}) {
  const repo = opts.repo || process.env.INEED_SKILLS_REPO || DEFAULT_REPO;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-skills-'));
  try {
    const r = spawnSync('git', ['clone', '--depth', '1', '--quiet', repo, tmp], { encoding: 'utf8', timeout: 120_000 });
    if (r.status !== 0) return { ok: false, error: ((r.stderr ?? '') || 'git clone failed').trim().slice(0, 300) };
    // show exactly what was downloaded: an unpinned clone is only trustworthy if
    // the user can see which commit landed on their machine
    const head = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: tmp, encoding: 'utf8' });
    const commit = (head.stdout ?? '').trim();
    const src = path.join(tmp, ...SKILLS_SUBDIR);
    for (const dir of [path.dirname(src), src]) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, error: 'missing or invalid source directory' };
    }
    let entries;
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return { ok: false, error: 'the repository has no ' + SKILLS_SUBDIR.join('/') + ' folder' }; }
    const dest = path.join(CONFIG_DIR, 'skills');
    for (const dir of [CONFIG_DIR, dest]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return { ok: false, error: 'invalid destination directory' };
    }
    const skills = entries.filter(e => e.isDirectory());
    if (!skills.length) return { ok: false, error: 'source has no skills' };
    if (entries.some(e => !e.isDirectory() && !e.isFile())) return { ok: false, error: 'invalid source entry' };
    for (const e of skills) {
      const dir = path.join(src, e.name);
      if (!metadataOK(dir) || !onlyRegularFiles(dir)) return { ok: false, error: 'invalid skill files or missing visibility metadata' };
      if (fs.lstatSync(path.join(dest, e.name), { throwIfNoEntry: false })) return { ok: false, error: 'existing skill has no verified ownership: ' + e.name };
    }
    fs.mkdirSync(dest, { recursive: true });
    let copied = 0;
    const added = [];
    for (const e of skills) {
      fs.mkdirSync(path.join(dest, e.name));
      added.push(e.name);
      const from = path.join(src, e.name), to = path.join(dest, e.name);
      for (const entry of fs.readdirSync(from)) {
        fs.cpSync(path.join(from, entry), path.join(to, entry), { recursive: true, force: false, errorOnExist: true });
      }
      copied++;
    }
    return { ok: true, copied, dest, repo, commit, added, replaced: [] };
  } catch (err) {
    return { ok: false, error: 'sync failed: ' + err.message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

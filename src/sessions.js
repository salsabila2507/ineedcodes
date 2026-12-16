// sessions.js: session persistence. Conversation checkpoints live outside the repo,
// under the config dir, so users can leave and resume work (master prompt #34).
// IDs are HHMM-DDMM codes so /resume 1425-0609 just works.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { CONFIG_DIR as configDirPath } from './config.js';

const DIR = path.join(configDirPath, 'sessions');

const pad = n => String(n).padStart(2, '0');
const VALID_ID = /^\d{4}-\d{4}(-\d{1,8})?$/;
const validId = id => VALID_ID.test(String(id ?? ''));

export function newSessionId(d = new Date()) {
  return `${pad(d.getHours())}${pad(d.getMinutes())}-${pad(d.getDate())}${pad(d.getMonth() + 1)}`;
}

export function saveSession(data) {
  fs.mkdirSync(DIR, { recursive: true });
  const updating = validId(data.id);
  const base = updating ? data.id : newSessionId();
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = attempt === 0 ? base : `${base}-${randomInt(10_000_000, 100_000_000)}`;
    const target = path.join(DIR, id + '.json');
    const tmp = path.join(DIR, '.tmp-' + randomUUID());
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, JSON.stringify({ ...data, id, time: Date.now() }, null, 2)); }
      finally { fs.closeSync(fd); }
      if (updating) fs.renameSync(tmp, target);
      else {
        try { fs.linkSync(tmp, target); }
        catch (err) { if (err.code === 'EEXIST') continue; throw err; }
      }
      return id;
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  throw new Error('No free session ID; checkpoint not saved.');
}

// /clear used to empty the chat while the saved file kept every turn, which
// looks like the data was forgotten but is still on disk
export function deleteSession(id) {
  if (!validId(id)) return false;
  try {
    fs.unlinkSync(path.join(DIR, id + '.json'));
    return true;
  } catch { return false; }
}

export function listSessions() {
  try {
    return fs.readdirSync(DIR)
      .filter(f => f.endsWith('.json') && validId(f.slice(0, -5)))
      .map(f => { try { return { ...JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')), id: f.slice(0, -5) }; } catch { return null; } })
      .filter(Boolean).filter(s => (s.history?.length ?? 0) > 0)
      .sort((a, b) => b.time - a.time)
      .slice(0, 20);
  } catch { return []; }
}

export function loadSession(id) {
  if (!validId(id)) return null;
  try { return { ...JSON.parse(fs.readFileSync(path.join(DIR, id + '.json'), 'utf8')), id }; } catch { return null; }
}

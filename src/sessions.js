// sessions.js: session persistence. Conversation checkpoints live outside the repo,
// under the config dir, so users can leave and resume work (master prompt #34).
// IDs are HHMM-DDMM codes so /resume 1425-0609 just works.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { CONFIG_DIR as configDirPath } from './config.js';

const DIR = path.join(configDirPath, 'sessions');

const pad = n => String(n).padStart(2, '0');
const VALID_ID = /^\d{4}-\d{4}(-\d{1,2})?$/;
const validId = id => VALID_ID.test(String(id ?? ''));

export function newSessionId(d = new Date()) {
  return `${pad(d.getHours())}${pad(d.getMinutes())}-${pad(d.getDate())}${pad(d.getMonth() + 1)}`;
}

export function saveSession(data) {
  fs.mkdirSync(DIR, { recursive: true });
  const known = validId(data.id);
  let id = known ? data.id : newSessionId();
  const body = JSON.stringify({ ...data, id, time: Date.now() }, null, 2);
  const write = (file, payload, flag = 'w') => {
    // a torn write leaves invalid JSON, and the next /resume would find nothing:
    // write a temporary file and rename it into place
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, payload, { flag: flag === 'wx' ? 'wx' : 'w', mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  if (known) {
    write(path.join(DIR, id + '.json'), body);
    return id;
  }
  // existsSync then write is a race: two sessions saving in the same instant picked
  // the same id and one history overwrote the other. wx fails on an existing file
  const base = id;
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const target = path.join(DIR, candidate + '.json');
    const tmp = target + '.tmp-' + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...data, id: candidate, time: Date.now() }, null, 2), { mode: 0o600 });
      // link, not rename: link fails when the target exists, so the collision check
      // still works, and the file appears complete or not at all
      fs.linkSync(tmp, target);
      fs.unlinkSync(tmp);
      return candidate;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  return id;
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

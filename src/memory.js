// memory.js: MemoryProvider abstraction. Default adapter shells out to the `icm` CLI.
// The agent never depends on icm internals; if icm is missing or slow, memory is silently empty.

import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { routeId } from './routes.js';

function icm(args, timeoutMs = 10_000) {
  return new Promise(resolve => {
    let child;
    try {
      let bin = process.env.INEED_ICM_PATH;
      if (bin && !path.isAbsolute(bin)) return resolve(null);
      if (!bin && process.platform === 'win32') {
        bin = (process.env.PATH || '').split(path.delimiter).filter(p => path.isAbsolute(p))
          .map(p => path.join(p, 'icm.exe')).find(p => existsSync(p));
        if (!bin) return resolve(null);
      }
      if (bin && /\.(?:cmd|bat)$/i.test(bin)) return resolve(null);
      const js = bin && /\.[cm]?js$/i.test(bin);
      child = spawn(js ? process.execPath : bin || 'icm', js ? [bin, ...args] : args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(null); }, timeoutMs);
    child.stdout.on('data', c => {
      out += c.toString();
      if (out.length > 20_000) { try { child.kill('SIGKILL'); } catch {} }
    });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve(code === 0 ? out.slice(0, 8_000) : null);
    });
  });
}

export const ICMAdapter = {
  name: 'icm',

  // recall relevant durable memory for an objective. Returns '' when nothing/no icm.
  // Short inputs (chatter like "udah?" or "halo") skip the recall round-trip
  async recall(query, label) {
    if (!query?.trim() || query.trim().length < 10) return '';
    const out = await icm(['recall', `${label} ${query.slice(0, 200)}`, '--limit', '3', '--read-only']);
    if (!out) return '';
    const lines = out.split('\n').flatMap(line => {
      const start = line.indexOf('[ineed:');
      return start >= 0 && line.startsWith(label + ' ', start) ? [line.slice(start + label.length + 1).trim()] : [];
    });
    const text = lines.join('\n').slice(0, 2_000);
    return /no (memories|results)|\(empty\)/i.test(text) ? '' : text;
  },

  // store durable knowledge. Fire-and-forget friendly. Never stores secrets (caller filters).
  async store(content) {
    if (!content?.trim()) return false;
    const out = await icm(['remember', content.trim().slice(0, 1_000)]);
    return out !== null;
  },

  async available() {
    return (await icm(['--help'], 5_000)) !== null;
  }
};

// pick the provider. Only icm exists today; the abstraction keeps that swappable.
// Disable with config memory:false or env INEED_NO_MEMORY=1 (used by the test suite).
export function getMemoryProvider(cfg) {
  if (cfg?.memory === false) return null;
  if (process.env.INEED_NO_MEMORY === '1') return null;
  const label = `[ineed:${routeId(cfg)}]`;
  return {
    name: ICMAdapter.name,
    available: ICMAdapter.available,
    recall: query => ICMAdapter.recall(query, label),
    store: content => ICMAdapter.store(label + ' ' + String(content).replace(/\s+/g, ' ').trim())
  };
}

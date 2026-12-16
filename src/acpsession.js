// acpsession.js: let one ineed session use the models of every agent it has,
// not just the API provider. A model id of the form "agy:gemini-4-hydrogen" means
// "run this turn through Antigravity": the agent keeps its own sign-in and tools,
// so a plan or a free tier is enough and ineed needs no API key for it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { detect, findAgent, connect, handshake, describeUpdate, AUTH_REQUIRED } from './acp.js';
import { spawnSync } from 'node:child_process';

const configDir = () => process.env.INEED_CONFIG_DIR || path.join(os.homedir(), '.ineedcodes');
const cacheFile = () => path.join(configDir(), 'acp-models.json');
const DAY = 24 * 60 * 60 * 1000;

export function acpRoute(model) {
  const text = String(model ?? '');
  const cut = text.indexOf(':');
  if (cut <= 0) return null;
  const agent = findAgent(text.slice(0, cut));
  return agent ? { agent, model: text.slice(cut + 1) } : null;
}

const readCache = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
};

function writeCache(all) {
  try {
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(cacheFile(), JSON.stringify(all));
  } catch {}
}

// What one installed agent offers. Cached for a day, since a session that opens
// /model twice should not pay for a process and a handshake twice.
export async function catalogFor(agentId, { cwd = process.cwd(), fresh = false } = {}) {
  const agent = findAgent(agentId);
  if (!agent || agent.personOnly) return null;
  const cache = readCache();
  const hit = cache[agent.id];
  if (!fresh && hit && Array.isArray(hit.models) && Date.now() - (hit.at ?? 0) < DAY) return hit;
  const where = detect([agent])[0];
  if (!where?.found) return null;
  let session = null;
  // a slow or hung agent must not hold the model picker open forever, and the
  // connection that lands after the timeout must not survive as an orphan
  // the model list is a nicety: an agent that is slow to answer must not hold
  // /model for eight seconds, so this probe is shorter than a real turn
  const probeMs = Number(process.env.INEED_ACP_PROBE_MS) || 3500;
  try {
    session = await connect({ command: where.command, args: agent.args, cwd, signal: AbortSignal.timeout(probeMs) });
    const option = (session.agent.configOptions ?? []).find(o => o.category === 'model') ?? null;
    const entry = {
      at: Date.now(),
      command: where.command,
      models: (option?.options ?? []).map(o => ({ value: String(o.value), name: String(o.name ?? o.value) })),
      current: option?.currentValue ?? null
    };
    if (!entry.models.length) return null;
    // read again right before writing: catalogues are fetched for several agents at
    // once, and a snapshot taken earlier would drop the others
    const freshCache = readCache();
    freshCache[agent.id] = entry;
    writeCache(freshCache);
    return entry;
  } catch {
    return null;
  } finally {
    session?.agent.stop();
  }
}

// Every model of every agent this computer has, as model ids a session can pick.
export async function acpModels({ cwd = process.cwd(), fresh = false } = {}) {
  const found = detect().filter(a => a.found && !a.personOnly);
  const lists = await Promise.all(found.map(a => catalogFor(a.id, { cwd, fresh }).catch(() => null)));
  const out = [];
  found.forEach((agent, i) => {
    for (const m of lists[i]?.models ?? []) {
      out.push({ id: agent.short + ':' + m.value, short: agent.short, name: m.name, agent: agent.name });
    }
  });
  return out;
}

// What the folder looks like right now, cheaply: git answers in a repository,
// a two-level walk answers anywhere else. Used to say what an agent changed.
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.cache', 'target', 'vendor']);

function fingerprint(file) {
  try {
    const s = fs.lstatSync(file, { bigint: true });
    return [s.mode, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch { return 'missing'; }
}

function snapshot(cwd) {
  const git = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], { cwd, encoding: 'utf8' });
  if (git.status === 0 && typeof git.stdout === 'string') {
    const root = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).stdout?.trimEnd() || cwd;
    const map = new Map();
    const records = git.stdout.split('\0');
    for (let i = 0; i < records.length; i++) {
      const entry = records[i];
      if (!entry) continue;
      const status = entry.slice(0, 2);
      const file = entry.slice(3);
      // a rename or a copy carries its source path as the next record: skip it,
      // or it is read as a file of its own
      if (status[0] === 'R' || status[0] === 'C') i++;
      if (file) map.set(file, status + ':' + fingerprint(path.join(root, file)));
    }
    return { kind: 'git', map };
  }
  const map = new Map();
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else map.set(path.relative(cwd, full), fingerprint(full));
    }
  };
  walk(cwd, 0);
  return { kind: 'files', map };
}

// paths added or touched between two snapshots, newest-looking first
export function diffSnapshots(before, after, limit = 12) {
  const out = [];
  for (const [file, mark] of after.map) {
    if (before.map.get(file) !== mark) out.push(file);
  }
  for (const file of before.map.keys()) if (!after.map.has(file)) out.push(file);
  return out.slice(0, limit);
}

// Agents to try, in order: the one the user picked, then the others on this
// machine. An agent Google allows only in a person-driven session is never a
// fallback, because a fallback is by definition not a person choosing it.
export async function fallbackChain(model, { cwd = process.cwd(), fresh = false } = {}) {
  const chain = [String(model)];
  const first = acpRoute(model);
  if (!first) return chain;
  const wanted = first.model;
  for (const agent of detect()) {
    if (!agent.found || agent.personOnly || agent.id === first.agent.id) continue;
    const catalog = await catalogFor(agent.id, { cwd, fresh }).catch(() => null);
    const values = (catalog?.models ?? []).map(m => m.value);
    if (!values.length) continue;
    chain.push(agent.short + ':' + (values.includes(wanted) ? wanted : values[0]));
  }
  return chain;
}

// The lines an agent needs to pick up where the session is, short enough that it
// does not re-read everything: what was asked, and how it was answered.
export function briefFrom(history, { maxChars = 1200, perLine = 160 } = {}) {
  const lines = [];
  for (const m of (history ?? []).slice(-12)) {
    const text = String(m?.content ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    lines.push('- ' + (m.role === 'user' ? 'asked' : 'answered') + ': ' + (text.length > perLine ? text.slice(0, perLine - 1) + '…' : text));
  }
  // keep the newest lines that fit, since the last turns say where the work is
  const kept = [];
  let size = 0;
  for (const line of lines.reverse()) {
    if (size + line.length > maxChars) break;
    kept.unshift(line);
    size += line.length + 1;
  }
  return kept.join('\n');
}

// One live agent per (agent, model) for the life of the session: a follow-up then
// keeps the agent's own conversation instead of starting over.
const live = new Map();
// agents already told what happened earlier in this session
let briefed = new Set();

// A live agent keeps the handlers of whoever is driving the current turn, so a
// second turn (or a fallback) is never served by the previous turn's closures.
async function open(agent, cwd, model, { onUpdate, onPermission, env, signal }) {
  const key = agent.id + '|' + model + '|' + cwd;
  const cached = live.get(key);
  if (cached) {
    // a client whose turn ended in the stuck path is dead: a new one is started
    if (cached.client.alive === false) live.delete(key);
    else {
      cached.sink.onUpdate = onUpdate;
      cached.sink.onPermission = onPermission;
      return cached.client;
    }
  }
  const sink = { onUpdate, onPermission };
  const relay = {
    onUpdate: update => sink.onUpdate?.(update),
    onPermission: params => (sink.onPermission ?? (async () => null))(params)
  };
  const where = detect([agent])[0];
  if (!where?.found) {
    throw new Error(agent.name + ' is not installed here (no "' + agent.commands.join('" or "') + '"). Type /model to pick another model, or run ineed acp ' + agent.short);
  }
  let connected;
  try {
    connected = await connect({ command: where.command, args: agent.args, cwd, onUpdate: relay.onUpdate, onPermission: relay.onPermission, terminalAuth: false, env, signal });
  } catch (err) {
    // inside a session there is no room for the pick-a-sign-in prompt, so name the
    // exact command that fixes it instead of the raw protocol error
    if (err?.code === AUTH_REQUIRED) {
      throw new Error(agent.name + ' needs a sign-in first. Run: ' + agent.login + '   then try again.');
    }
    throw err;
  }
  const client = connected.agent;
  const option = (client.configOptions ?? []).find(o => o.category === 'model');
  if (option && model) {
    const offered = (option.options ?? []).map(o => o.value);
    if (offered.length && !offered.includes(model)) {
      // the agent dropped this model since the list was cached: drop the cache so
      // /model shows the truth, and say what happened in words the user can act on
      client.stop();
      const cache = readCache();
      delete cache[agent.id];
      writeCache(cache);
      throw new Error(agent.name + ' does not offer "' + model + '" any more. Type /model to pick another.');
    }
    if (option.currentValue !== model) {
      try {
        await handshake(client, () => client.setConfig(option.id, model), { signal });
      } catch (err) {
        client.stop();
        throw err;
      }
    }
  }
  live.set(key, { client, sink });
  return client;
}

export function closeAcp() {
  for (const { client } of live.values()) client.stop();
  live.clear();
  briefed.clear();
}

// Run one turn through an agent. Returns the same shape runObjective returns, so
// the session renders and stores it the same way.
async function attempt({ model, text, cwd, hooks, signal, history, env }) {
  const route = acpRoute(model);
  if (!route) throw new Error('not an agent model: ' + model);
  const { agent, model: modelId } = route;
  if (agent.personOnly) throw new Error(`Use ineed acp ${agent.short} directly in a terminal for a person-driven session.`);
  let answer = '';
  let touched = false;   // did the agent run or edit anything this turn?
  const onUpdate = update => {
    const d = describeUpdate(update);
    if (!d) return;
    if (d.stream) { answer += d.text; hooks.onDelta?.(d.text); return; }
    touched = true;
    hooks.onAcpLine?.(d.line);
  };
  // the agent's permission questions land on the same approval prompt ineed uses
  const onPermission = async params => {
    const options = params?.options ?? [];
    // a caller that already decides permissions (the acp chat) answers directly
    if (hooks.onPermission) {
      let pick = null;
      try { pick = await hooks.onPermission(params); } catch { pick = null; }
      return options.find(o => o.optionId === pick)?.optionId ?? null;
    }
    const once = options.find(o => o.kind === 'allow_once');
    const reject = options.find(o => o.kind === 'reject_once');
    // the title is the agent's own words: keep it on one screen line, since it is
    // shown in the approval prompt untruncated
    const full = String(params?.toolCall?.title ?? 'a tool');
    const title = full.length > 60 ? full.slice(0, 59) + '…' : full;
    const kind = String(params?.toolCall?.kind ?? '');
    const category = /edit|write|move|copy/i.test(kind) ? 'edit' : 'shell';
    // Session grants stay in ineed so a subsequent /perm safe can revoke them.
    if (!once) {
      hooks.onAcpLine?.('Permission denied: ' + title + ' has no allow-once option.');
      return reject?.optionId ?? null;
    }
    const verdict = hooks.isAllowed?.(category) || await hooks.onApprove?.(category, title, {});
    return (verdict === true || verdict === 'always' ? once : reject)?.optionId ?? null;
  };
  const stopped = () => ({ answer: answer.trim(), changed: [], ran: [], usage: null, aborted: true, stopReason: 'stopped' });
  if (signal?.aborted) return stopped();
  const before = snapshot(cwd);
  let client;
  try { client = await open(agent, cwd, modelId, { onUpdate, onPermission, env, signal }); }
  catch (err) { if (signal?.aborted) return stopped(); throw err; }
  if (signal?.aborted) return stopped();
  // the agent keeps its own conversation from here, so it is told the session's
  // story once, in a few lines, instead of being handed the whole transcript
  const brief = briefed.has(client) ? '' : briefFrom(history);
  const payload = brief
    ? 'Earlier in this session (context only, do not repeat it):\n' + brief + '\n\nNow: ' + text
    : text;
  briefed.add(client);
  const stop = () => client.cancel();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    hooks.onText?.('');
    const res = await client.prompt(payload);
    const aborted = Boolean(signal?.aborted || res?.stopReason === 'cancelled');
    return { answer: answer.trim(), changed: diffSnapshots(before, snapshot(cwd)), ran: [], usage: null, aborted, stopReason: aborted ? 'stopped' : res?.stopReason ?? 'end_turn', touched };
  } catch (err) {
    if (err && typeof err === 'object' && touched) err.touched = true;
    if (signal?.aborted || err?.code === 'cancelled') {
      return { answer: answer.trim(), changed: diffSnapshots(before, snapshot(cwd)), ran: [], usage: null, aborted: true, stopReason: 'stopped' };
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

export async function acpTurn({ model, text, cwd = process.cwd(), hooks = {}, signal, history = [], env }) {
  const result = await attempt({ model, text, cwd, hooks, signal, history, env });
  if (!result.aborted && result.stopReason !== 'cancelled' && !result.touched && !result.answer) throw new Error('the agent finished without an answer');
  return result;
}

// A session reset (/clear, /new, /resume) must not keep talking to an agent that
// still remembers the conversation the user just threw away.
export function resetAgents() {
  closeAcp();
}

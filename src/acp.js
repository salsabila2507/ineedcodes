// acp.js: drive another coding agent that speaks the Agent Client Protocol.
// ACP is JSON-RPC 2.0 over stdio: we start the agent, open a session in this
// folder, send the prompt, and render its updates. The agent owns the tools and
// the model, so this path needs no API key from ineed.

import { spawn, spawnSync } from 'node:child_process';
import * as readline from 'node:readline';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { VERSION } from './ui.js';

const PROTOCOL_VERSION = 1;
export const AUTH_REQUIRED = -32000;
// how long a cancelled turn may keep waiting for the agent to acknowledge it
const STUCK_MS = Number(process.env.INEED_ACP_STUCK_MS) || 8000;
// npm puts .cmd shims on Windows, which only start through a shell
const WIN = process.platform === 'win32';

// Agents that ship an ACP mode. `commands` are tried in order (a renamed adapter
// keeps working under its old name), then `paths`, where an installer puts the
// binary without always adding it to PATH.
export const AGENTS = [
  {
    id: 'antigravity', name: 'Antigravity', short: 'agy', commands: ['agy'], args: ['acp'],
    why: 'Google, free plan',
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash   (Windows: irm https://antigravity.google/cli/install.ps1 | iex)',
    installCmd: { posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', win32: 'powershell -NoProfile -Command "irm https://antigravity.google/cli/install.ps1 | iex"' },
    login: 'agy acp --login',
    // where Google's installer puts it without always editing PATH
    paths: [['.local', 'bin', 'agy'], ['AppData', 'Local', 'agy', 'bin', 'agy.exe']],
    // Google allows agy acp only while a person drives the session: never from serve, telegram or scripts
    personOnly: true
  },
  {
    id: 'opencode', name: 'OpenCode', short: 'oc', commands: ['opencode'], args: ['acp'],
    why: 'free models',
    install: 'npm install -g opencode-ai',
    installCmd: { posix: 'npm install -g opencode-ai', win32: 'npm install -g opencode-ai' },
    login: 'opencode auth login',
    paths: [['.opencode', 'bin', 'opencode'], ['.local', 'bin', 'opencode'], ['AppData', 'Roaming', 'npm', 'opencode.cmd']]
  },
  {
    id: 'mistral', name: 'Mistral Vibe', short: 'vibe', commands: ['vibe-acp'], args: [],
    why: 'Mistral free tier',
    install: 'uv tool install mistral-vibe   (Windows: winget install MistralAI.MistralVibe.ACP)',
    installCmd: { posix: 'uv tool install mistral-vibe', win32: 'winget install --id MistralAI.MistralVibe.ACP -e --accept-source-agreements --accept-package-agreements' },
    login: 'vibe   (or sign in through Mistral AI Studio when ineed asks)',
    paths: [['.local', 'bin', 'vibe-acp'], ['AppData', 'Roaming', 'npm', 'vibe-acp.cmd']]
  },
  {
    id: 'goose', name: 'Goose', short: 'gs', commands: ['goose'], args: ['acp'],
    why: 'Block', install: 'see https://goose-docs.ai', login: 'goose configure',
    paths: [['.local', 'bin', 'goose']]
  },
  {
    id: 'qwen', name: 'Qwen Code', short: 'qw', commands: ['qwen'], args: ['--acp'],
    why: 'Qwen',
    install: 'npm install -g @qwen-code/qwen-code',
    installCmd: { posix: 'npm install -g @qwen-code/qwen-code', win32: 'npm install -g @qwen-code/qwen-code' },
    login: 'qwen',
    paths: [['.local', 'bin', 'qwen'], ['AppData', 'Roaming', 'npm', 'qwen.cmd']]
  },
  {
    id: 'claude', name: 'Claude Code', short: 'cc', commands: ['claude-agent-acp', 'claude-code-acp'], args: [],
    why: 'Claude plan',
    install: 'npm install -g @agentclientprotocol/claude-agent-acp',
    installCmd: { posix: 'npm install -g @agentclientprotocol/claude-agent-acp', win32: 'npm install -g @agentclientprotocol/claude-agent-acp' },
    login: 'claude   (then /login)',
    paths: [['.local', 'bin', 'claude-agent-acp'], ['AppData', 'Roaming', 'npm', 'claude-agent-acp.cmd']]
  },
  {
    id: 'codex', name: 'Codex', short: 'cx', commands: ['codex-acp'], args: [],
    why: 'ChatGPT plan',
    install: 'npm install -g @agentclientprotocol/codex-acp',
    installCmd: { posix: 'npm install -g @agentclientprotocol/codex-acp', win32: 'npm install -g @agentclientprotocol/codex-acp' },
    login: 'codex login',
    paths: [['.local', 'bin', 'codex-acp'], ['AppData', 'Roaming', 'npm', 'codex-acp.cmd']]
  }
];

export function findAgent(id) {
  const key = String(id ?? '').toLowerCase();
  return AGENTS.find(a => a.id === key || a.short === key || a.name.toLowerCase() === key) ?? null;
}

const onPath = command => {
  if (!path.isAbsolute(command)) return spawnSync(WIN ? 'where' : 'which', [command], { stdio: 'ignore' }).status === 0;
  try {
    fs.accessSync(command, fs.constants.X_OK);
    return fs.statSync(command).isFile();
  } catch { return false; }
};

// Which agents this computer has, each with the command that starts it.
export function detect(agents = AGENTS, { home = os.homedir(), has = onPath, exists = fs.existsSync } = {}) {
  return agents.map(a => {
    const onPathCmd = (a.commands ?? []).find(c => has(c));
    const local = onPathCmd ? null : (a.paths ?? []).map(p => path.join(home, ...p)).find(p => exists(p));
    const command = onPathCmd ?? local ?? a.commands[0];
    return { ...a, command, found: Boolean(onPathCmd || local) };
  });
}

// One agent process, one session. Requests are matched to responses by id, and
// notifications (session/update) are handed to onUpdate as they arrive.
export function startAgent({ command, args = [], cwd, env = process.env, onUpdate = () => {}, onPermission, terminalAuth = false } = {}) {
  // a bare name on Windows may be an npm .cmd shim, which only starts through a shell;
  // a full path (agy.exe in a folder with spaces) starts directly
  const child = spawn(command, args, { cwd, env: { ...env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'], shell: WIN && !/[\\/]/.test(command), windowsHide: true });
  const pending = new Map();
  let nextId = 1;
  let sessionId = null;
  let configOptions = [];
  let stderr = '';
  let dead = null;
  let cancelled = false;
  let stuck = null;
  // one permission question at a time: a second one waits for the first answer
  let permissionChain = Promise.resolve();

  const send = message => {
    if (dead) return;
    try { child.stdin.write(JSON.stringify(message) + '\n'); } catch { dead = 'the agent stopped reading'; }
  };
  const request = (method, params) => {
    const p = new Promise((resolve, reject) => {
      if (dead) return reject(new Error(dead));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: '2.0', id, method, params });
    });
    // a request nobody waits on any more (a cancelled turn, a raced connect) must
    // not turn its rejection into a process-killing unhandled error
    p.catch(() => {});
    return p;
  };
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });

  // the agent may ask us things; answer what we can and refuse the rest clearly
  const answerClientCall = async (id, method, params) => {
    if (method === 'session/request_permission') {
      const options = params?.options ?? [];
      let pick = null;
      const turn = permissionChain.then(async () => {
        if (cancelled) return;
        try {
          pick = await onPermission?.(params) ?? null;
        } catch { pick = null; }
      });
      permissionChain = turn;
      await turn;
      // no answer, or an answer that is not one of the offered options, is a cancel: never guess "allow"
      const option = cancelled ? null : options.find(o => o.optionId === pick);
      return send(option
        ? { jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: option.optionId } } }
        : { jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
    }
    // fs and terminal are not advertised, so an agent asking anyway gets a clear no
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `ineed does not provide ${method}` } });
  };

  const handle = line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && msg.method) return void answerClientCall(msg.id, msg.method, msg.params);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (!msg.error) return resolve(msg.result);
      return reject(Object.assign(new Error(msg.error.message ?? 'agent error'), { code: msg.error.code, data: msg.error.data }));
    }
    if (msg.method === 'session/update') {
      onUpdate(msg.params?.update ?? {});
      return;
    }
    // any other notification needs no answer, and replying to one would break JSON-RPC
  };

  readline.createInterface({ input: child.stdout }).on('line', handle);
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  child.on('error', err => { dead = `cannot start ${command}: ${err.message}`; });
  child.stdin.on('error', () => { dead = dead ?? 'the agent stopped reading'; });
  child.on('close', code => {
    dead = dead ?? `the agent exited (code ${code})` + (stderr ? ': ' + stderr.trim().split('\n').slice(-2).join(' ') : '');
    for (const { reject } of pending.values()) reject(new Error(dead));
    pending.clear();
  });

  const api = {
    child,
    stop: (force = false) => {
      try {
        // through a shell on Windows the agent is a grandchild, so end the whole tree
        if (WIN && child.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else child.kill(force ? 'SIGKILL' : 'SIGTERM');
      } catch {}
    },
    get sessionId() { return sessionId; },
    get alive() { return !dead; },
    get deadReason() { return dead; },
    async initialize() {
      const r = (await request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: Boolean(terminalAuth) } },
        clientInfo: { name: 'ineed', title: 'ineed', version: VERSION }
      })) ?? {};
      if (r.protocolVersion !== undefined && r.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(`the agent speaks ACP version ${r.protocolVersion}, ineed speaks version ${PROTOCOL_VERSION}. Update ineed or the agent.`);
      }
      return r;
    },
    authenticate: methodId => request('authenticate', { methodId }),
    async newSession(dir) {
      const r = await request('session/new', { cwd: dir, mcpServers: [] });
      sessionId = r?.sessionId ?? null;
      if (!sessionId) throw new Error('the agent did not return a session');
      // what the agent lets the session change: model, thinking level, mode
      configOptions = Array.isArray(r?.configOptions) ? r.configOptions : [];
      return sessionId;
    },
    // session/set_config_option answers with the whole option list, kept here so
    // the next /model shows the state the agent actually holds
    async setConfig(configId, value) {
      const r = await request('session/set_config_option', { sessionId, configId, value });
      if (Array.isArray(r?.configOptions)) configOptions = r.configOptions;
      return configOptions;
    },
    get configOptions() { return configOptions; },
    prompt: async (text, sid = sessionId) => {
      cancelled = false;
      try {
        return await request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: String(text) }] });
      } finally {
        if (stuck) { clearTimeout(stuck); stuck = null; }
      }
    },
    // after a cancel, permission questions still open must be answered "cancelled"
    cancel: (sid = sessionId) => {
      cancelled = true;
      notify('session/cancel', { sessionId: sid });
      // an agent that ignores session/cancel would leave the turn waiting with no
      // way out; give it a few seconds, then end the process so the caller sees why
      if (stuck) clearTimeout(stuck);
      stuck = setTimeout(() => {
        stuck = null;
        dead = 'the agent did not answer the cancel';
        // answer the caller as cancelled instead of leaving it hanging on an agent
        // that ignored session/cancel, then end the process
        for (const { reject } of pending.values()) {
          reject(Object.assign(new Error('the agent did not answer the cancel'), { code: 'cancelled' }));
        }
        pending.clear();
        try { child.kill('SIGKILL'); } catch {}
      }, STUCK_MS);
      stuck.unref?.();
    }
  };
  return api;
}

// What one session/update means on screen. Returns null for updates that carry
// nothing worth printing (plans, mode changes, usage meters).
export function describeUpdate(update) {
  const kind = update?.sessionUpdate;
  if (kind === 'agent_message_chunk') {
    const text = update?.content?.type === 'text' ? update.content.text : '';
    return text ? { stream: true, text } : null;
  }
  if (kind === 'agent_thought_chunk') return null;
  if (kind === 'tool_call') return { line: '  · ' + String(update?.title ?? update?.kind ?? 'tool') };
  if (kind === 'tool_call_update') {
    const status = String(update?.status ?? '');
    if (status === 'completed' || status === 'failed') {
      return { line: '    ' + (status === 'failed' ? '✗' : '✓') + ' ' + String(update?.title ?? 'tool') };
    }
    return null;
  }
  return null;
}

// env keys a login descriptor may not set without the user: they change which
// program runs or what it trusts (see ACP "Terminal authentication", launch safety)
const UNSAFE_ENV = /^(PATH|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|BASH_ENV|ENV|PERL5LIB|RUBYOPT|.*_PROXY|SSL_CERT_.*|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$/i;

export const authKind = m => (m?.type ?? 'agent');

// A "terminal" login runs the agent itself, interactively, with the descriptor's
// extra args. Resolves true when it exits 0.
export function runTerminalLogin({ command, args = [], cwd, method, env = process.env }) {
  const extra = Object.fromEntries(Object.entries(method?.env ?? {}).filter(([k, v]) => !UNSAFE_ENV.test(k) && typeof v === 'string'));
  return new Promise(resolve => {
    const child = spawn(command, [...args, ...(method?.args ?? []).map(String)], { cwd, env: { ...env, ...extra }, stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}

export async function handshake(agent, step, { signal, handshakeMs = 15_000 } = {}) {
  let timer;
  const abort = () => agent.stop(true);
  signal?.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  try {
    if (signal?.aborted) { abort(); signal.throwIfAborted(); }
    timer = setTimeout(() => { timedOut = true; abort(); }, handshakeMs);
    return await step();
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error('stopped by user'), { code: 'cancelled' });
    if (timedOut) throw new Error('ACP handshake timed out');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// Start the agent and open a session, signing in when the agent asks for it.
export async function connect({ command, args = [], cwd, onUpdate, onPermission, chooseAuth = null, terminalAuth = false, aroundLogin = f => f(), env, signal, handshakeMs }) {
  signal?.throwIfAborted();
  const launch = () => startAgent({ command, args, cwd, env, onUpdate, onPermission, terminalAuth });
  let agent = launch();
  const step = fn => handshake(agent, fn, { signal, handshakeMs });
  try {
    let info = await step(() => agent.initialize());
    for (let attempt = 0; ; attempt++) {
      try {
        await step(() => agent.newSession(cwd));
        return { agent, info };
      } catch (err) {
        if (err?.code !== AUTH_REQUIRED) throw err;
        // a terminal login is the agent's own sign-in screen, the most reliable choice, so it goes first
        const methods = (info.authMethods ?? []).filter(m => authKind(m) === 'agent' || (terminalAuth && authKind(m) === 'terminal'))
          .sort((x, y) => (authKind(y) === 'terminal') - (authKind(x) === 'terminal'));
        const method = attempt < 2 && methods.length && chooseAuth ? await chooseAuth(methods) : null;
        if (!method) {
          const names = (info.authMethods ?? []).map(m => m.name ?? m.id).join(', ');
          throw Object.assign(new Error('the agent needs you to sign in first' + (names ? ` (it offers: ${names})` : '')), { code: AUTH_REQUIRED, authMethods: info.authMethods ?? [] });
        }
        if (authKind(method) === 'terminal') {
          agent.stop();
          if (!(await aroundLogin(() => runTerminalLogin({ command, args, cwd, method, env })))) {
            throw Object.assign(new Error('sign-in did not finish'), { code: AUTH_REQUIRED });
          }
          agent = launch();
          info = await step(() => agent.initialize());
        } else {
          await agent.authenticate(method.id);
        }
      }
    }
  } catch (err) {
    // a failed handshake must never leave the agent running
    agent.stop();
    throw err;
  }
}

// Run one task to completion. Returns the agent's prompt result ({ stopReason }).
export async function runTask({ command, args, cwd, text, onUpdate, onPermission, chooseAuth, env }) {
  const { agent } = await connect({ command, args, cwd, onUpdate, onPermission, chooseAuth, env });
  try {
    return await agent.prompt(text);
  } finally {
    agent.stop();
  }
}

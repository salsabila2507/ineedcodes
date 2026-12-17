// Each remote host runs its own serial queue in the folder it was started in.

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { runObjective } from './agent.js';
import { acpRoute } from './acpsession.js';

// Tasks run one at a time: two agents editing the same folder at once is how
// work gets lost. Everything queued keeps its place and reports when it is done.
export function createHost(cfg, { cwd, onEvent = () => {} } = {}) {
  const pending = new Map();
  let active = null;
  let current = null;
  let stopping = false;
  const listeners = new Set();
  const emit = event => {
    try { onEvent(event); } catch {}
    for (const l of listeners) { try { l(event); } catch {} }
  };
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };

  // A client learns a task's id from the 202 and only then opens its stream, and
  // a fast task can finish in between: the last events of recent tasks are kept
  // so a late watcher still sees how its task ended.
  const KEEP_TASKS = 32;
  const KEEP_BYTES = 256 * 1024;
  const finished = new Map();
  const send = (job, event) => {
    if (job.done) return;
    const tagged = { ...event, task: job.id };
    job.events.push(tagged);
    job.bytes += Buffer.byteLength(JSON.stringify(tagged));
    while (job.bytes > KEEP_BYTES && job.events.length > 1) job.bytes -= Buffer.byteLength(JSON.stringify(job.events.shift()));
    if (event.type === 'done' || event.type === 'error') {
      job.done = true;
      finished.set(job.id, { events: job.events, done: true });
      if (finished.size > KEEP_TASKS) finished.delete(finished.keys().next().value);
    }
    emit(tagged);
  };

  // Every task gets an id when it is queued, and every event it causes carries
  // it: a client watching one task can ignore another's notes without diffing
  // text, and a phone can ask about the task it sent.
  const run = async job => {
    const { id, task } = job;
    const emitTask = event => send(job, event);
    emitTask({ type: 'started', text: task });
    try {
      // an agent model runs in the agent's own hands, and the agent may only be
      // driven by a person: remote work always goes through ineed's own loop
      if (acpRoute(cfg?.model)) {
        throw new Error('The saved model belongs to an agent (' + cfg.model + '). ineed serve and ineed telegram run ineed\'s own loop, so pick a provider model for remote work: /model in a session.');
      }
      const r = await runObjective(cfg, task, cwd, [], {
        onApprove: () => false,
        onRunStart: c => { current = c; if (stopping) c.abort(); },
        onRunEnd: () => { current = null; },
        onNote: note => emitTask({ type: 'note', text: String(note) }),
        onTool: name => emitTask({ type: 'tool', name }),
        onText: t => emitTask({ type: 'text', text: String(t) }),
        drainSteer: () => []
      }, {});
      emitTask({ type: 'done', text: r.answer ?? '', changed: r.changed ?? [], aborted: Boolean(r.aborted) });
      return { ...r, id };
    } catch (err) {
      // a task can fail after it already wrote files or ran commands: say what
      // it managed to do, so a retry does not silently repeat that work
      const changed = err?.partial?.changed ?? [];
      emitTask({ type: 'error', text: String(err?.message ?? err), changed, partial: true });
      return { answer: 'Error: ' + String(err?.message ?? err), changed, partial: true, id };
    }
  };
  const pump = async () => {
    if (active || stopping) return;
    for (const [id, job] of pending) {
      pending.delete(id);
      active = job;
      const result = await run(job);
      active = current = null;
      job.resolve(result);
    }
  };
  const cancelled = () => ({ answer: 'Stopped before it started.', changed: [], aborted: true });
  const submit = text => {
    if (stopping) return Promise.resolve(cancelled());
    const task = String(text ?? '').trim();
    if (!task) return Promise.resolve({ answer: '', changed: [] });
    const id = randomUUID();
    let resolve;
    const result = new Promise(r => { resolve = r; });
    pending.set(id, { id, task, result, resolve, events: [], bytes: 0, done: false });
    queueMicrotask(pump);
    return Object.assign(result, { id });
  };

  // Ctrl+C during a remote task must stop the work, not just this process: a
  // shell command runs in its own process group and would keep going otherwise
  const stop = async (waitMs = 10_000) => {
    stopping = true;
    for (const [id, job] of pending) {
      pending.delete(id);
      const r = cancelled();
      send(job, { type: 'done', text: r.answer, changed: [], aborted: true });
      job.resolve({ ...r, id });
    }
    try { current?.abort?.(); } catch {}
    if (!active) return;
    const job = active;
    let timer;
    try {
      await Promise.race([job.result, new Promise(r => { timer = setTimeout(r, waitMs); })]);
      if (!job.done) {
        const text = 'Shutdown timed out; task outcome is unknown.';
        send(job, { type: 'error', text, changed: [], partial: true });
        job.resolve({ id: job.id, answer: text, changed: [], partial: true });
      }
    } finally { clearTimeout(timer); }
  };

  // what an /events client needs to catch up on a task that already moved on
  const replay = id => {
    const h = pending.get(id) ?? (active?.id === id ? active : finished.get(id));
    return h ? { events: h.events.slice(), done: h.done } : null;
  };
  return { submit, subscribe, replay, stop, status: () => ({ busy: Boolean(active), queued: pending.size, cwd, model: cfg?.model ?? '' }) };
}

// ── HTTP: how an app (a phone, a small web UI) talks to a running ineed ──

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

export function startHttp(host, { port = 7777, token = '', hostname = '127.0.0.1' } = {}) {
  const streams = new Set();     // how to end the event streams that are open now

  // A tokenless server still must not take work from a web page someone has
  // open: a browser sends Origin (and a non-JSON content type sails through a
  // CORS preflight), so both are refused. curl, apps and scripts send neither.
  const hasBody = req => req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
  const fromBrowser = req => Boolean(req.headers.origin)
    || (hasBody(req) && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? '')));

  const allowed = req => {
    if (!token) return !fromBrowser(req);
    const auth = String(req.headers.authorization ?? '');
    return auth === 'Bearer ' + token;
  };

  const hostAllowed = req => {
    const name = String(req.headers.host ?? '').replace(/:\d+$/, '');
    return !name || ['127.0.0.1', 'localhost', '[::1]'].includes(name);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!hostAllowed(req)) return json(res, 421, { ok: false, error: 'wrong host' });
    if (!allowed(req)) return json(res, 401, { ok: false, error: token ? 'missing or wrong token' : 'this call did not come from a local app: send JSON without a browser Origin, or start the server with --token' });
    if (req.method === 'GET' && url.pathname === '/health') {
      // an unauthenticated health check used to leak the working folder and model
      const st = host.status();
      return json(res, 200, { ok: true, version: 1, busy: Boolean(st.busy), queued: st.queued ?? 0 });
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      const want = url.searchParams.get('task');
      const past = want === null ? null : host.replay(want);
      if (want !== null && !past) return json(res, 404, { ok: false, error: 'unknown or expired task' });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('event: ready\ndata: ' + JSON.stringify({ ...host.status(), task: want || null }) + '\n\n');
      const cleanup = () => { off(); clearInterval(beat); streams.delete(end); };
      const end = () => { cleanup(); res.end(); };
      const push = event => {
        if (want && event.task !== want) return;
        res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
        if (want && (event.type === 'done' || event.type === 'error')) end();
      };
      const off = host.subscribe(push);
      streams.add(end);
      const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
      // the response closing is what means the app went away; req 'close' fires
      // as soon as the request body ends, which would drop the stream at once
      res.once('close', cleanup);
      // a watcher that asked for a task which already finished gets its events
      // replayed and then the stream ends, instead of a ping every 15 seconds
      for (const event of past?.events ?? []) push(event);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/task') {
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on('data', chunk => {
        if (tooBig) return;
        size += chunk.length;   // bytes, not UTF-16 units
        if (size > 100_000) {
          tooBig = true;
          // answer instead of destroying the socket: a destroyed request shows up
          // in the client as a network error, not as "your body is too large"
          chunks.length = 0;
          json(res, 413, { ok: false, error: 'JSON body exceeds 100000 bytes' });
          req.resume();   // drain, so the response is delivered
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooBig) return;
        let text;
        try { text = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))?.text; } catch { return json(res, 400, { ok: false, error: 'body must be JSON: {"text": "..."}' }); }
        if (typeof text !== 'string' || !text.trim()) return json(res, 400, { ok: false, error: 'text must be a nonblank string' });
        const run = host.submit(text);
        if (!run.id) return json(res, 503, { ok: false, error: 'host is stopping' });
        json(res, 202, { ok: true, id: run.id, accepted: [...text.trim()].slice(0, 120).join('') });
      });
      return;
    }
    json(res, 404, { ok: false, error: 'try POST /task, GET /events or GET /health' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => {
      const actual = server.address();
      resolve({
        port: typeof actual === 'object' && actual ? actual.port : port,
        close: () => new Promise(done => {
          const timer = setTimeout(() => server.closeAllConnections(), 1000);
          server.close(() => { clearTimeout(timer); done(); });
          for (const end of streams) end();
          server.closeIdleConnections?.();
        })
      });
    });
  });
}

// ── Telegram: the same queue, reachable from a phone chat ──

export const TELEGRAM_TEXT = [
  'ineed is connected to this chat.',
  '',
  'Send a task as a normal message and it runs in the folder this bot was started in.',
  '  /status  what it is doing right now',
  '  /help    this message'
].join('\n');

const chunk = (text, size = 3800) => {
  const out = [];
  let rest = String(text ?? '');
  while (rest.length > size) {
    const cut = rest.lastIndexOf('\n', size);
    const at = cut > size / 2 ? cut : size;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
};

export async function startTelegram(host, { token, chats = [], apiBase = process.env.INEED_TELEGRAM_API || 'https://api.telegram.org', signal: parentSignal } = {}) {
  if (!token) throw new Error('no Telegram bot token. Set it with: ineed telegram --token <token> (or telegramToken in config)');
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  if (parentSignal?.aborted) stop();
  else parentSignal?.addEventListener('abort', stop, { once: true });
  const cleanup = () => parentSignal?.removeEventListener('abort', stop);
  const allow = chats.map(String).filter(Boolean);
  const call = async (method, params) => {
    const res = await fetch(`${apiBase}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params ?? {}),
      signal
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`telegram ${method} failed: ${data.description ?? res.status}`);
    return data.result;
  };
  const reply = async (chatId, text) => {
    for (const part of chunk(text)) await call('sendMessage', { chat_id: chatId, text: part, disable_web_page_preview: true });
  };

  let offset = 0;

  const handle = async update => {
    const msg = update.message ?? update.edited_message;
    const text = String(msg?.text ?? '').trim();
    const chatId = String(msg?.chat?.id ?? '');
    if (!text || !chatId) return;
    // an empty allowlist allows nobody: a bot that answers every stranger runs
    // shell commands for them
    if (!allow.includes(chatId)) {
      return reply(chatId, `This chat (id ${chatId}) is not allowed yet. Add it to telegramChats to use ineed here.`);
    }
    if (/^\/(start|help)\b/.test(text)) return reply(chatId, TELEGRAM_TEXT);
    if (/^\/status\b/.test(text)) {
      const s = host.status();
      return reply(chatId, [s.busy ? 'Working now.' : 'Ready.', `folder: ${s.cwd}`, `model: ${s.model || '(not set)'}`, s.queued ? `queued: ${s.queued}` : ''].filter(Boolean).join('\n'));
    }
    if (/^\/stop\b/.test(text)) return reply(chatId, 'Use the terminal to stop a running task; this chat cannot interrupt it.');
    // the acknowledgement is a courtesy: a 429 or a network blip must not lose the
    // task, so the submit happens whatever the send does
    await reply(chatId, 'Working on it: ' + text.slice(0, 200))
      .catch(err => console.error('ineed: could not acknowledge the telegram message: ' + String(err?.message ?? err)));
    if (signal.aborted) return;
    // the queue serializes the work; this loop must keep reading updates while
    // it runs, or /status and other chats would wait for the task to finish
    host.submit(text).then(async r => {
      const body = String(r.answer ?? '').trim() || (r.aborted ? 'Stopped.' : 'Done.');
      const changed = Array.isArray(r.changed) && r.changed.length ? '\n\n' + (r.partial ? 'changed before the error: ' : 'changed: ') + r.changed.slice(0, 12).join(', ') : '';
      // plain text only: model output can contain anything, and markdown or HTML
      // parsing would turn that into a broken or spoofed message
      await reply(chatId, `> ${text.slice(0, 200)}\n\n${body}${changed}`)
        .catch(err => console.error('ineed: could not send the telegram answer: ' + String(err?.message ?? err)));
    }).catch(() => {});
  };

  // one call before anything is announced: a wrong token answers 401 here, where
  // the caller can still say so, instead of a poll loop that retries in silence
  try { await call('getMe', {}); } catch (err) { cleanup(); throw err; }

  (async () => {
    let failures = 0;
    while (!signal.aborted) {
      let updates = [];
      try {
        updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
        failures = 0;
      } catch (err) {
        if (signal.aborted) return;
        // a flaky network or a revoked token: say so once, then keep trying quietly
        failures += 1;
        if (failures === 1 || failures % 20 === 0) {
          console.error('ineed: telegram ' + (String(err?.message ?? err).slice(0, 160)) + ' (retrying)');
        }
        await sleep(3000, null, { signal }).catch(() => {});
        continue;
      }
      if (!Array.isArray(updates)) { await sleep(1000, null, { signal }).catch(() => {}); continue; }
      for (const u of updates) {
        if (signal.aborted) return;
        offset = Math.max(offset, Number(u.update_id) + 1);
        await handle(u).catch(() => {});
      }
    }
  })().finally(cleanup);

  return { stop, allowedChats: allow };
}

// serve.js: run ineed away from the terminal. One serial task queue feeds two
// doors: a local HTTP API an app can talk to, and a Telegram bot. Both use the
// saved config, the same folder, and the same model as the session.

import http from 'node:http';
import { runObjective } from './agent.js';
import { acpRoute } from './acpsession.js';

// Tasks run one at a time: two agents editing the same folder at once is how
// work gets lost. Everything queued keeps its place and reports when it is done.
export function createHost(cfg, { cwd, onEvent = () => {} } = {}) {
  let busy = false;
  let queued = 0;
  let tail = Promise.resolve();
  let current = null;
  let stopping = false;
  let nextId = 1;
  const listeners = new Set();
  const emit = event => {
    onEvent(event);
    for (const l of listeners) { try { l(event); } catch {} }
  };
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };

  // A client learns a task's id from the 202 and only then opens its stream, and
  // a fast task can finish in between: the last events of recent tasks are kept
  // so a late watcher still sees how its task ended.
  const KEEP_TASKS = 32;
  const KEEP_BYTES = 256 * 1024;
  const history = new Map();
  const remember = (id, event) => {
    let h = history.get(id);
    if (!h) {
      h = { events: [], bytes: 0, done: false };
      history.set(id, h);
      while (history.size > KEEP_TASKS) history.delete(history.keys().next().value);
    }
    h.events.push(event);
    h.bytes += JSON.stringify(event).length;
    if (event.type === 'done' || event.type === 'error') h.done = true;
    while (h.bytes > KEEP_BYTES && h.events.length > 1) h.bytes -= JSON.stringify(h.events.shift()).length;
  };

  // Every task gets an id when it is queued, and every event it causes carries
  // it: a client watching one task can ignore another's notes without diffing
  // text, and a phone can ask about the task it sent.
  const submit = text => {
    const task = String(text ?? '').trim();
    const id = 't' + nextId++;
    const emitTask = event => {
      const tagged = { ...event, task: id };
      remember(id, tagged);
      emit(tagged);
    };
    if (stopping) return Object.assign(Promise.resolve({ answer: 'Stopped before it started.', changed: [], id }), { id });
    const run = tail.then(async () => {
      queued--;
      if (!task) return { answer: '', id };
      // a shutdown drops whatever was queued: starting it would be half a task
      if (stopping) return { answer: 'Stopped before it started.', changed: [], id };
      busy = true;
      emitTask({ type: 'started', text: task });
      try {
        // an agent model runs in the agent's own hands, and the agent may only be
        // driven by a person: remote work always goes through ineed's own loop
        if (acpRoute(cfg?.model)) {
          throw new Error('The saved model belongs to an agent (' + cfg.model + '). ineed serve and ineed telegram run ineed\'s own loop, so pick a provider model for remote work: /model in a session.');
        }
        const r = await runObjective(cfg, task, cwd, [], {
          onRunStart: c => { current = c; },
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
      } finally {
        busy = false;
      }
    });
    queued++;
    tail = run.catch(() => {});
    // callers await the run; the id rides along so a caller that answers a
    // request can name the task it just queued
    return Object.assign(run, { id });
  };

  // Ctrl+C during a remote task must stop the work, not just this process: a
  // shell command runs in its own process group and would keep going otherwise
  const stop = async (waitMs = 10_000) => {
    stopping = true;
    try { current?.abort?.(); } catch {}
    await Promise.race([tail.catch(() => {}), new Promise(r => setTimeout(r, waitMs))]);
  };

  // what an /events client needs to catch up on a task that already moved on
  const replay = id => history.get(String(id ?? '')) ?? null;
  return { submit, subscribe, replay, stop, status: () => ({ busy, queued, cwd, model: cfg?.model ?? '' }) };
}

// ── HTTP: how an app (a phone, a small web UI) talks to a running ineed ──

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

export function startHttp(host, { port = 7777, token = '', hostname = '127.0.0.1' } = {}) {
  const listeners = new Set();   // one unsubscribe per open event stream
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
      // ?task=t3 narrows the stream to one task: a phone that sent task t3 does
      // not want another client's notes, and a plain /events still gets them all
      const want = String(url.searchParams.get('task') ?? '').trim();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('event: ready\ndata: ' + JSON.stringify({ ...host.status(), task: want || null }) + '\n\n');
      const push = event => {
        if (want && event.task !== want) return;
        res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      };
      const off = host.subscribe(push);
      listeners.add(off);
      const end = () => { try { res.end(); res.socket?.end(); } catch {} };
      streams.add(end);
      const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
      // the response closing is what means the app went away; req 'close' fires
      // as soon as the request body ends, which would drop the stream at once
      res.on('close', () => { listeners.delete(off); off(); clearInterval(beat); streams.delete(end); });
      // a watcher that asked for a task which already finished gets its events
      // replayed and then the stream ends, instead of a ping every 15 seconds
      if (want) {
        const past = host.replay?.(want);
        for (const event of past?.events ?? []) push(event);
        if (past?.done) {
          listeners.delete(off);
          off();
          clearInterval(beat);
          streams.delete(end);
          return end();
        }
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/task') {
      let body = '';
      let size = 0;
      let tooBig = false;
      req.on('data', chunk => {
        if (tooBig) return;
        size += chunk.length;   // bytes, not UTF-16 units
        if (size > 100_000) {
          tooBig = true;
          // answer instead of destroying the socket: a destroyed request shows up
          // in the client as a network error, not as "your body is too large"
          json(res, 413, { ok: false, error: 'body too large: send less than 100 KB of text' });
          req.resume();   // drain, so the response is delivered
          return;
        }
        body += chunk;
      });
      req.on('end', () => {
        if (tooBig) return;
        let text = '';
        try { text = String(JSON.parse(body || '{}').text ?? ''); } catch { return json(res, 400, { ok: false, error: 'body must be JSON: {"text": "..."}' }); }
        if (!text.trim()) return json(res, 400, { ok: false, error: 'text is required' });
        const run = host.submit(text);
        json(res, 202, { ok: true, id: run.id, accepted: text.trim().slice(0, 120) });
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
          for (const off of listeners) off();
          listeners.clear();
          // an /events response stays open until it is ended, and server.close()
          // waits on its connections: without this, close() never resolves
          for (const end of streams) { try { end(); } catch {} }
          streams.clear();
          server.close(() => done());
          // a fetch client holds a finished connection open for its keep-alive
          // timeout, and a half-closed stream socket does the same: shutdown must
          // not wait for either, since every response above is already complete
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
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

export async function startTelegram(host, { token, chats = [], apiBase = process.env.INEED_TELEGRAM_API || 'https://api.telegram.org', signal } = {}) {
  if (!token) throw new Error('no Telegram bot token. Set it with: ineed telegram --token <token> (or telegramToken in config)');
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
  let running = true;
  const stop = () => { running = false; };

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
  await call('getMe', {});

  (async () => {
    let failures = 0;
    while (running) {
      let updates = [];
      try {
        updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
        failures = 0;
      } catch (err) {
        if (signal?.aborted) return;
        // a flaky network or a revoked token: say so once, then keep trying quietly
        failures += 1;
        if (failures === 1 || failures % 20 === 0) {
          console.error('ineed: telegram ' + (String(err?.message ?? err).slice(0, 160)) + ' (retrying)');
        }
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      if (!Array.isArray(updates)) { await new Promise(r => setTimeout(r, 1000)); continue; }
      for (const u of updates) {
        offset = Math.max(offset, Number(u.update_id) + 1);
        await handle(u).catch(() => {});
      }
    }
  })();

  return { stop, allowedChats: allow };
}

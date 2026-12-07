// provider.js: OpenAI-compatible chat + model listing. Timeout and cancellation built in.

const HTTP_TIMEOUT = 120_000;
const BODY_TIMEOUT = 120_000;   // headers can arrive fast while the body stalls

// interruptible sleep, optionally telling the user why it is waiting
function sleep(ms, signal, onNote) {
  onNote?.();
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => done();
    const timer = setTimeout(done, ms);
    if (signal?.aborted) return done();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// read a body with a deadline: a connection that stops mid-body must not hang
async function readBody(res, signal) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  let timedOut = false;
  const relay = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', relay, { once: true });
  if (signal?.aborted) relay();
  const timer = setTimeout(() => { timedOut = true; relay(); }, BODY_TIMEOUT);
  try {
    const dec = new TextDecoder();
    let raw = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw Object.assign(new Error('stopped by user'), { stopped: true, reason: signal.reason });
      if (timedOut) throw new Error('response body timed out after 120s');
      if (done) break;
      raw += dec.decode(value, { stream: true });
      if (raw.length > 8_000_000) { try { await reader.cancel(); } catch {} break; }
    }
    raw += dec.decode();
    return raw;
  } finally {
    reader.releaseLock();
    clearTimeout(timer);
    signal?.removeEventListener('abort', relay);
  }
}

async function request(url, opts, signal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, HTTP_TIMEOUT);
  const relay = () => ctrl.abort();
  signal?.addEventListener('abort', relay, { once: true });
  if (signal?.aborted) relay();
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (err) {
    if (signal?.aborted) {
      // signal.reason can be a string (abort('steer')) that undici rethrows as-is
      const e = new Error('stopped by user');
      e.stopped = true;
      e.reason = signal.reason;
      throw e;
    }
    if (timedOut) throw new Error('request timed out after 120s');
    throw new Error(`cannot reach ${url}: ${err.message}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', relay);
  }
}

// A gateway can sit in front of several upstream providers and list them as
// "provider/model". With modelAlias set, the user sees one namespace instead
// ("ineed/model"), and the real id goes back on the wire when the request is
// sent. Providers without modelAlias are listed exactly as they send themselves.
const aliasCache = new Map();

export function buildModelAlias(ids, alias) {
  const map = new Map();
  const list = [];
  for (const id of ids) {
    const slash = id.indexOf('/');
    const prefix = slash > 0 ? id.slice(0, slash) : '';
    const name = slash > 0 ? id.slice(slash + 1) : id;
    const shown = prefix && alias ? `${alias}/${name}` : id;
    const kept = map.get(shown);
    if (kept !== undefined) {
      // two upstreams share this name: the gateway's own namespace wins
      if (prefix !== alias && kept.startsWith(`${alias}/`)) continue;
      map.set(shown, id);
      continue;
    }
    map.set(shown, id);
    list.push(shown);
  }
  return { list, map };
}

function realModelId(cfg) {
  const want = String(cfg.model ?? '');
  return aliasCache.get(cfg.baseUrl)?.get(want) ?? want;
}

// A one-shot run never lists models, so the map would be empty and the shown
// name would go out as-is. Fetch the list once, lazily, when the configured
// model looks like an alias. A failure here just sends the name unchanged.
const aliasWarm = new Map();
async function warmAlias(cfg, signal) {
  const alias = String(cfg.modelAlias ?? '').trim();
  if (!alias) return;
  if (aliasCache.has(cfg.baseUrl)) return;
  if (!String(cfg.model ?? '').startsWith(`${alias}/`)) return;
  if (!aliasWarm.has(cfg.baseUrl)) {
    aliasWarm.set(cfg.baseUrl, (async () => {
      try { await fetchModels({ ...cfg, model: '' }, signal); } catch {}
    })().finally(() => aliasWarm.delete(cfg.baseUrl)));
  }
  await aliasWarm.get(cfg.baseUrl);
}

export async function fetchModels(cfg, signal) {
  const headers = { accept: 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const res = await request(`${cfg.baseUrl}/models`, { headers }, signal);
  if (!res.ok) throw new Error(`HTTP ${res.status} on GET /models${httpHint(res.status)}`);
  const body = await readBody(res, signal);
  let data;
  try { data = JSON.parse(body); } catch {
    // a proxy, a captive portal or a wrong baseUrl answers 200 with a web page
    throw new Error('GET /models did not answer JSON. Check the base URL: ' + String(body).trim().slice(0, 80));
  }
  const ids = [...new Set((data.data ?? []).map(m => m.id).filter(Boolean))];
  const alias = String(cfg.modelAlias ?? '').trim();
  if (!alias) {
    aliasCache.delete(cfg.baseUrl);
    return ids;
  }
  const { list, map } = buildModelAlias(ids, alias);
  aliasCache.set(cfg.baseUrl, map);
  return list;
}

// "modelSuffix": show only models whose id ends with one of these
// comma-separated endings, so a gateway with hundreds of models stays short
export function modelSuffixes(value) {
  return String(value ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

export function filterModels(ids, suffix) {
  const endings = modelSuffixes(suffix);
  if (!endings.length) return ids;
  return ids.filter(id => endings.some(e => String(id).toLowerCase().endsWith(e)));
}

// human guidance for the status codes a hosted gateway actually returns
function httpHint(status, text = '') {
  const s = String(text).toLowerCase();
  if (status === 401 || status === 403 || s.includes('plan_expired') || s.includes('invalid_api_key')) {
    return ' - API key rejected or not allowed here. Run: ineed provider (or /provider in-session), or check your key.';
  }
  if (status === 402 || s.includes('insufficient') || s.includes('quota') || s.includes('balance') || s.includes('out of credit')) {
    return ' - this key is out of credit. Top up in the provider dashboard, or switch: ineed provider (or /provider in-session)';
  }
  if (status === 404) return ' - API address not found. Check the base URL, it usually ends with /v1. See: ineed provider (or /config in-session)';
  if (status === 429) return ' - too many requests. Wait a moment and try again.';
  if (status >= 500) return ' - the provider is having trouble. Try again in a little while.';
  return '';
}

// the server may tell us exactly when to come back (Retry-After: seconds or
// HTTP-date). Honoring it beats guessing a backoff; capped so a bad header
// can never hang a task for minutes.
const MAX_RETRY_DELAY = 60_000;

function retryAfterMs(res) {
  const h = res?.headers?.get?.('retry-after');
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(MAX_RETRY_DELAY, secs * 1000);
  const date = Date.parse(h);
  if (!Number.isNaN(date)) return Math.max(0, Math.min(MAX_RETRY_DELAY, date - Date.now()));
  return null;
}

// a 400 that names the model is almost always a stale model id after a provider
// switch, so say the one action that fixes it
function modelHint(status, text) {
  if (!/model/i.test(String(text))) return '';
  if (status === 404 || status === 400 || status === 422) {
    return ' - this model does not exist at that provider. Switch: ineed provider (or /provider in-session), or /model';
  }
  return '';
}

export function sanitizeMessages(messages) {
  return messages.map(m => {
    const clean = { role: m.role, content: normalizeContent(m.content) };
    if (m.tool_calls) clean.tool_calls = m.tool_calls;
    if (m.tool_call_id) clean.tool_call_id = m.tool_call_id;
    if (m.name) clean.name = m.name;
    return clean;
  });
}

// opts.maxTokens caps the reply (the setup test only needs a word or two);
// opts.attempts lowers the transient-retry count (the setup test fails fast
// instead of backing off for ~20s on a dead address)
// errors a retry cannot fix: the configuration has to change first
export class ConfigError extends Error {
  constructor(message) { super(message); this.name = 'ConfigError'; this.noRetry = true; }
}

export async function chat(cfg, messages, tools, signal, onDelta, onNote, opts = {}) {
  // removing the last provider left baseUrl empty, and the request then retried a
  // URL built from nothing for twenty seconds instead of saying what was wrong
  if (!cfg?.baseUrl) throw new ConfigError('No provider is configured. Add one with /provider add.');
  if (!cfg?.model) throw new ConfigError('No model is set. Pick one with /model.');
  await warmAlias(cfg, signal);
  const body = { model: realModelId(cfg), messages: sanitizeMessages(messages), temperature: 0.2 };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (cfg.reasoning === 'high') body.reasoning_effort = 'high';
  if (cfg.stream === true) body.stream = true;
  if (tools?.length) body.tools = tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters }
  }));
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  // transient failures (network errors, 429, 5xx) get retries with backoff; other HTTP answers do not
  const ATTEMPTS = Math.max(1, Math.min(4, Number(opts.attempts) || 4));
  let res;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    let threw = null;
    try {
      res = await request(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) }, signal);
    } catch (err) {
      threw = err;
    }
    const retryable = threw || [429, 500, 502, 503, 504].includes(res?.status);
    if (!retryable || attempt === ATTEMPTS || signal?.aborted) {
      if (threw) throw threw;
      break;
    }
    if (threw || res) {
      // honor Retry-After when the gateway sends it, back off otherwise
      const delay = (!threw && res?.status === 429 ? retryAfterMs(res) : null)
        ?? Math.min(15_000, 1500 * attempt * attempt);
      // the wait must be interruptible: Ctrl+C during a 15s sleep used to hang
      await sleep(delay, signal, () => {
        const why = threw ? threw.message : 'HTTP ' + res.status;
        onNote?.(`retry ${attempt + 1}/${ATTEMPTS} in ${Math.round(delay / 1000)}s (${String(why).slice(0, 80)})`);
      });
      if (signal?.aborted) throw Object.assign(new Error('stopped by user'), { stopped: true, reason: signal.reason });
    }
  }
  if (!res.ok) {
    const text = (await readBody(res, signal)).slice(0, 4000);
    // some models refuse max_tokens (they want max_completion_tokens): the cap
    // is only a nicety, so ask once more without it
    if (body.max_tokens && (res.status === 400 || res.status === 422) && /max_tokens/i.test(text)) {
      delete body.max_tokens;
      const retry = await request(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) }, signal);
      if (!retry.ok) {
        const t = (await readBody(retry, signal)).slice(0, 200);
        throw new Error(`HTTP ${retry.status}: ${t}${httpHint(retry.status, t)}${modelHint(retry.status, t)}`);
      }
      return parseMessage(await readCompletion(retry, signal));
    }
    // some models (o-series, gpt-5 style) refuse temperature: it is only a nicety
    if (body.temperature !== undefined && (res.status === 400 || res.status === 422)
      && /temperature|unsupported parameter|unknown parameter|not supported/i.test(text)) {
      delete body.temperature;
      const retry = await request(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) }, signal);
      if (!retry.ok) {
        const t = (await readBody(retry, signal)).slice(0, 200);
        throw new Error(`HTTP ${retry.status}: ${t}${httpHint(retry.status, t)}${modelHint(retry.status, t)}`);
      }
      if (body.stream) return readStream(retry, onDelta, signal);
      return parseMessage(await readCompletion(retry, signal));
    }
    // provider does not know reasoning_effort: retry once without it
    if (body.reasoning_effort && (res.status === 400 || res.status === 422)) {
      delete body.reasoning_effort;
      delete body.stream;
      const retry = await request(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) }, signal);
      if (!retry.ok) {
        const t = (await readBody(retry, signal)).slice(0, 200);
        throw new Error(`HTTP ${retry.status}: ${t}${httpHint(retry.status, t)}${modelHint(retry.status, t)}`);
      }
      return parseMessage(await readCompletion(retry, signal));
    }
    // provider does not stream: fall back to a plain call instead of failing
    if (body.stream && (res.status === 400 || res.status === 404 || res.status === 422)) {
      delete body.stream;
      res = await request(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) }, signal);
      if (!res.ok) {
        const t = (await readBody(res, signal)).slice(0, 200);
        throw new Error(`HTTP ${res.status}: ${t}${httpHint(res.status, t)}${modelHint(res.status, t)}`);
      }
      return parseMessage(await readCompletion(res, signal));
    }
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}${httpHint(res.status, text)}${modelHint(res.status, text)}`);
  }
  if (body.stream) return readStream(res, onDelta, signal);
  return parseMessage(await readCompletion(res, signal));
}

// SSE stream: accumulate content and tool_calls, emit text deltas as they arrive.
// The HTTP timeout only guards until the headers; a hung connection mid-stream
// would otherwise wait forever, so a stall deadline cancels the reader instead.
const STREAM_STALL_MS = 90_000;

function mergeToolDeltas(calls, deltas = []) {
  for (const [pos, delta] of (deltas ?? []).entries()) {
    // a fragment with no index continues the call that is already open: the
    // position inside this chunk says nothing about which call it belongs to
    const index = Number.isSafeInteger(delta.index) ? delta.index
      : (!delta.id && !delta.function?.name && calls.size ? [...calls.keys()].pop() : pos);
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid tool call index');
    const call = calls.get(index) ?? { id: 'call_' + index, type: 'function', function: { name: '', arguments: '' } };
    if (delta.id) call.id = delta.id;
    call.function.name += delta.function?.name ?? '';
    call.function.arguments += delta.function?.arguments ?? '';
    calls.set(index, call);
  }
}

const orderedCalls = calls => [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);

async function readStream(res, onDelta, signal) {
  const reader = res.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const decoder = new TextDecoder();
  let buffer = '';
  let raw = '';   // everything the body carried, for the "ignored stream:true" fallback
  let content = '';
  const toolCalls = new Map();
  let usage = null;
  let role = 'assistant';
  let streamError = null;
  let truncated = false;
  let sawFinish = false;   // did the agent say why it stopped?
  let sawDone = false;
  let stalled = false;
  let stall = null;
  // a gateway that sends keepalive deltas forever would never hit the stall timer,
  // so the whole stream gets a ceiling too
  const deadline = Date.now() + (Number(process.env.INEED_STREAM_DEADLINE_MS) || 10 * 60_000);
  const armStall = () => {
    clearTimeout(stall);
    const left = deadline - Date.now();
    if (left <= 0) { stalled = true; cancel(); return; }
    stall = setTimeout(() => {
      stalled = true;
      cancel();   // pending read() resolves done
    }, Math.min(STREAM_STALL_MS, left));
  };
  armStall();
  try {
    // one place reads a line, so the last partial line is handled the same way as
    // the others: a stream that ends without a newline must not lose its tail
    const takeLine = line => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') { sawDone = true; return; }
      let ev;
      try { ev = JSON.parse(payload); } catch { return; }
      // providers report mid-generation failures inside the stream: reading that
      // as "the stream ended" returned a half answer as if it were complete
      if (ev?.error) {
        const why = typeof ev.error === 'string' ? ev.error : (ev.error.message ?? JSON.stringify(ev.error));
        streamError = new Error('the provider stopped mid-answer: ' + String(why).slice(0, 200));
        cancel();
        return;
      }
      if (ev.usage) usage = ev.usage;
      const finished = ev.choices?.[0]?.finish_reason;
      if (finished) sawFinish = true;
      if (finished === 'length' || finished === 'max_tokens') truncated = true;
      const d = ev.choices?.[0]?.delta;
      if (!d) return;
      if (d.role) role = d.role;
      if (d.content) {
        const chunkText = normalizeContent(d.content);
        if (chunkText) {
          content += chunkText;
          onDelta?.(chunkText);
        }
      }
      mergeToolDeltas(toolCalls, d.tool_calls);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armStall();
      const text = decoder.decode(value, { stream: true });
      // the fallback below parses the whole body as one JSON value, so the cap has
      // to be far above any realistic reply (a big write_file call included)
      raw = (raw + text).slice(0, 8_000_000);
      buffer += text;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        takeLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) takeLine(buffer);
    buffer = raw;
  } finally {
    clearTimeout(stall);
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  if (signal?.aborted) throw Object.assign(new Error('stopped by user'), { stopped: true, reason: signal.reason });
  // a stalled stream can end mid tool-call: the partial JSON must never be
  // returned as if it were a complete message. "(timed out)" puts it in the
  // retryable class the session's recovery prompt already understands
  if (streamError) throw streamError;
  if (stalled) throw new Error('stream stalled: no data for 90s (timed out)');
  // Some providers ignore stream:true and answer with one plain JSON body. The
  // stream reader then sees no data: lines and would report an empty answer,
  // which used to look like a finished task with no output. Parse it instead.
  if (!content && !toolCalls.size && !usage && buffer.trim().startsWith('{')) {
    try {
      return parseMessage(JSON.parse(buffer));
    } catch (err) {
      if (err && /unusable reply/.test(String(err.message))) throw err;
    }
  }
  const msg = { role, content, ...(toolCalls.size ? { tool_calls: orderedCalls(toolCalls) } : {}) };
  // the answer is real but cut off by the output limit: the loop must not treat
  // a truncated sentence as the finished work
  if (truncated) msg._truncated = true;
  // a stream that ends without finish_reason and without [DONE] was cut off by the
  // connection, not finished by the model: say so rather than accept half a reply
  if (!sawFinish && !sawDone && content) msg._truncated = true;
  if (usage) msg._usage = { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 };
  // a stream that produced neither text nor a tool call is not a usable answer
  if (!content && !toolCalls.size) {
    throw new Error('Provider sent an unusable reply (the stream carried no message). Try /model, or turn streaming off with "stream": false in the config.');
  }
  return msg;
}

// Several OpenAI-compatible routers (local proxies, gateways) answer with an SSE
// body even when stream was not requested. JSON.parse then dies with
// "Unexpected non-whitespace character after JSON", which looks like a broken
// key. Read the body as text and rebuild the message from the chunks instead.
// first complete JSON value in the text, respecting strings and escapes
function firstJsonObject(text) {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

async function readCompletion(res, signal) {
  const raw = await readBody(res, signal);
  // Some routers append stream leftovers to a normal JSON body, with or without
  // a newline ("...}{\n\ndata: [DONE]" or "...}data: [DONE]"), and others stream
  // the whole reply even when stream was not requested. Take the first complete
  // JSON value; if there is none, assemble the answer from the SSE chunks.
  try { return JSON.parse(raw); } catch (err) {
    if (/^\s*[{\[]/.test(raw)) {
      const obj = firstJsonObject(raw);
      if (obj && /^\s*(?:data|event):/.test(raw.trimStart().slice(obj.length))) return JSON.parse(obj);
      throw err;
    }
    if (!/^\s*(?:data|event):/m.test(raw)) throw err;
  }
  let content = '';
  let role = 'assistant';
  const toolCalls = new Map();
  let usage = null;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    const at = t.indexOf('data:');
    if (at < 0) continue;
    const payload = t.slice(at + 5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j;
    try { j = JSON.parse(payload); } catch { continue; }
    if (j.usage) usage = j.usage;
    const d = j.choices?.[0]?.delta ?? {};
    if (d.role) role = d.role;
    if (d.content) {
      const chunkText = normalizeContent(d.content);
      if (chunkText) content += chunkText;
    }
    mergeToolDeltas(toolCalls, d.tool_calls);
  }
  const message = { role, content: normalizeContent(content) };
  if (toolCalls.size) message.tool_calls = orderedCalls(toolCalls);
  return { choices: [{ message }], usage };
}

export function normalizeContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textParts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        textParts.push(part);
      } else if (part && typeof part === 'object') {
        if (part.type === 'thinking' || part.type === 'reasoning') continue;
        if (typeof part.text === 'string') textParts.push(part.text);
        else if (typeof part.content === 'string') textParts.push(part.content);
        else if (typeof part.value === 'string') textParts.push(part.value);
        else if (typeof part.output === 'string') textParts.push(part.output);
      }
    }
    return textParts.join('');
  }
  if (typeof content === 'object') {
    if (content.type === 'thinking' || content.type === 'reasoning') return '';
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (typeof content.value === 'string') return content.value;
    return '';
  }
  return String(content);
}

function parseMessage(json) {
  const choice = json?.choices?.[0];
  const toolCalls = choice?.message?.tool_calls ?? [];
  const content = normalizeContent(choice?.message?.content);
  // a 200 with no usable choice used to look like a finished task with no
  // output; say what actually came back instead
  if (!choice || !choice.message || (!content && !toolCalls.length)) {
    const hint = Array.isArray(json?.choices) ? 'the server returned no message' : 'the response was not in the OpenAI format';
    throw new Error(`Provider sent an unusable reply (${hint}). Try /model, or check the provider with: ineed provider use <name>`);
  }
  const msg = { ...choice.message, content };
  if (toolCalls.length) msg.tool_calls = toolCalls;
  // the reply can stop because the output limit was hit: without this flag the
  // loop handed a cut-off sentence to the person as the finished work
  if (choice.finish_reason === 'length' || choice.finish_reason === 'max_tokens') msg._truncated = true;
  // surface token usage when the provider returns it (OpenAI-style usage block)
  if (json.usage) msg._usage = {
    input: json.usage.prompt_tokens ?? 0,
    output: json.usage.completion_tokens ?? 0
  };
  return msg;
}

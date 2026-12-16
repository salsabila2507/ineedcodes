import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const src = name => new URL(`../src/${name}.js`, import.meta.url).href;
const cli = fileURLToPath(src('cli'));
const a = { baseUrl: 'https://a.invalid/v1', apiKey: '', model: 'first/small', modelAlias: 'first' };
const b = { baseUrl: 'https://b.invalid/v1', apiKey: 'fixture-b', model: 'second/large', modelAlias: 'second' };
const fixture = { provider: 'a', providers: { a, b }, memory: false, mcp: false };
const catalog = `globalThis.fetch = async url => {
  if (!/^https:\\/\\/[ab]\\.invalid\\/v1\\/models$/.test(url)) throw Error('Unexpected request');
  return Response.json({ data: [{id:'upstream/small'}, {id:'upstream/large'}] });
};`;

function sandbox(t, patch = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...fixture, ...patch }));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const run = (args, { input = '', env = {}, preload = catalog } = {}) => {
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), ...args], {
      cwd: dir, encoding: 'utf8', timeout: 10000, input,
      env: { HOME: dir, USERPROFILE: dir, PATH: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
        INEED_CONFIG_DIR: dir, NO_COLOR: '1', ...env }
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const session = (lines, opts) => run([cli], { input: [...lines, '/exit', ''].join('\n'), ...opts });
  const evaluate = (body, opts) => run(['--input-type=module', '-e', body], opts);
  return { dir, file, read, run, session, evaluate };
}

test('M8: the guided mode is the effective mode on the next launch', t => {
  const s = sandbox(t);
  assert.match(s.session(['pengaturan', '4', '2']), /mode: plan/);
  assert.equal(s.read().mode, 'plan');
  assert.match(s.session(['/status']), /mode\s+plan \(read only/);
});

test('M9: reading a search template preserves bytes; only off clears it', t => {
  const s = sandbox(t);
  const url = 'https://search.invalid/?q={query}';
  s.session(['/config searchurl ' + url]);
  assert.equal(s.read().searchUrl, url);
  const before = fs.readFileSync(s.file);
  assert.ok(s.session(['/config searchurl']).includes(url));
  assert.deepEqual(fs.readFileSync(s.file), before);
  s.session(['/config searchurl off']);
  assert.equal(s.read().searchUrl, '');
});

test('M10: switching profiles round-trip keeps catalogs, aliases and keys independent', t => {
  const s = sandbox(t);
  for (const [name, p] of [['b', b], ['a', a]]) {
    s.run([cli, 'provider', 'use', name]);
    const disk = s.read();
    assert.equal(disk.provider, name);
    assert.deepEqual(disk.providers, { a, b });
    for (const key of Object.keys(p)) assert.equal(disk[key], p[key]);
    assert.ok(s.session(['/model', '']).includes(`1. ${p.modelAlias}/small`));
  }
});

test('key status: missing, provided, and env-only keys are not advertised as saved', t => {
  const s = sandbox(t);
  assert.match(s.session(['/config', '']), /API key\s+not set/i);
  const provided = s.session(['/config', ''], { env: { INEED_API_KEY: 'fixture-env' } });
  assert.match(provided, /API key\s+set, hidden/i);
  assert.doesNotMatch(provided, /fixture-env|saved, hidden/);
  s.run([cli, 'provider', 'use', 'b']);
  assert.doesNotMatch(s.session(['/config', '']), /fixture-b|API key\s+not set/i);
});

test('a failed settings save does not claim success or modify live mode', t => {
  const s = sandbox(t);
  const preload = catalog + `\nimport fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    fs.renameSync = () => {throw Error('fixture save failure')}; syncBuiltinESMExports();`;
  const output = s.session(['/config', '4', '2', '/status'], { preload });
  assert.match(output, /fixture save failure/);
  assert.doesNotMatch(output, /mode: plan/);
  assert.match(output, /mode\s+build \(may change/);
  assert.equal(s.read().mode, undefined);
});

test('env overlays never migrate into the inactive profile on a session switch', t => {
  const s = sandbox(t);
  s.session(['/provider b'], { env: { INEED_API_KEY: 'fixture-only', INEED_MODEL: 'one-shot', INEED_BASE_URL: 'https://temp.invalid' } });
  assert.equal(s.read().provider, 'b');
  assert.deepEqual(s.read().providers, { a, b });
});

const choices = [
  ['1', '1', 'permEdit', 'allow'], ['2', '1', 'permShell', 'allow'], ['3', '2', 'permNet', 'ask'],
  ['4', '2', 'mode', 'plan'], ['5', '3', 'explain', 'deep'], ['6', '1', 'memory', true],
  ['7', '2', 'humanize', false], ['8', '2', 'reasoning', 'high'], ['9', 'nord', 'theme', 'nord'],
  ['10', '2', 'model', 'first/large'], ['11', 'large', 'modelSuffix', 'large']
];
for (const [index, answer, field, expected] of choices) {
  test(`guided row ${index}: ${field}`, t => {
    const s = sandbox(t);
    const output = s.session(['/config', index, answer]);
    assert.equal(s.read()[field], expected, output);
  });
}

const setters = [
  ['model', 'new-id', 'model'], ['mode', 'plan', 'mode'], ['reasoning', 'high', 'reasoning'],
  ['depth', 'short', 'explain'], ['memory', 'on', 'memory', true], ['humanizer', 'off', 'humanize', false],
  ['edit', 'allow', 'permEdit'], ['shell', 'allow', 'permShell'], ['net', 'ask', 'permNet'],
  ['theme', 'mono', 'theme'], ['models', 'small', 'modelSuffix'], ['modelsuffix', 'large', 'modelSuffix'],
  ['baseurl', 'https://x.invalid', 'baseUrl'], ['url', 'https://y.invalid', 'baseUrl'],
  ['searchurl', 'https://z.invalid/?q={query}', 'searchUrl']
];
for (const [setting, value, field, expected = value] of setters) {
  test(`setter ${setting}: writes a value; missing argument never writes`, t => {
    const s = sandbox(t);
    s.session([`config ${setting} ${value}`]);
    assert.equal(s.read()[field], expected);
    const before = fs.readFileSync(s.file);
    s.session([`/config ${setting}`]);
    assert.deepEqual(fs.readFileSync(s.file), before);
  });
}

test('config aliases select locally, reject invalid model and reasoning, and do not request chat', t => {
  const s = sandbox(t);
  const preload = `globalThis.fetch = () => process.exit(70);`;
  s.session(['models synthetic/v2', 'reason high', '/model ?', '/reason low extra', '/config maxSteps 77'], { preload });
  assert.equal(s.read().reasoning, 'high');
  assert.equal(s.read().model, 'synthetic/v2');
  assert.equal(s.read().maxSteps, 100);
  s.session(['model another-id', '/reason low', '/mouse', 'plan'], { preload });
  assert.equal(s.read().reasoning, 'low');
  assert.equal(s.read().model, 'another-id');
  assert.equal(s.read().mouse, false);
  assert.equal(s.read().mode, 'plan');
  s.session(['build'], { preload });
  assert.equal(s.read().mode, 'build');
});

test('delayed model catalog consumes its own numeric answer; empty catalog does not start chat', t => {
  const s = sandbox(t);
  for (const ids of [['upstream/small', 'upstream/large'], []]) {
    const preload = `globalThis.fetch = async url => {
      if (!url.endsWith('/models')) process.exit(70);
      await new Promise(r => setTimeout(r, 10));
      return Response.json({data:${JSON.stringify(ids.map(id => ({ id })))}});
    };`;
    s.session(['/model', '2'], { preload });
    assert.equal(s.read().model, 'first/large');
  }
});

test('JSON: exhaustive non-default field round trip; env overrides change only the running values', t => {
  const fields = {
    providers: { a, b }, provider: 'b', ...b, reasoning: 'high', mode: 'plan', memory: false, mcp: false,
    tui: false, mouse: false, netLocal: true, theme: 'nord', humanize: false, stream: true,
    searchUrl: 'https://search.invalid/?q={query}', modelSuffix: 'large', servePort: 8181, serveToken: 'fixture-http',
    telegramToken: 'fixture-bot', telegramChats: '101,202', explain: 'deep', permEdit: 'allow',
    permShell: 'allow', permNet: 'ask', maxSteps: 9, maxWorkers: 2, parallelReads: 3, tokenBudget: 72,
    models: { research: 'fixture-research' }, lastGood: 'second/small'
  };
  const s = sandbox(t, fields);
  const code = `import {loadConfig,saveConfig} from ${JSON.stringify(src('config'))};
    const cfg = loadConfig(); console.log(JSON.stringify(cfg)); saveConfig(cfg);`;
  assert.deepEqual(JSON.parse(s.evaluate(code)), fields);
  const opts = { env: { INEED_BASE_URL: 'https://env.invalid', INEED_MODEL: 'env-id', INEED_API_KEY: 'fixture-env',
    INEED_MAX_STEPS: '7', INEED_TOKEN_BUDGET: '20' } };
  assert.deepEqual(JSON.parse(s.evaluate(code, opts)), { ...fields, baseUrl: 'https://env.invalid', model: 'env-id',
    apiKey: 'fixture-env', maxSteps: 7, tokenBudget: 20 });
  assert.deepEqual(s.read(), fields);
});

// Exercise consumers, not just the serializer. Only the child imports the app:
// its HOME, executable search path, config, memory and fetch are all fixtures.
function runtime(t, patch, check, opts = {}) {
  const s = sandbox(t, patch);
  const run = `import assert from 'node:assert/strict'; import fs from 'node:fs';
    import { loadConfig } from ${JSON.stringify(src('config'))};
    import { runObjective } from ${JSON.stringify(src('agent'))};
    const cfg = loadConfig();
    const work = (hooks = {}) => runObjective(cfg, 'Describe the fixture notes', process.cwd(), [], hooks);
    const reply = (tool_calls = [], usage = {}) => Response.json({choices:[{message:{role:'assistant',content:'fixture answer',tool_calls}}],usage});
    const call = (id,name,input) => ({id,type:'function',function:{name,arguments:JSON.stringify(input)}});
    await (${check})();`;
  s.evaluate(run, opts);
}

test('plan, explain, memory, reasoning, stream, URL, key and model affect the request', t => {
  runtime(t, { provider: 'b', mode: 'plan', explain: 'short', stream: true, reasoning: 'high', memory: true }, async () => {
    let seen = 0;
    let memoryStarts = 0;
    globalThis.fetch = async (url, opts) => {
      assert.equal(url, cfg.baseUrl + '/chat/completions');
      const req = JSON.parse(opts.body);
      assert.equal(opts.headers.authorization, 'Bearer fixture-b');
      assert.equal(req.model, 'second/large');
      assert.equal(req.reasoning_effort, 'high');
      assert.equal(req.stream, true);
      assert.match(req.messages[0].content, /Answer style: short/);
      assert.ok(req.tools.some(t => t.function.name === 'read_file'));
      assert.ok(!req.tools.some(t => t.function.name === 'write_file'));
      seen++;
      return new Response('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    // Use a raw, non-aliased ID; the profile round-trip test covers catalogs.
    cfg.modelAlias = '';
    await work({ onMemoryStart() { memoryStarts++; } });
    cfg.memory = false;
    await work({ onMemoryStart() { memoryStarts++; } });
    assert.equal(seen, 2);
    assert.equal(memoryStarts, 1);
  });
});

test('maxSteps and tokenBudget each stop a neutral fixture loop', t => {
  runtime(t, { maxSteps: 5, tokenBudget: 0 }, async () => {
    let n = 0;
    cfg.modelAlias = '';
    globalThis.fetch = async () => reply([call(String(++n), 'list_files', { path: '.' })], { prompt_tokens: 6, completion_tokens: 4 });
    assert.equal((await work()).stopReason, 'step_limit');
    assert.equal(n, 5);
    cfg.tokenBudget = 15;
    n = 0;
    assert.equal((await work()).stopReason, 'budget');
    assert.equal(n, 2);
  });
});

test('models map and maxWorkers control worker requests and concurrency', t => {
  runtime(t, { models: { research: 'fixture-research' }, maxWorkers: 2 }, async () => {
    cfg.modelAlias = '';
    let workers = 0, live = 0, peak = 0, lead = 0;
    globalThis.fetch = async (_url, opts) => {
      const { model } = JSON.parse(opts.body);
      if (model === cfg.model) return ++lead === 1
        ? reply(['alpha', 'beta'].map(id => call(id, 'spawn_agent', { role: 'research', objective: 'Describe ' + id }))) : reply();
      assert.equal(model, 'fixture-research');
      workers++; peak = Math.max(peak, ++live);
      await new Promise(r => setImmediate(r)); live--;
      return reply();
    };
    await work();
    assert.equal(workers, 2); assert.equal(peak, cfg.maxWorkers);
  });
});

test('MCP echo uses the shell decision; network decision, search template and netLocal govern web search', t => {
  const mcp = fileURLToPath(new URL('./fixtures/mini-mcp.mjs', import.meta.url));
  runtime(t, { mcp: true, permShell: 'ask', permNet: 'ask', searchUrl: 'http://127.0.0.1/notes?q={query}', netLocal: true }, async () => {
    fs.writeFileSync('mcp.json', JSON.stringify({ sample: { command: process.execPath, args: [process.env.FIXTURE_MCP] } }));
    cfg.modelAlias = '';
    let step = 0, fetched = 0;
    const approvals = [];
    globalThis.fetch = async (url, opts) => {
      if (String(url) === 'http://127.0.0.1/notes?q=two%20words') { fetched++; return new Response('fixture search result'); }
      assert.equal(String(url), cfg.baseUrl + '/chat/completions');
      const body = JSON.parse(opts.body);
      const echo = body.tools.find(t => t.function.name === 'mcp_sample_echo');
      assert.equal(Boolean(echo), cfg.mcp);
      return ++step === 1 ? reply([...(echo ? [call('e', echo.function.name, { message: 'hello' })] : []),
        call('w', 'web_search', { query: 'two words' })]) : reply();
    };
    const hooks = { onApprove(category) { approvals.push(category); return true; } };
    await work(hooks);
    assert.deepEqual(approvals, ['shell', 'net']); assert.equal(fetched, 1);
    cfg.mcp = false; cfg.netLocal = false; cfg.permNet = 'allow'; step = 0;
    await work(hooks);
    assert.deepEqual(approvals, ['shell', 'net']); assert.equal(fetched, 1);
  }, { env: { INEED_MCP_CONFIG: 'mcp.json', FIXTURE_MCP: mcp } });
});

test('edit permission controls fixture writes; humanize changes prose only when enabled', t => {
  runtime(t, { permEdit: 'ask', humanize: false }, async () => {
    cfg.modelAlias = '';
    let step, prompts = 0;
    const content = 'Our fixture notebook has a cutting-edge table of contents for the sample.';
    globalThis.fetch = async () => ++step === 1 ? reply([call('edit', 'write_file', { path: 'notes.md', content })]) : reply();
    const hooks = { onApprove(category) { assert.equal(category, 'edit'); prompts++; return false; } };
    step = 0; await work(hooks); assert.equal(fs.existsSync('notes.md'), false);
    cfg.permEdit = 'allow'; step = 0; await work(hooks); assert.equal(fs.readFileSync('notes.md', 'utf8'), content);
    cfg.humanize = true; step = 0; await work(hooks); assert.match(fs.readFileSync('notes.md', 'utf8'), /a new table/);
    assert.equal(prompts, 1);
  });
});

test('lastGood reorders only the eligible suffix-filtered picker entries', t => {
  const s = sandbox(t, { lastGood: 'first/large', modelSuffix: 'large,small' });
  const out = s.session(['/model', '1']);
  assert.match(out, /1\. first\/large/);
  assert.equal(s.read().model, 'first/large');
  s.session(['/config models small']);
  const filtered = s.session(['/model', '']);
  assert.match(filtered, /1\. first\/small/);
  assert.doesNotMatch(filtered, /\d\. first\/large/);
});

test('parallelReads=1 starts just one read in a scheduling turn; 3 starts three', t => {
  runtime(t, { parallelReads: 1 }, async () => {
    cfg.modelAlias = '';
    for (const limit of [cfg.parallelReads, 3]) {
      cfg.parallelReads = limit;
      let step = 0, pending = 0, peak = 0;
      globalThis.fetch = async () => ++step === 1
        ? reply(['a', 'b', 'c'].map(id => call(id, 'read_file', { path: id }))) : reply();
      await work({ onTool() { peak = Math.max(peak, ++pending); queueMicrotask(() => pending--); } });
      assert.equal(peak, limit);
    }
  });
});

test('serve reads saved port and token, binds only loopback and protects health', t => {
  const s = sandbox(t, { servePort: 8172, serveToken: 'fixture-health' });
  // Capture the port passed by the CLI; let the OS assign the actual test port.
  const preload = `import http from 'node:http'; import assert from 'node:assert/strict';
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function(port, host, ready) {
      assert.equal(port, 8172); assert.equal(host, '127.0.0.1');
      return listen.call(this, 0, host, async () => {
        ready(); const url = 'http://127.0.0.1:'+this.address().port+'/health';
        assert.equal((await fetch(url)).status, 401);
        assert.equal((await fetch(url,{headers:{authorization:'Bearer fixture-health'}})).status, 200);
        console.log('fixture-health-ok'); process.exit(0);
      });
    };`;
  assert.match(s.run([cli, 'serve'], { preload, env: { INEED_SERVE_TOKEN: 'fixture-unused' } }), /fixture-health-ok/);
});

test('telegram uses the saved token and chat list; only synthetic status messages reach the stub', t => {
  const s = sandbox(t, { telegramToken: 'fixture-bot', telegramChats: '101, 202' });
  const preload = `import assert from 'node:assert/strict'; let replies = 0;
    globalThis.fetch = async (url, opts) => {
      const base = 'https://fixture.invalid/botfixture-bot/';
      assert.ok(url.startsWith(base)); const method = url.slice(base.length);
      if (method === 'getMe') return Response.json({ok:true,result:{}});
      if (method === 'getUpdates') return Response.json({ok:true,result:[202,303].map(id=>({update_id:id,message:{text:'/status',chat:{id}}}))});
      assert.equal(method,'sendMessage'); const {chat_id,text} = JSON.parse(opts.body);
      if (++replies === 1) { assert.equal(chat_id,'202'); assert.match(text,/Ready/); }
      else { assert.equal(chat_id,'303'); assert.match(text,/not allowed/); console.log('fixture-chats-ok');process.exit(0); }
      return Response.json({ok:true,result:{}});
    };`;
  assert.match(s.run([cli, 'telegram'], { preload, env: { INEED_TELEGRAM_API: 'https://fixture.invalid', INEED_TELEGRAM_TOKEN: 'fixture-unused' } }), /fixture-chats-ok/);
});

test('TUI, mouse and theme reach display consumers in a synthetic terminal', t => {
  const tty = `Object.defineProperty(process.stdin,'isTTY',{value:true});
    Object.defineProperty(process.stdout,'isTTY',{value:true}); process.stdin.setRawMode=()=>{};`;
  for (const [tui, mouse] of [[false, true], [true, false], [true, true]]) {
    const s = sandbox(t, { tui, mouse, theme: 'nord' });
    const out = s.evaluate(`import {loadConfig} from ${JSON.stringify(src('config'))};
      import {startSession} from ${JSON.stringify(src('session'))};
      import {getTheme} from ${JSON.stringify(src('ui'))};
      await startSession(loadConfig()); console.log('theme='+getTheme());process.exit(0);`,
    { env: { TERM: 'xterm', NO_COLOR: '0' }, preload: tty });
    assert.equal(out.includes('\x1b[?1049h'), tui);
    assert.equal(out.includes('\x1b[?1000h'), tui && mouse);
    assert.match(out, /theme=nord/);
  }
});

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

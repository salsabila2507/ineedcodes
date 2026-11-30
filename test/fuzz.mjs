// fuzz.mjs: hammer the CLI with random command sequences and junk answers.
// Every run must exit cleanly, never time out, and leave a valid config behind.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fuzz-'));
const ITERATIONS = Number(process.env.FUZZ_ITERATIONS ?? 120);
const WORKERS = Number(process.env.FUZZ_WORKERS ?? 6);
const SEED = Number(process.env.FUZZ_SEED ?? 1234);

let seed = SEED;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = list => list[Math.floor(rnd() * list.length)];

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if ((req.url ?? '').includes('models')) return res.end(JSON.stringify({ data: [{ id: 'mock-mini' }, { id: 'mock-pro' }] }));
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const commands = [
  '/help', '/menu', '/status', '/model', '/provider', '/provider add x', '/provider remove default', '/config',
  '/config theme nord', '/config model mock-pro', '/config mode plan', '/config depth deep', '/config memory off',
  '/config humanizer off', '/config edit ask', '/config shell ask', '/config net ask', '/config models pro',
  '/config models off', '/config baseurl http://127.0.0.1:' + port + '/v1', '/config bogus value',
  '/theme nord', '/theme nope', '/reason', '/depth deep', '/memory off', '/humanizer on', '/perm auto', '/perm safe',
  '/mcp', '/skills', '/init', '/acp', '/copy', '/copy all', '/mouse', '/plan', '/build', '/compact', '/boost',
  '/new', '/clear', '/cls', '/resume', '/setup', '/stop', '/stp', '/bantuan', 'ineed acp', 'provider', 'model',
  '/config models', '/config depth', '/status extra words', '/clear now', '/copy 2'
];
const junk = ['', ' ', 'y', 'n', 'a', 's', 'q', 'esc', '/exit', '/nonsense', 'я', '🙂', 'x'.repeat(3000), '\t', '1', '99999', 'null', '{}', 'http://', 'http://127.0.0.1:' + port + '/v1'];

const runs = [];
const one = (i) => new Promise(resolve => {
  const cfg = fs.mkdtempSync(path.join(TMP, 'cfg-'));
  const work = fs.mkdtempSync(path.join(TMP, 'work-'));
  fs.writeFileSync(path.join(cfg, 'config.json'), JSON.stringify({
    baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: 'sk-fuzz', model: 'mock-mini',
    provider: 'default', permEdit: 'allow', permShell: 'allow', mcp: false, memory: false
  }));
  const lines = [pick(commands)];
  const extra = Math.floor(rnd() * 4);
  for (let k = 0; k < extra; k++) lines.push(pick(junk));
  lines.push('/exit');
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js')], {
    cwd: work, env: { ...process.env, HOME: TMP, INEED_CONFIG_DIR: cfg, NO_COLOR: '1', INEED_NO_MEMORY: '1' }
  });
  let out = '';
  child.stdout.on('data', c => out += c);
  child.stderr.on('data', c => out += c);
  child.stdin.end(lines.join('\n') + '\n');
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 20_000);
  child.on('close', code => {
    clearTimeout(timer);
    const ms = Date.now() - started;
    let cfgOk = true;
    try { JSON.parse(fs.readFileSync(path.join(cfg, 'config.json'), 'utf8')); } catch { cfgOk = false; }
    const crashed = /TypeError|ReferenceError|Cannot read propert|is not a function|node:internal\/|UnhandledPromise/i.test(out);
    const timedOut = code === null || ms >= 19_500;
    const failed = timedOut || crashed || !cfgOk;
    fs.rmSync(cfg, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    runs.push({ i, lines, ms, code, crashed, timedOut, cfgOk, failed, tail: out.slice(-200) });
    resolve();
  });
});

const queue = Array.from({ length: ITERATIONS }, (_, i) => i);
const workers = Array.from({ length: WORKERS }, async () => {
  while (queue.length) {
    const i = queue.shift();
    if (i === undefined) break;
    await one(i);
  }
});
await Promise.all(workers);

server.close();
const failures = runs.filter(r => r.failed);
const slow = runs.filter(r => r.ms > 8000);
console.log(`seed ${SEED}: ${runs.length} runs, ${failures.length} failing, ${slow.length} slower than 8s, median ${runs.map(r => r.ms).sort((a, b) => a - b)[Math.floor(runs.length / 2)]}ms`);
for (const f of failures.slice(0, 8)) {
  console.log(`  FAIL run ${f.i} code=${f.code} ${f.ms}ms crashed=${f.crashed} timeout=${f.timedOut} cfg=${f.cfgOk}`);
  console.log('    input: ' + JSON.stringify(f.lines));
  console.log('    tail: ' + JSON.stringify(f.tail.slice(-160)));
}
try { fs.mkdirSync(path.join(os.homedir(), '.capy', 'work'), { recursive: true }); } catch {}
fs.writeFileSync(path.join(process.env.FUZZ_REPORT || path.join(os.tmpdir(), 'fuzz-report.json')), JSON.stringify({ seed: SEED, runs: runs.length, failures: failures.length, samples: failures.slice(0, 20), slow: slow.slice(0, 20).map(r => ({ i: r.i, ms: r.ms, lines: r.lines })) }, null, 2));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures.length ? 1 : 0);

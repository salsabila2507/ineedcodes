import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;
const win = process.platform === 'win32';
const baseUrl = 'http://127.0.0.1:12345/v1'; // intercepted, never contacted
const profile = { baseUrl, model: 'paper', apiKey: 'local' };

function installFakeAgent(f) {
  const fake = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));
  f.env.FAKE_ACP_LOG = path.join(f.root,'agent.jsonl');
  if (win) {
    f.env.PATH += path.delimiter + path.join(f.env.SystemRoot,'System32'); // where.exe
    fs.writeFileSync(path.join(f.bin,'opencode.cmd'), `@"${process.execPath}" "${fake}"\r\n`);
  } else {
    fs.symlinkSync('/usr/bin/which',path.join(f.bin,'which'));
    const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(path.join(f.bin,'opencode'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fake)}\n`,{mode:0o755});
  }
}

// Preload into *every* CLI (including --child). A typo or a changed default
// cannot contact an account. Record the request before allowing any response.
const mock = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const log = name => path.join(process.env.INEED_CONFIG_DIR, name);
global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const body = JSON.parse(opts.body || '{}');
  const prompt = body.messages?.filter(x => x.role === 'user').at(-1)?.content;
  fs.appendFileSync(log('requests'), JSON.stringify([u.href, prompt, body.model]) + '\n');
  if (u.origin !== 'http://127.0.0.1:12345') throw Error('offline fixture: unexpected destination');
  if (u.pathname === '/v1/models') return Response.json({data:[{id:'paper'}]});
  if (u.pathname === '/botfixture/getMe') return Response.json({ok:true,result:{id:11}});
  if (u.pathname === '/botfixture/getUpdates') {
    await new Promise(r => setTimeout(r, 50));
    return Response.json({ok:true,result:[]});
  }
  if (u.pathname !== '/v1/chat/completions') return new Response('',{status:404});
  let msg = { role:'assistant', content:'PAPER-REPLY' };
  if (prompt === 'Write a paper note' && !body.messages.some(m => m.role === 'tool')) {
    while (!fs.existsSync(log('release'))) await new Promise(r => setTimeout(r, 20));
    msg = { role:'assistant', content:'', tool_calls:[{id:'note-1',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'paper.txt',content:'fixture note'})}}] };
  }
  return Response.json({choices:[{message:msg}]});
};
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ineed audit '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [cfg, cwd, bin, home] = ['config','project','bin','home'].map(n => {
    const dir = path.join(root, n); fs.mkdirSync(dir); return dir;
  });
  const config = path.join(cfg, 'config.json');
  const seed = () => fs.writeFileSync(config, JSON.stringify({ ...profile, provider: 'paperlab', providers: { paperlab: profile },
    memory: false, stream: false, tui: true, permEdit: 'ask', permShell: 'ask', reasoning: 'low', mouse: false }));
  seed();
  fs.writeFileSync(path.join(root, 'offline.cjs'), mock);
  const env = { HOME: home, USERPROFILE: home, TMPDIR: root, TMP: root, TEMP: root, PATH: bin,
    INEED_CONFIG_DIR: cfg, INEED_SKILLS_REPO: path.join(root, 'no-such-repo'), GIT_ALLOW_PROTOCOL: 'file',
    INEED_TELEGRAM_API: 'http://127.0.0.1:12345', NO_COLOR: '1', TERM: 'xterm-256color',
    NODE_OPTIONS: '--require ' + JSON.stringify(path.join(root, 'offline.cjs').split(path.sep).join('/')) };
  if (win) Object.assign(env, { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: '.COM;.EXE;.BAT;.CMD' });
  const requests = () => {
    const file = path.join(cfg, 'requests');
    return !fs.existsSync(file) ? [] : fs.readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  };
  function run(args, input = '', code = 0) {
    const r = spawnSync(process.execPath, [cli,...args], { cwd, env, input, encoding:'utf8', timeout:10_000 });
    const out = (r.stdout || '') + (r.stderr || '');
    assert.ifError(r.error); assert.equal(r.signal, null); assert.equal(r.status, code, out);
    return out;
  }
  return { root, cfg, cwd, bin, env, config, seed, read: () => JSON.parse(fs.readFileSync(config)), requests, run };
}

test('CLI identity, usage errors, reset refusal and first-open cancellation', t => {
  const f = fixture(t);
  for (const arg of ['-v','--version','version']) assert.equal(f.run([arg]).trim(), 'ineed ' + version);
  for (const arg of ['-h','--help','help']) assert.match(f.run([arg]), /ineed serve[\s\S]+ineed provider/);
  assert.match(f.run(['--nonexistent'], '', 1), /Unknown option/);
  const saved = fs.readFileSync(f.config);
  assert.match(f.run(['--reset'], 'n\n'), /cancel|nothing was deleted/i);
  assert.deepEqual(fs.readFileSync(f.config), saved);
  fs.unlinkSync(f.config);
  assert.match(f.run([], 'q\n', 1), /cancel/i); assert.ok(!fs.existsSync(f.config));
  assert.deepEqual(f.requests(), []);
});

test('CLI provider CRUD and one-shot wrapper + --child use the fixture only', t => {
  const f = fixture(t);
  for (const args of [['provider'],['provider','list']]) assert.match(f.run(args), /\* 1\. paperlab/);
  f.run(['provider','add','second'], baseUrl + '\nlocal\n\n');
  assert.equal(f.read().provider, 'second'); assert.equal(f.read().providers.second.model, 'paper');
  f.run(['provider','use','1']); assert.equal(f.read().provider, 'paperlab');
  f.run(['provider','remove','second']); assert.ok(!Object.hasOwn(f.read().providers, 'second'));
  assert.match(f.run(['provider','bogus'], '', 1), /Usage/);
  for (const args of [['Paper card'],['--child','Paper slip']]) assert.match(f.run(args), /PAPER-REPLY/);
  assert.deepEqual(f.requests().filter(r => r[0].endsWith('/completions')).map(r => r[1]),
    ['Reply with exactly: OK','Paper card','Paper slip']);
});

test('CLI restore switches load the saved transcript; /copy all writes its bytes', t => {
  const f = fixture(t), id = '1234-1612';
  fs.mkdirSync(path.join(f.cfg,'sessions'));
  fs.writeFileSync(path.join(f.cfg,'sessions',id+'.json'), JSON.stringify({ id, model:'paper', cwd:f.cwd,
    history:[{role:'user',content:'card 17'},{role:'assistant',content:'card 18'}] }));
  for (const opt of ['--resume','-r']) {
    const out = f.run([opt], '/copy all\n/exit\n');
    assert.match(out, /Resuming 1 turns/);
    assert.match(fs.readFileSync(path.join(f.cfg,'last-copy.txt'),'utf8'), /card 17\s+card 18/);
  }
  for (const cmd of ['/resume '+id,'resume '+id,'/resume\n'+id]) assert.match(f.run([],cmd+'\n/exit\n'), /Resumed 1234-1612/);
  assert.deepEqual(f.requests(), []);
});

test('CLI optional commands stay offline, no installed agents or downloaded skills', t => {
  const f = fixture(t);
  for (const args of [['acp'],['acp','list']]) assert.match(f.run(args), /opencode\s+not installed/);
  assert.match(f.run(['acp','fictional'], '', 1), /No agent named/);
  assert.match(f.run(['acp','oc','fixture'], '', 1), /not installed/);
  assert.match(f.run(['skills-sync'], '', 1), /failed/i);
  assert.ok(!fs.existsSync(path.join(f.cfg, 'skills')));
  f.run(['unlock'], '\n', 1); assert.ok(!fs.existsSync(path.join(f.cfg,'keyword')));
  f.run(['unlock','paper-label']); assert.equal(fs.readFileSync(path.join(f.cfg,'keyword'),'utf8'), 'paper-label');
  assert.deepEqual(f.requests(), []);
});

test('CLI acp opencode/oc, -m/--model and --mode stay outside the fake agent task', t => {
  const f = fixture(t); installFakeAgent(f);
  for (const [agent,flag] of [['opencode','-m'],['oc','--model']]) {
    const out = f.run(['acp',agent,flag,'fake-2','--mode','fixture','paper card']);
    assert.match(out,/ECHO:paper card/); assert.match(out,/PERM:no-once/);
    const log = fs.readFileSync(f.env.FAKE_ACP_LOG,'utf8').trim().split('\n').map(s=>JSON.parse(s));
    assert.ok(log.some(m=>m.method==='session/set_config_option' && m.params.value==='fake-2'));
    assert.deepEqual(log.filter(m=>m.method==='session/prompt').map(m=>m.params.prompt[0].text),['paper card']);
    fs.unlinkSync(f.env.FAKE_ACP_LOG);
  }
  assert.deepEqual(f.requests(), []);
});

test('CLI serve and telegram run in the fixture directory, HTTP health and mock bot polling', async t => {
  const f = fixture(t);
  const reserve = http.createServer(); reserve.listen(0,'127.0.0.1'); await once(reserve,'listening');
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  for (const args of [['serve','--port='+port,'--dir',f.cwd],['telegram','--token','fixture','--chats=11','--dir='+f.cwd]]) {
    const p = spawn(process.execPath,[cli,...args],{env:f.env,cwd:f.cwd,stdio:['ignore','pipe','pipe']});
    const ended = once(p,'close'); let out = '';
    for (const s of [p.stdout,p.stderr]) s.on('data',b => { out += b; });
    try {
      const deadline = Date.now()+6500;
      while (!out.includes(f.cwd) && p.exitCode===null && Date.now()<deadline) await delay(25);
      assert.ok(out.includes(f.cwd),out);
      if (args[0]==='serve') {
        const r = await fetch('http://127.0.0.1:'+port+'/health',{signal:AbortSignal.timeout(2500)});
        assert.equal(r.status,200); const status = await r.json(); assert.equal(status.busy,false); assert.equal(status.queued,0);
        assert.ok(!Object.hasOwn(status,'cwd') && !Object.hasOwn(status,'model'));
      } else {
        assert.ok(f.requests().some(r => r[0].endsWith('/botfixture/getUpdates')));
      }
    } finally {
      p.kill('SIGTERM'); const timer = setTimeout(() => p.kill('SIGKILL'),5000);
      try { const [code,signal] = await ended; if (!win) { assert.equal(signal,null,out); assert.equal(code,0,out); assert.match(out,/Stopped\./); } }
      finally { clearTimeout(timer); }
    }
  }
});

// Each alias gets its own process so another alias cannot supply its evidence.
// Menu answers are kept with their command. Provider turns are forbidden.
const groups = [
  [['/help','/bantuan','bantuan','help','help2','?','tolong'], /getting started[\s\S]+\/compact/],
  [['/menu','menu'], /What do you want to do[\s\S]+getting started/, '12'],
  [['/status','status'], /Current status[\s\S]+paperlab/],
  [['/clear','/cls','cls','clear','bersihkan'], /Conversation forgotten/],
  [['/new','new'], /New session started/],
  [['/perm','perm','permission','izin'], /granted this session\s+none/],
  [['/plan','plan'], /Plan mode: read only/], [['/build','build'], /Build mode: real changes/],
  [['/reason','reason'], /Reasoning effort: high/i],
  [['/depth','depth'], /explanation depth/], [['/memory','memory'], /Memory is off/i],
  [['/humanizer','humanizer'], /never touches/], [['/theme','theme','tema'], /Theme: nord/, 'nord'],
  [['/config','/config show','config','setting','settings','atur','pengaturan'], /May it change files[\s\S]+Work mode/, ''],
  [['/config-menu'], /Setting number[\s\S]+Cancelled/, ''],
  [['/compact','compact'], /too small to compact/],
  [['/model','model','models','ganti model','pilih model'], /Model: paper/, '1'],
  [['/provider','provider','providers','ganti provider','pilih provider'], /providers\s+active: paperlab/],
  [['/resume'], /No saved sessions/], [['/acp'], /agents ineed can drive[\s\S]+not installed/i],
  [['/copy','/copy all'], /nothing to copy/i], [['/mouse'], /mouse capture on/i],
  [['/boost','boost'], /isolated execution in a git worktree/],
  [['/boost cancel','boost cancel'], /No boost run to cancel/],
  [['/init','init'], /AGENTS\.md (created|updated)/],
  [['/skills','skills'], /humanizer|No skills installed/i], [['skills stationery'], /No skill named stationery/],
  [['/mcp','mcp','/mcp reload'], /No MCP servers configured/],
  [['/setup','setup','/provider new unmade'], /aborted|cancelled/i, 'q'],
  [['/stop','stop'], /nothing is running/], [['/unknown-fixture'], /unknown command/i],
];
for (const [words, expected, answer] of groups) {
  test('session: '+words.join(' | '), t => {
    const f = fixture(t);
    for (const word of words) {
      f.seed();
      const out = f.run([], [word,...(answer === undefined ? [] : [answer]),'/exit',''].join('\n'));
      assert.match(out, expected, word+'\n'+out);
      if (words.includes('/init')) assert.match(fs.readFileSync(path.join(f.cwd,'AGENTS.md'),'utf8'), /AGENTS\.md/);
    }
    assert.deepEqual(f.requests().filter(r => !r[0].endsWith('/models')), []);
  });
}

test('session: /exit /quit /keluar exit quit q :q :q! bye keluar stop dispatch', t => {
  const f = fixture(t);
  for (const word of ['/exit','/quit','/keluar','exit','quit','q',':q',':q!','bye','keluar']) {
    const out = f.run([], word+'\n/init\n'); assert.match(out,/Goodbye/); assert.ok(!fs.existsSync(path.join(f.cwd,'AGENTS.md')),word);
  }
  assert.deepEqual(f.requests(), []);
});

test('session: /reset and reset default refusal preserve the original bytes', t => {
  const f = fixture(t);
  for (const cmd of ['/reset','reset']) {
    f.seed(); const before = fs.readFileSync(f.config);
    const out = f.run([], cmd+'\nn\nq\n');
    assert.ok(fs.existsSync(f.config), out); assert.deepEqual(fs.readFileSync(f.config),before);
  }
  assert.deepEqual(f.requests(), []);
});

const settings = [
  ['provider use paperlab','provider','paperlab'], ['providers 1','provider','paperlab'],
  ['perm auto','permEdit','allow'], ['permission shell allow','permShell','allow'], ['izin edit allow','permEdit','allow'],
  ['theme light','theme','light'], ['tema nord','theme','nord'], ['depth deep','explain','deep'],
  ['memory on','memory',true], ['humanizer off','humanize',false], ['config modelsuffix card','modelSuffix','card'],
  ['model paper-two','model','paper-two'], ['models paper-three','model','paper-three'], ['reason high','reasoning','high'],
];
for (const [cmd,field,value] of settings) test('session arguments: '+cmd,t => {
  const f = fixture(t);
  f.run([], cmd+'\n/exit\n'); assert.deepEqual(f.requests().filter(r => !r[0].endsWith('/models')), [], cmd);
  assert.equal(f.read()[field], value);
});

test('session: /config setters and field aliases round trip from the saved JSON', t => {
  const f = fixture(t);
  for (const [args,key,value] of [
    ['model paper-b','model','paper-b'], ['models letter','modelSuffix','letter'], ['modelsuffix off','modelSuffix',''],
    ['mode plan','mode','plan'],['depth deep','explain','deep'],['reasoning high','reasoning','high'],
    ['edit allow','permEdit','allow'],['shell allow','permShell','allow'],['net ask','permNet','ask'],
    ['theme nord','theme','nord'],['humanizer off','humanize',false],['memory on','memory',true],
    ['baseurl '+baseUrl+'/b','baseUrl',baseUrl+'/b'],['url '+baseUrl+'/c','baseUrl',baseUrl+'/c'],
    ['searchurl '+baseUrl+'/search','searchUrl',baseUrl+'/search'],
  ]) { f.run([], `/config ${args}\n/exit\n`); assert.equal(f.read()[key],value,args); }
  assert.deepEqual(f.requests(), []);
});

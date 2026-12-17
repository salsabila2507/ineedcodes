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

// Only this driver requires Unix. No script(1) dialect, pip modules, shell,
// inherited credentials, or hand-installed terminal emulator on the runner.
const terminalDriver = String.raw`
import codecs, errno, fcntl, json, os, pty, re, select, signal, struct, subprocess, sys, termios, time, unicodedata
from pathlib import Path

node, cli, scenario = sys.argv[1:]
rows, cols = 52, 110
cfg = Path(os.environ['INEED_CONFIG_DIR'])
if scenario not in ('plain','acp'): os.environ.pop('NO_COLOR', None)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
proc = subprocess.Popen([node, cli]+(['acp','oc'] if scenario=='acp' else []), stdin=slave, stdout=slave, stderr=slave)
os.close(slave)

# Interpret the cursor and erase sequences the UI actually emits. Testing the
# final cells (not just strings in scrollback) catches repaints over a prompt.
class Screen:
    def __init__(self):
        self.decoder = codecs.getincrementaldecoder('utf-8')('replace')
        self.pending = ''; self.transitions = []; self.normal = None
        self.clear()
    def clear(self):
        self.grid = [[' ']*cols for _ in range(rows)]
        self.y = self.x = self.top = 0; self.bottom = rows - 1
    def newline(self):
        if self.y == self.bottom:
            del self.grid[self.top]; self.grid.insert(self.bottom, [' ']*cols)
        else: self.y = min(rows-1, self.y+1)
    def csi(self, args, op):
        if args.startswith('?'):
            if args == '?1049' and op in 'hl':
                self.transitions.append(op)
                if op == 'h':
                    self.normal = (self.grid,self.y,self.x); self.clear()
                elif self.normal:
                    self.grid,self.y,self.x = self.normal; self.normal = None
            return
        a = [int(s or 0) for s in args.split(';')]; n = a[0] or 1
        if op in ('H','f'): self.y = min(rows-1,n-1); self.x = min(cols-1,(a[1] or 1)-1) if len(a)>1 else 0
        elif op == 'G': self.x = min(cols-1,n-1)
        elif op == 'A': self.y = max(0,self.y-n)
        elif op == 'B': self.y = min(rows-1,self.y+n)
        elif op == 'C': self.x = min(cols-1,self.x+n)
        elif op == 'D': self.x = max(0,self.x-n)
        elif op == 'r':
            self.top = n-1; self.bottom = (a[1] if len(a)>1 and a[1] else rows)-1; self.x = self.y = 0
        elif op == 'K' or op == 'J':
            start = 0 if a[0] in (1,2) else self.x
            end = min(cols,self.x+1) if a[0]==1 else cols
            self.grid[self.y][start:end] = [' ']*(end-start)
            if op=='J':
                for r in range(rows):
                    if a[0]==2 or (r>self.y if a[0]==0 else r<self.y): self.grid[r] = [' ']*cols
    def feed(self, chunk):
        data = self.pending + self.decoder.decode(chunk); self.pending = ''; i = 0
        while i < len(data):
            c = data[i]
            if c == '\x1b':
                m = re.match(r'\x1b\[([?\d;]*)([@-~])',data[i:])
                if not m:
                    if re.fullmatch(r'\x1b(?:\[[?\d;]*)?',data[i:]): self.pending = data[i:]; break
                    raise AssertionError('unhandled terminal sequence '+repr(data[i:i+20]))
                self.csi(*m.groups()); i += len(m[0]); continue
            i += 1
            if c == '\n': self.newline()
            elif c == '\r': self.x = 0
            elif c == '\b': self.x = max(0,self.x-1)
            elif ord(c)>=32:
                if self.x >= cols: self.x = 0; self.newline()
                self.grid[self.y][self.x] = c
                self.x += 2 if unicodedata.east_asian_width(c) in ('W','F') else 1
    def text(self): return '\n'.join(''.join(r).rstrip() for r in self.grid)

s = Screen(); raw = bytearray()
def pump(wait):
    if not select.select([master],[],[],wait)[0]: return
    try: chunk = os.read(master,65536)
    except OSError as e:
        if e.errno == errno.EIO: return
        raise
    raw.extend(chunk); s.feed(chunk)
def until(pred,label):
    deadline = time.monotonic()+6
    while not pred():
        if time.monotonic()>deadline or proc.poll() is not None:
            raise AssertionError('waiting for '+label+'; alt transitions '+str(s.transitions)+'\n'+s.text())
        pump(.05)
def see(text): until(lambda: text in s.text(),text)
def send(text): os.write(master,text.encode())
def line(text): send(text+'\r')
def paste(text): send('\x1b[200~'+text+'\x1b[201~')
def calls():
    p = cfg/'requests'
    return [json.loads(r) for r in p.read_text().splitlines()] if p.exists() else []
def ready(): see('Ask iNeedCodes to do anything' if scenario != 'plain' else 'Type what you want.')
def expired(*_): raise TimeoutError('PTY session exceeded 30 seconds')
signal.signal(signal.SIGALRM,expired); signal.alarm(30)
try:
    if scenario=='acp':
        see('/mode  /exit'); line('/model 2'); see('model: Fake fake-2'); line('/mode fixture'); see('this agent does not offer that')
        line('/thinking'); until(lambda:s.text().count('this agent does not offer that')==2,'unsupported thought level'); line('quit')
        while proc.poll() is None: pump(.05)
        assert proc.returncode==0 and not calls() and not s.transitions
        sys.exit(0)
    ready()
    if scenario == 'plain':
        send('/helpx'); see('/helpx'); send('\x7f'); until(lambda:'/helpx' not in s.text(),'Backspace removed x')
        send('\r'); until(lambda:all(x in s.text() for x in ('getting started','shrink the conversation','while a task runs')), 'complete plain help screen'); assert s.transitions == []
    elif scenario == 'paste':
        assert s.transitions == ['h']; paste('paper first\npaper secondX'); see('paper first'); see('paper secondX');
        send('\x7f'); until(lambda:'paper second' in s.text() and 'paper secondX' not in s.text(),'deleted X')
        assert not calls(), 'paste dispatched without Enter'
        send('\r'); see('PAPER-REPLY'); ready(); assert [r[1] for r in calls()] == ['paper first\npaper second']
        line('/help'); until(lambda:all(x in s.text() for x in ('getting started','shrink the conversation','while a task runs')), 'complete TUI help screen')
    elif scenario == 'provider':
        original = (cfg/'config.json').read_bytes()
        line('/provider add trial'); see('Choice (Enter'); assert s.normal is None
        line('q'); see('Nothing changed'); assert s.transitions == ['h','l','h']
        assert (cfg/'config.json').read_bytes()==original and not calls()
        line('/provider add trial'); see('Choice (Enter'); line('http://127.0.0.1:12345/v1')
        see('API key (input hidden)'); line('synthetic-paper-label'); see('3. Model id'); send('\r')
        until(lambda:s.transitions==['h','l','h','l','h'],'return from successful wizard'); ready()
        line('/status'); see('at trial'); see('paper'); data = json.loads((cfg/'config.json').read_text())
        assert data['provider']=='trial' and data['providers']['trial']['apiKey']=='synthetic-paper-label'
        assert b'synthetic-paper-label' not in raw
        assert [r[0].split('/')[-1] for r in calls()] == ['models','completions']
    else:
        line('Write a paper note'); until(lambda:len(calls())==1,'request reached fixture')
        paste('y'); send('\r')
        until(lambda:any(x in s.text() for x in ('Wait for the approval question','it answers the next question')),'early input handled')
        (cfg/'release').touch(); see('approval needed'); see('paper.txt')
        note = Path('paper.txt')
        until(lambda:'[n] no' in s.text() or note.exists(),'fresh question')
        assert not note.exists(), 'an answer from before the question wrote paper.txt'
        answer = 'n' if scenario == 'deny' else 'y'; line(answer)
        see('PAPER-REPLY'); assert note.exists() == (answer=='y')
        if note.exists(): assert note.read_text()=='fixture note'
    line('/exit'); until(lambda: b'Goodbye.' in raw,'Goodbye after /exit')
    assert proc.wait(timeout=5)==0
    if scenario != 'plain': assert s.transitions == (['h','l']*3 if scenario=='provider' else ['h','l'])
    else: assert not s.transitions
finally:
    if proc.poll() is None: proc.kill()
    proc.wait(); os.close(master)
`;

for (const mode of ['plain','paste','provider','deny','allow','acp']) {
  test('real PTY: '+mode, {skip:win && 'requires Unix openpty; pipe tests run on Windows'}, t => {
    const f = fixture(t);
    if (mode==='acp') installFakeAgent(f);
    const python = spawnSync('python3',['-I','-c','import sys; print(sys.executable)'],{encoding:'utf8',env:{PATH:process.env.PATH}});
    assert.ifError(python.error); assert.equal(python.status,0,python.stderr);
    const r = spawnSync(python.stdout.trim(),['-I','-c',terminalDriver,process.execPath,cli,mode],
      {cwd:f.cwd, env:f.env,encoding:'utf8',timeout:35_000});
    assert.ifError(r.error); assert.equal(r.signal,null); assert.equal(r.status,0,r.stderr);
  });
}

#!/usr/bin/env node
// ineed: your terminal, now autonomous.
// First open asks for provider setup. After that, just say what you want.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const [MAJOR] = process.versions.node.split('.').map(Number);
const args = process.argv.slice(2);

const { loadConfig } = await import('./config.js');
const { VERSION, bold, dim, red, green, yellow, cyan, box } = await import('./ui.js');

if (args[0] === '--version' || args[0] === '-v' || (args[0] === 'version' && args.length === 1)) {
  console.log(`ineed ${VERSION}`);
  process.exit(0);
}

if (args[0] === '--help' || args[0] === '-h' || (args[0] === 'help' && args.length === 1)) {
  console.log(`
${bold('ineed')} ${dim(`v${VERSION}`)} - your terminal, now autonomous

  ${green('ineed')}                        ${dim('open a session, then just talk to it')}
  ${green('ineed "bikin halaman login"')}  ${dim('do one task, then exit')}

  ${bold('Dari luar terminal')}
  ${green('ineed init')}                  ${dim('buat atau perbarui laporan AGENTS.md lokal')}
  ${green('ineed serve')}                 ${dim('HTTP API lokal untuk aplikasi (POST /task, GET /events)')}
  ${green('ineed telegram')}              ${dim('bot Telegram: kirim tugas dari chat')}

  ${bold('Pakai agen lain (tanpa API key)')}
  ${green('ineed acp')}                   ${dim('lihat agen ACP yang terpasang (Antigravity, OpenCode, Claude Code, ...)')}
  ${green('ineed acp opencode "tugas"')}  ${dim('jalankan tugas lewat agen itu, pakai login/plan miliknya')}

  ${bold('Setup')}
  ${green('ineed provider')}              ${dim('pick a provider by number, switch API/key, add providers')}
  ${green('ineed --reset')}               ${dim('HAPUS semua provider+key, lalu setup ulang')}

  ${bold('Lainnya')}
  ${green('ineed --help, -h')}            ${dim('lihat bantuan ini')}
  ${green('ineed --version, -v')}         ${dim('lihat versi')}

  ${dim('Di dalam sesi: /help buat daftar perintah.')}
  ${dim('Mengetik perintah tanpa slash juga bisa (contoh: provider, model, help, cls, keluar).')}
`);
  process.exit(0);
}

if (!(MAJOR >= 20)) {
  console.error(`ineed needs Node.js 20 or newer. You have ${process.versions.node}.`);
  console.error('Install a newer Node from https://nodejs.org and try again.');
  process.exit(1);
}

if (args.length === 1 && args[0] === 'init') {
  const { runInit } = await import('./init.js');
  try {
    const r = runInit(process.cwd());
    console.log(green(r.updated ? 'AGENTS.md updated.' : 'AGENTS.md created.'));
  } catch (err) {
    console.error(red(err.message));
    process.exit(1);
  }
  process.exit(0);
}

// unlock: store a developer keyword locally so gated security skills can be revealed
if (args[0] === 'unlock') {
  const readline = await import('node:readline');
  const { makeInput, dim, gray } = await import('./ui.js');
  const keywordDir = process.env.INEED_CONFIG_DIR || path.join(os.homedir(), '.ineedcodes');
  const keywordFile = path.join(keywordDir, 'keyword');
  const given = args[1];
  let keyword = '';
  if (given) {
    keyword = given.trim();
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = makeInput(rl);
    try {
      keyword = (await ask('Developer keyword: ', { secret: true })).trim();
    } catch {
      rl.close();
      console.error(yellow('Cancelled. Nothing was saved.'));
      console.error(dim('Run ') + bold('ineed unlock') + dim(' again whenever you are ready.'));
      process.exit(1);
    }
    rl.close();
  }
  if (!keyword) {
    console.error(red('No keyword given. Nothing saved.'));
    process.exit(1);
  }
  fs.mkdirSync(keywordDir, { recursive: true });
  fs.writeFileSync(keywordFile, keyword, { mode: 0o600 });
  try { fs.chmodSync(keywordFile, 0o600); } catch {}
  console.log(green('Developer keyword saved on this machine.'));
  console.log(dim('Saved to ' + keywordFile + ' (0600). Mention this keyword in a task (or /skills) to reveal gated security skills.'));
  console.log(dim('Without a keyword, gated skills stay hidden. Download them first with ') + bold('ineed skills-sync') + dim('.'));
  console.log(yellow('Use responsibly: only on systems you are authorized to test.'));
  process.exit(0);
}

// skills-sync: opt-in download of the optional security skills from the source
// repository. The npm package ships a clean core; the security pack is never auto-installed.
if (args[0] === 'skills-sync') {
  const { skillsSync } = await import('./skillssync.js');
  console.log(dim('Downloading skills from the source repository...'));
  const r = skillsSync();
  if (!r.ok) {
    console.error(red('skills-sync failed: ' + r.error));
    process.exit(1);
  }
  console.log(green(`Synced ${r.copied} skill(s) to ${r.dest}.`));
  console.log(dim('  from ' + r.repo + (r.commit ? ' @ ' + r.commit : '')));
  if (r.added?.length) console.log(dim('  added: ' + r.added.join(', ')));
  if (r.replaced?.length) console.log(yellow('  replaced existing: ' + r.replaced.join(', ')));
  console.log(dim('These skills stay hidden until you set a keyword with ') + bold('ineed unlock') + dim(' and mention it in a task.'));
  console.log(yellow('Optional and opt-in. Use responsibly: only on systems you are authorized to test.'));
  process.exit(0);
}

// remote control: the same task queue, reachable from an app (HTTP) or a chat
// (Telegram). Both run in the current folder with the saved provider and model
if (args[0] === 'serve' || args[0] === 'telegram') {
  const flag = (name, fallback = '') => {
    // both --port 8080 and --port=8080, since people type both
    const joined = args.find(a => a.startsWith('--' + name + '='));
    if (joined) return joined.slice(name.length + 3) || fallback;
    const i = args.indexOf('--' + name);
    return i > 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
  };
  const cfg = loadConfig();
  if (!cfg) {
    console.error(red('No provider configured yet. Run ') + bold('ineed') + red(' once to set it up.'));
    process.exit(1);
  }
  const cwd = path.resolve(flag('dir', process.cwd()));
  if (!fs.existsSync(cwd)) {
    console.error(red('No such folder: ' + cwd));
    process.exit(1);
  }
  const { createHost, startHttp, startTelegram } = await import('./serve.js');
  const host = createHost(cfg, { cwd });
  let service;
  const polling = new AbortController();
  let stopping = false;
  const stopOnSignal = () => {
    if (stopping) return;
    stopping = true;
    console.log(dim('\nStopping: waiting for the current task to end...'));
    polling.abort();
    host.stop().then(() => service?.close?.()).finally(() => {
      console.log(dim('Stopped.'));
      process.exit(0);
    });
  };
  process.on('SIGINT', stopOnSignal);
  process.on('SIGTERM', stopOnSignal);
  const who = cfg.provider ? cfg.provider + ' · ' + cfg.model : cfg.model;

  if (args[0] === 'serve') {
    const port = Number(flag('port', String(cfg.servePort || 7777))) || 7777;
    const token = flag('token', cfg.serveToken || process.env.INEED_SERVE_TOKEN || '');
    try {
      service = await startHttp(host, { port, token });
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        console.error(red('Port ' + port + ' is already in use.') + dim('  Try another one: ineed serve --port ' + (port + 1)));
      } else if (err?.code === 'EACCES') {
        console.error(red('Port ' + port + ' needs more permission than this user has.') + dim('  Try a port above 1024.'));
      } else {
        console.error(red('Could not start the server: ' + String(err?.message ?? err)));
      }
      process.exit(1);
    }
    console.log(green('ineed is listening on ') + bold('http://127.0.0.1:' + service.port));
    console.log(dim('  folder: ' + cwd + '   model: ' + who));
    console.log(dim('  an app sends work with POST /task {"text": "..."} and follows GET /events'));
    if (!token) console.log(yellow('  no token set: only this computer can reach it (127.0.0.1). Add --token to require one.'));
    await new Promise(() => {});
  }

  const token = flag('token', cfg.telegramToken || process.env.INEED_TELEGRAM_TOKEN || '');
  const chats = flag('chats', cfg.telegramChats || '').split(',').map(s => s.trim()).filter(Boolean);
  try {
    service = await startTelegram(host, { token, chats, signal: polling.signal });
  } catch (err) {
    if (stopping) await new Promise(() => {});
    console.error(red(err.message));
    console.error(dim('  Create a bot with @BotFather, then: ineed telegram --token <token>'));
    process.exit(1);
  }
  console.log(green('ineed is listening for Telegram messages'));
  console.log(dim('  folder: ' + cwd + '   model: ' + who));
  console.log(dim(chats.length ? '  chats allowed: ' + chats.join(', ') : '  every chat is refused until you add its id: --chats <id> (the bot replies with the id it saw)'));
  console.log(yellow('  messages can run commands or edit files if the saved permissions allow it. Keep it to chats you trust.'));
  await new Promise(() => {});
}

// ACP: borrow another agent (Antigravity, OpenCode, Goose, Claude Code, Codex)
// that is already signed in, so no API key is needed here. 'ineed acp' lists what
// this computer has; 'ineed acp <agent> "<task>"' runs one task; without a task
// it opens a chat that stays in one session.
if (args[0] === 'acp') {
  const { AGENTS, detect, findAgent, connect, describeUpdate, authKind, AUTH_REQUIRED } = await import('./acp.js');
  const list = detect();
  const agentArg = (args[1] ?? '').trim();
  if (!agentArg || agentArg === 'list') {
    console.log(bold('Agents ineed can drive') + dim('  no API key, the agent keeps its own sign-in'));
    for (const a of list) {
      console.log('  ' + (a.found ? green('✓') : dim('·')) + ' ' + bold(a.short.padEnd(5))
        + dim(a.id.padEnd(12)) + dim(a.found ? a.why : 'not installed'));
    }
    const first = list.find(a => a.found)?.short ?? 'oc';
    console.log('');
    console.log(dim('  one task: ') + green('ineed acp ' + first + ' "fix the failing tests"'));
    console.log(dim('  chat:     ') + green('ineed acp ' + first));
    if (!list.some(a => a.found)) console.log(dim('  Install one of these and sign in with its own command first, then run this again.'));
    process.exit(0);
  }
  const agent = findAgent(agentArg);
  if (!agent) {
    console.error(red('No agent named "' + agentArg + '".') + dim('  Known: ' + AGENTS.map(a => a.id).join(', ')));
    process.exit(1);
  }
  const cfg = loadConfig() ?? {};
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let here = list.find(a => a.id === agent.id);
  if (!here?.found) {
    console.error(red(agent.name + ' is not installed here') + dim(' (no "' + agent.commands.join('" or "') + '" command found).'));
    const command = agent.installCmd?.[process.platform === 'win32' ? 'win32' : 'posix'];
    if (!interactive || !command) {
      console.error(dim('  1. install: ') + agent.install);
      console.error(dim('  2. sign in once: ') + agent.login);
      console.error(dim('  3. run this again.'));
      process.exit(1);
    }
    // ask before touching the machine, and show the exact command first
    console.log(dim('  install: ') + command);
    const yes = (await (async () => {
      const { createInterface } = await import('node:readline');
      const { makeInput } = await import('./ui.js');
      const rl0 = createInterface({ input: process.stdin, output: process.stdout });
      const ask0 = makeInput(rl0);
      const a = await ask0(yellow('  Install it now? [y/N]'), { onEof: 'n' }).catch(() => 'n');
      rl0.close();
      return a;
    })()).trim().toLowerCase();
    if (!['y', 'yes', 'ya'].includes(yes)) {
      console.error(dim('  nothing installed. Later: ') + command);
      process.exit(1);
    }
    console.log(dim('  installing... this can take a minute'));
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(command, { shell: true, stdio: 'inherit' });
    if (run.status !== 0) {
      console.error(red('  the installer stopped with code ' + run.status + '.'));
      console.error(dim('  run it yourself, then try again: ') + command);
      process.exit(1);
    }
    here = detect().find(a => a.id === agent.id);
    if (!here?.found) {
      console.error(red('  installed, but "' + agent.commands[0] + '" is still not found.'));
      console.error(dim('  open a new terminal (PATH changes need one), then run this again.'));
      process.exit(1);
    }
    console.log(green('  installed.'));
    if (agent.login) console.log(dim('  sign in once with: ') + agent.login + dim('  (ineed asks too, if the agent does)'));
  }
  if (agent.personOnly && !interactive) {
    console.error(red('  ' + agent.name + ' only runs when you type in a terminal yourself, not from a script or a pipe.'));
    console.error(dim('  Google suspends accounts used through automation. Use another agent (for example opencode) for scripts.'));
    process.exit(1);
  }
  let rl = null, ask = null;
  const readline = await import('node:readline');
  const { makeInput } = await import('./ui.js');
  // the keyboard: closed while the agent's own sign-in screen needs it, then reopened
  const openInput = () => {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    ask = makeInput(rl);
    rl.on('SIGINT', () => cancelTurn());
  };
  const acpCwd = process.cwd();
  // same meaning as /config: allow for both edits and commands means no questions
  const autoAllow = cfg.permEdit === 'allow' && cfg.permShell === 'allow';
  let printed = '';
  const endLine = () => { if (printed && !printed.endsWith('\n')) process.stdout.write('\n'); printed = ''; };
  const onPermission = async params => {
    const options = params?.options ?? [];
    const once = options.find(o => o.kind === 'allow_once');
    const always = options.find(o => o.kind === 'allow_always');
    const reject = options.find(o => o.kind === 'reject_once');
    if (autoAllow) return once?.optionId ?? reject?.optionId ?? null;
    // nobody to ask (piped input): refuse rather than allow silently
    if (!ask) return reject?.optionId ?? null;
    endLine();
    const what = params?.toolCall?.title ?? params?.toolCall?.kind ?? 'a tool';
    const choices = [once && 'y = once', always && 'a = always', 'N = no'].filter(Boolean).join(', ');
    const reply = (await ask(yellow('  Allow: ' + what + '?') + dim(' [' + choices + ']'), { fresh: true, onEof: 'n' })).trim().toLowerCase();
    if (always && (reply === 'a' || reply === 'always' || reply === 'selalu')) return always.optionId;
    if (['y', 'yes', 'ya', 'iya'].includes(reply)) return once?.optionId ?? null;
    return reject?.optionId ?? null;
  };
  // a tool line must not spend the whole width on a path: drop this folder's
  // prefix, keep ~ short, and clamp to the terminal so nothing wraps
  const tidy = line => {
    const home = os.homedir();
    let text = String(line).split(acpCwd + path.sep).join('');
    if (home && home !== path.sep) text = text.split(home).join('~');
    const width = Math.max(20, (process.stdout.columns || 80) - 2);
    return text.length <= width ? text : text.slice(0, width - 1) + '…';
  };
  const onUpdate = update => {
    const d = describeUpdate(update);
    if (!d) return;
    if (d.stream) { process.stdout.write(d.text); printed += d.text; return; }
    endLine();
    console.log(dim(tidy(d.line)));
  };
  // shared by the one-shot fallback: the same rendering as the chat
  const streamHooks = {
    onDelta: t => { process.stdout.write(t); printed += t; },
    onAcpLine: line => { endLine(); console.log(dim(tidy(line))); },
    onPermission,
    onApprove: undefined,
    onFallback: (next, err) => {
      endLine();
      console.log(dim('  ' + (err ? 'that agent could not finish, trying ' + next : 'answered by ' + next)));
    }
  };
  const chooseAuth = async methods => {
    if (!ask) return null;
    console.log(yellow('  ' + agent.name + ' wants you to sign in first.'));
    methods.forEach((m, i) => console.log('  ' + bold(String(i + 1)) + '. ' + (m.name ?? m.id) + (m.description ? dim('  ' + m.description) : '')
      + (authKind(m) === 'terminal' ? dim('  (runs: ' + [here.command, ...agent.args, ...(m.args ?? [])].join(' ') + ')') : '')));
    const reply = (await ask(dim('  Pick a number to sign in, or Enter to stop:'))).trim();
    return methods[Number(reply) - 1] ?? null;
  };
  // --model and --mode pick from what the agent offers; everything else is the task
  const words = [];
  let modelArg = null;
  let modeArg = null;
  for (let i = 2; i < args.length; i++) {
    const word = args[i];
    if (word === '-m' || word === '--model') { modelArg = args[++i] ?? ''; continue; }
    if (word === '--mode') { modeArg = args[++i] ?? ''; continue; }
    words.push(word);
  }
  const oneShot = words.join(' ').trim();
  let session = null;
  let busy = false;
  const cancelTurn = () => {
    if (busy && session) { session.agent.cancel(); console.log(dim('\n  stopping...')); return; }
    session?.agent.stop();
    process.exit(130);
  };
  if (interactive) openInput();
  process.on('SIGINT', cancelTurn);
  const aroundLogin = async login => {
    rl?.close();
    try { return await login(); } finally { if (interactive) openInput(); }
  };
  // the agent decides what can change; ineed only shows and sets what it offers
  const optionOf = category => (session?.agent.configOptions ?? []).find(o => o.category === category || o.id === category);
  const optionName = value => {
    for (const o of session.agent.configOptions ?? []) {
      const hit = (o.options ?? []).find(x => x.value === value);
      if (hit) return hit.name ?? hit.value;
    }
    return value;
  };
  const showOption = option => {
    if (!option) { console.log(dim('  this agent does not offer ' + (option === undefined ? 'that' : 'it'))); return; }
    console.log(dim('  ' + option.name.toLowerCase() + ':'));
    (option.options ?? []).forEach((o, i) => {
      const current = o.value === option.currentValue;
      console.log('  ' + (current ? green('●') : dim('○')) + ' ' + bold(String(i + 1).padStart(2)) + '. ' + (current ? bold(o.name ?? o.value) : (o.name ?? o.value)));
    });
  };
  // a number, an exact value or name, or a unique part of one
  const chooseOption = async (option, want) => {
    if (!option) return console.log(yellow('  this agent does not offer that'));
    if (!want) return showOption(option);
    const lower = want.toLowerCase();
    const list = option.options ?? [];
    const hit = list[Number(want) - 1] && String(Number(want)) === want
      ? list[Number(want) - 1]
      : list.find(o => o.value === want)
        ?? list.find(o => String(o.name ?? '').toLowerCase() === lower)
        ?? list.filter(o => String(o.name ?? '').toLowerCase().includes(lower) || o.value.toLowerCase().includes(lower))[0];
    if (!hit) return console.log(yellow('  no ' + option.name.toLowerCase() + ' called ' + want) + dim('  try /' + option.category));
    try {
      await session.agent.setConfig(option.id, hit.value);
      console.log(dim('  ' + option.name.toLowerCase() + ': ') + bold(hit.name ?? hit.value));
    } catch (err) {
      console.log(red('  could not change it: ' + String(err?.message ?? err)));
    }
  };
  const send = async text => {
    printed = '';
    busy = true;
    try {
      const r = await session.agent.prompt(text);
      endLine();
      const why = r?.stopReason ?? 'end_turn';
      if (why === 'cancelled') console.log(dim('  stopped.'));
      else if (why === 'max_tokens' || why === 'max_turn_requests') console.log(yellow('  The agent hit its limit (' + why + ') before finishing.'));
      else if (why === 'refusal') console.log(yellow('  The agent refused this task.'));
    } finally { busy = false; }
  };
  try {
    session = await connect({ command: here.command, args: agent.args, cwd: acpCwd, onUpdate, onPermission, chooseAuth, aroundLogin, terminalAuth: interactive && process.platform !== 'win32' });
    if (modelArg) await chooseOption(optionOf('model'), modelArg);
    if (modeArg) await chooseOption(optionOf('mode'), modeArg);
    if (oneShot) {
      // one task: if this agent cannot finish it, the next installed agent tries,
      // so a broken agent never means a lost task
      const { acpTurn } = await import('./acpsession.js');
      const chosen = optionOf('model')?.currentValue ?? '';
      if (chosen) await acpTurn({ model: agent.short + ':' + chosen, text: oneShot, cwd: acpCwd, hooks: streamHooks });
      else await send(oneShot);
      endLine();
    } else if (!ask) {
      console.error(red('  Give a task: ') + 'ineed acp ' + agent.id + ' "<task>"' + dim('  (chat needs a terminal)'));
      process.exitCode = 1;
    } else {
      console.log(dim('  /model  /mode  /exit'));
      for (;;) {
        let text;
        try { text = (await ask(dim(agent.short + ' ›'), { onEof: '/exit' })).trim(); } catch { text = '/exit'; }
        if (!text) continue;
        const [command, ...rest] = text.split(/\s+/);
        if (['/exit', '/quit', 'exit', 'quit', 'keluar'].includes(text.toLowerCase())) break;
        if (command === '/model' || command === '/mode' || command === '/thinking') {
          const category = command === '/model' ? 'model' : command === '/mode' ? 'mode' : 'thought_level';
          await chooseOption(optionOf(category), rest.join(' ').trim());
          continue;
        }
        await send(text);
      }
    }
  } catch (err) {
    endLine();
    console.error(red('  ' + String(err?.message ?? err)));
    if (err?.code === AUTH_REQUIRED) console.error(dim('  Sign in once with: ') + agent.login + dim(', then run this again.'));
    process.exitCode = 1;
  } finally {
    session?.agent.stop();
    rl?.close();
  }
  process.exit(process.exitCode ?? 0);
}

// a gateway that lists several upstreams is shown to the user as one namespace
const aliasNote = alias => (alias ? '  (all models shown as ' + alias + '/*)' : '');

// provider: manage saved providers (any OpenAI-compatible API). Bare
// `ineed provider` is a numbered menu for beginners; `use <name>` also repairs
// the model by pulling the live list from the provider that was picked.
if (args[0] === 'provider') {
  const { normalize, addProvider, removeProvider, providerNames } = await import('./config.js');
  const { switchProviderLive } = await import('./switch.js');
  const cfg = loadConfig() ?? normalize({});
  const names = providerNames(cfg);
  const sub = (args[1] ?? '').trim();
  // `switchName` is set by the numbered menu, so the flow below never depends on
  // rewriting args (the subcommand was already resolved above)
  let switchName = null;

  if (!sub || sub === 'list') {
    if (!names.length) {
      console.log(yellow('No providers saved yet.'));
      console.log(dim('  Add one:  ') + bold('ineed provider add <name>') + dim('   (or just run ineed for first-time setup)'));
      process.exit(0);
    }
    console.log(bold('Providers'));
    names.forEach((n, i) => {
      const p = cfg.providers[n];
      console.log('  ' + (n === cfg.provider ? green('*') : ' ') + ' ' + dim(String(i + 1) + '. ') + bold(n)
        + dim('  ' + p.baseUrl + '  model: ' + (p.model || '(none)') + aliasNote(p.modelAlias)));
    });
    // interactive only on a real terminal, so scripts and pipes keep working
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const readline0 = await import('node:readline');
      const { makeInput } = await import('./ui.js');
      const rl0 = readline0.createInterface({ input: process.stdin, output: process.stdout });
      const ask0 = makeInput(rl0);
      const answer = (await ask0('\nPick a provider (number or name, Enter to quit): ')).trim();
      rl0.close();
      if (!answer) process.exit(0);
      const pick = /^\d+$/.test(answer) ? names[Number(answer) - 1] : answer;
      if (!pick || !cfg.providers[pick]) {
        console.error(red('No such provider.') + dim('  choices: ' + names.join(', ')));
        process.exit(1);
      }
      switchName = pick;
    } else {
      console.log(dim('\n  switch: ineed provider use <name>   add: ineed provider add <name>   remove: ineed provider remove <name>'));
      process.exit(0);
    }
  }

  if (sub === 'use' || switchName) {
    const raw = switchName ?? (args[2] ?? '').trim();
    const name = /^\d+$/.test(raw) ? names[Number(raw) - 1] : raw;
    const r = await switchProviderLive(cfg, name ?? '');
    if (!r.ok) { console.error(red(r.error)); process.exit(1); }
    console.log(green('Provider: ' + r.cfg.provider) + dim('  ' + r.cfg.baseUrl + '  model: ' + r.cfg.model + aliasNote(r.cfg.modelAlias)));
    if (r.modelChanged) {
      console.log(dim('  old model is not in that catalog, now using: ') + r.model);
    }
    if (r.fetchError) {
      console.log(yellow('  Could not fetch the model list: ' + r.fetchError));
      console.log(dim('  try again: ineed provider use ' + r.cfg.provider));
    }
    process.exit(0);
  }

  if (sub === 'add') {
    const name = (args[2] ?? '').trim();
    if (!name) { console.error(red('Usage: ineed provider add <name>')); process.exit(1); }
    if (cfg.providers?.[name]) console.log(yellow('  "' + name + '" already exists: its key and model will be replaced.'));
    const readline = await import('node:readline');
    const { makeInput } = await import('./ui.js');
    const { wizard } = await import('./wizard.js');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = makeInput(rl);
    try {
      const prof = await wizard(ask, { fromCommand: true, save: false });
      rl.close();
      const next = addProvider(cfg, name, prof);
      if (!next) { console.error(red('Could not save that provider.')); process.exit(1); }
      console.log(green('Provider "' + name + '" saved and active.') + dim('  ' + next.baseUrl + '  model: ' + next.model + aliasNote(next.modelAlias)));
    } catch {
      rl.close();
      console.error(red('Aborted. Nothing saved.'));
      process.exit(1);
    }
    process.exit(0);
  }

  if (sub === 'remove') {
    const name = (args[2] ?? '').trim();
    if (cfg.providers?.[name] && process.stdin.isTTY) {
      const { makeInput: mi } = await import('./ui.js');
      const rlx = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout });
      const a = (await mi(rlx)(`  remove provider "${name}" and its key? [y/N] `)).trim().toLowerCase();
      rlx.close();
      if (a !== 'y' && a !== 'yes') { console.log(dim('Cancelled.')); process.exit(0); }
    }
    const next = removeProvider(cfg, name);
    if (!next) { console.error(red('No provider named ' + (name || '(empty)') + '.')); process.exit(1); }
    console.log(green('Removed "' + name + '".') + (next.provider ? dim(' Active: ' + next.provider) : dim(' No providers left.')));
    process.exit(0);
  }

  console.error(red('Usage: ineed provider [list | use <name> | add <name> | remove <name>]'));
  process.exit(1);
}

// internal: one-shot worker. Spawned by the branch below, never run by users.
if (args[0] === '--child') {
  const task = args.slice(1).join(' ');
  const { runObjective } = await import('./agent.js');
  const cfg = loadConfig();
  if (!cfg) {
    console.error(red('No provider configured. Run ') + bold('ineed') + red(' first to set one up.'));
    process.exit(1);
  }
  try {
    // Permission handling in one-shot mode: with a real terminal the user is
    // asked (y / a = allow for this whole run / s = save / n). Without a
    // terminal (CI, pipes) there is nobody to ask, so it runs unattended and says
    // so out loud instead of silently allowing everything.
    const canAsk = process.stdin.isTTY && process.stdout.isTTY;
    const approved = new Set();
    if (!canAsk) {
      console.log(yellow('  No terminal: file edits and shell commands run without asking (this is the CI behavior).'));
      console.log(dim('  Run ineed in a terminal if you want to approve each step.'));
    }
    const { makeInput } = await import('./ui.js');
    const { createInterface } = await import('node:readline');
    const rl = canAsk ? createInterface({ input: process.stdin, output: process.stdout }) : null;
    const ask = rl && makeInput(rl, () => {});
    let interrupted = null;
    let lastProgressAt = 0;
    let runCtl = null;   // Ctrl+C has to reach the running task, not just the print
    let sigints = 0;
    const onInterrupt = () => {
      sigints++;
      // the terminal sends one, the parent forwards another: only the third is
      // a real "I do not care about the report", the second must still print it
      if (sigints >= 3) { console.log(''); process.exit(2); }
      if (interrupted) return;
      interrupted = 2;
      if (runCtl) { try { runCtl.abort('user'); } catch {} }
      console.log('\n' + yellow('Stopping...') + dim(' (report below)'));
    };
    process.on('SIGINT', onInterrupt);
    rl?.on('SIGINT', onInterrupt);
    const res = await runObjective(cfg, task, process.cwd(), [], {
      onTodos: list => {
        const mark = s => s === 'completed' ? green('✔') : s === 'in_progress' ? cyan('▸') : dim('○');
        console.log(box([bold('To-do'), ...list.map(t => '  ' + mark(t.status) + ' ' + t.content)]));
      },
      onWorkProgress: (line, ms) => {
        const secs = Math.round((ms ?? 0) / 1000);
        if (secs - lastProgressAt < 10) return;
        lastProgressAt = secs;
        console.log(dim(`    still running (${secs}s): ${(line || 'no output yet').slice(0, 60)}`));
      },
      onWorkStart: label => console.log(dim('  ' + label)),
      onResult: (out, name) => {
        if (process.env.INEED_QUIET) return;
        const first = String(out ?? '').split('\n')[0].slice(0, 90);
        if (first) console.log(dim('  · ' + name + ': ' + first));
      },
      onNote: n => console.log(dim('  ' + n)),
      onRunStart: c => { runCtl = c; },
      onRunEnd: () => { runCtl = null; },
      approved,
      onApprove: async (cat, name, input) => {
        if (!canAsk) return true;
        const a = (await ask(`  allow ${name}${input?.command ? ': ' + String(input.command).slice(0, 90) : input?.path ? ': ' + input.path : ''}? [y] once (Enter) · [a] allow all this run · [n] no: `, { fresh: true, onEof: 'n' })).trim().toLowerCase();
        if (a === 'a' || a === 'all' || a === 'semua') { approved.add(cat); return 'always'; }
        if (a === '' || a === 'y' || a === 'yes' || a === 'ya') return true;
        return false;
      }
    });
    try { rl?.close(); } catch {}
    if (res.aborted) {
      console.log('\n' + yellow('Stopped.') + dim(' The task did not finish. What got done before the stop:'));
      if (res.changed?.length) console.log('  ' + dim('files touched: ') + res.changed.join(', '));
      if (res.ran?.length) console.log('  ' + dim('commands run: ' + res.ran.length + ' (last: ' + res.ran[res.ran.length - 1] + ')'));
      if (!res.changed?.length && !res.ran?.length) console.log('  ' + dim('nothing was written or run'));
      console.log('  ' + dim('Re-run the same command to continue.'));
      process.exit(2);
    }
    console.log('\n' + bold(green('Done')) + (res.changed?.length ? dim('  changed: ' + res.changed.join(', ')) : ''));
    if (res.answer) console.log('  ' + res.answer.split('\n').slice(0, 14).join('\n  '));
    process.exit(0);
  } catch (err) {
    console.error(red('Error: ' + err.message));
    if (err.partial?.changed?.length) console.error(dim('  files already changed: ' + err.partial.changed.join(', ')));
    if (err.partial?.ran?.length) console.error(dim('  commands already run: ' + err.partial.ran.length + ' (last: ' + err.partial.ran[err.partial.ran.length - 1] + ')'));
    if (/\/etc\/|\.ssh|\.env/.test(err.message)) console.error(dim('  (paths like /etc, .ssh, .env stay blocked on purpose)'));
    process.exit(1);
  }
}

// one-shot task: keep this process alive as the parent, run the worker as a child.
// --reset/--resume/-r are interactive flags and must not be treated as an objective.
if (args.length > 0 && !['--reset', '--resume', '-r'].includes(args[0])) {
  // a mistyped flag must never turn into a paid task with a strange objective
  if (args[0].startsWith('-')) {
    console.error(red('Unknown option: ' + args[0]));
    console.error(dim('  available: --help, --version, --reset, --resume'));
    console.error(dim('  to run a task, drop the dashes: ineed "create hello.txt"'));
    process.exit(1);
  }
  const { fileURLToPath } = await import('node:url');
  console.log(dim('Working... (Ctrl+C to stop)'));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', ...args], { stdio: 'inherit' });
  // Ctrl+C in the parent reaches the worker too, so the task can report what it
  // managed to do instead of both processes dying mid-write
  process.on('SIGINT', () => {
    // on Windows the console already delivers Ctrl+C to the child, and
    // kill('SIGINT') would end it at once, before it prints what got done
    if (process.platform === 'win32') return;
    try { child.kill('SIGINT'); } catch {}
  });
  process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch {} });
  child.on('exit', code => process.exit(code ?? 1));
} else {
  // interactive session or setup
  const readline = await import('node:readline');
  const { makeInput } = await import('./ui.js');
  const { wizard } = await import('./wizard.js');
  const { clearConfig } = await import('./config.js');

  if (args[0] === '--reset') {
    // this wipes every saved provider and API key, so ask first
    const { CONFIG_FILE } = await import('./config.js');
    if (fs.existsSync(CONFIG_FILE)) {
      const rl0 = readline.createInterface({ input: process.stdin, output: process.stdout });
      const ask0 = makeInput(rl0);
      const a = (await ask0('\nERASE every saved provider and API key? [y/N] ')).trim().toLowerCase();
      rl0.close();
      if (a !== 'y' && a !== 'yes') {
        console.log(dim('Cancelled. Nothing was deleted.'));
        process.exit(0);
      }
    }
    clearConfig();
    console.log(dim('Setup cleared. Let\'s set it up again.'));
  }

  let cfg = loadConfig();
  const fresh = !cfg;
  if (!cfg) {
    if (!process.stdin.isTTY) {
      // no terminal to type into: say what is happening, and let the wizard
      // abort cleanly on EOF instead of hanging on a hidden prompt
      console.log(dim('No terminal detected: the setup questions below need a terminal, so this will stop.'));
      console.log(dim('Run ineed in a normal terminal, or set INEED_BASE_URL, INEED_API_KEY and INEED_MODEL for a headless run.'));
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = makeInput(rl);
    try {
      cfg = await wizard(ask);
    } catch (err) {
      if (err.aborted) {
        console.log(yellow('\nSetup cancelled - nothing was saved.'));
        console.log(dim('Run ') + bold('ineed') + dim(' again whenever you are ready. This asks only once.'));
        process.exit(1);
      }
      throw err;
    }
    rl.close();
  }
  const { startSession } = await import('./session.js');
  const wasFresh = fresh || process.env.INEED_FRESH === '1';
  let resumeHistory = null;
  let resumeId = null;
  if (args[0] === '--resume' || args[0] === '-r') {
    const { listSessions } = await import('./sessions.js');
    const latest = listSessions()[0];
    if (latest?.history?.length) {
      resumeHistory = latest.history;
      resumeId = latest.id ?? null;
      console.log(dim(`Resuming ${Math.floor(latest.history.length / 2)} turns.`));
    }
    else console.log(dim('No saved session found. Starting fresh.'));
  }
  await startSession(cfg, { fresh: wasFresh, resume: resumeHistory, resumeId });
}

// session.js: interactive chat TUI. Flat terminal-native layout: scrolling
// conversation, inline tool/agent activity, live working line, borderless
// composer, and a compact bottom bar (model / reasoning / working directory).
// Falls back to a plain REPL (same commands) when stdout is not a TTY, so tests and pipes keep working.

import { isAllowed, permissionKeys, setPermissions } from './permissions.js';
import * as readline from 'node:readline';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { normalize, saveConfig, addProvider, removeProvider, providerNames } from './config.js';
import { switchProviderLive, isUnreachable, usesBuiltinGateway, recoveryPrompt } from './switch.js';
import { runObjective, pushTurn, MAX_STEPS } from './agent.js';
import { fetchModels, filterModels } from './provider.js';
import { makeInput, bold, dim, red, green, yellow, cyan, gray, trunc, BANNER, logo, startSpinner, VERSION, userBlock, T, setTheme, getTheme, themeNames, bgOn, fgOn, fgOff, resetOff, screen, visLen, cpWidth } from './ui.js';
import { wizard, confirmReset, setupAnswer } from './wizard.js';
import { canPickInteractive, pickInteractive } from './picker.js';
import { getMemoryProvider, ICMAdapter } from './memory.js';
import { saveSession, listSessions, loadSession } from './sessions.js';
import * as boost from './boost.js';
import { spawnSync } from 'node:child_process';
import { mcpConfigured } from './mcp.js';
import { listSkills, findSkill, devKeyword } from './skills.js';
import { runInit } from './init.js';
import { acpRoute, acpModels, acpTurn, closeAcp, resetAgents } from './acpsession.js';

function currentBranch(cwd) {
  const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

const plain = s => String(s).replace(/\x1b\[[0-9;]*m/g, '');

const ESC_RE = /^\x1b\[[0-9;?]*[a-zA-Z]/;

// ANSI-aware truncation for painted single lines: escapes carry zero width,
// '...' is part of the n budget, and any open color is closed before the cut
const ansiTrunc = (s, n) => {
  if (visLen(s) <= n) return s;
  const budget = Math.max(0, n - 3);
  let vis = 0, i = 0, out = '';
  while (i < s.length) {
    if (s[i] === '\x1b') {
      // copy whole escape sequences verbatim so the cut never splits one
      const m = ESC_RE.exec(s.slice(i));
      if (m) { out += m[0]; i += m[0].length; continue; }
      i++;
      continue;
    }
    const c = s.codePointAt(i);
    const cw = cpWidth(c);
    if (vis + cw > budget) {
      if (out.includes('\x1b[')) out += '\x1b[0m';   // keep colors from leaking
      return out + '...';
    }
    out += String.fromCodePoint(c);
    vis += cw;
    i += c > 0xffff ? 2 : 1;
  }
  return out;
};

// like ansiTrunc but pads the visible part up to exactly n columns
const ansiPad = (s, n) => {
  let vis = 0, i = 0, out = '';
  while (i < s.length) {
    if (s[i] === '\x1b') {
      const m = ESC_RE.exec(s.slice(i));
      if (m) { out += m[0]; i += m[0].length; continue; }
      i++;
      continue;
    }
    out += s[i];
    vis++;
    i++;
  }
  return out + ' '.repeat(Math.max(0, n - vis));
};

// /home/user/ineedcodes -> ~/ineedcodes (only when actually inside the home dir)
function shortPath(p) {
  const home = os.homedir();
  const s = String(p ?? '');
  if (s === home) return '~';
  if (s.startsWith(home + path.sep)) return '~' + s.slice(home.length);
  return s;
}

// truncate in the middle: long paths and model names must not destroy the layout
function truncMid(s, n) {
  const t = String(s ?? '');
  if (t.length <= n) return t;
  if (n <= 3) return t.slice(0, n);
  const half = Math.floor((n - 3) / 2);
  return t.slice(0, half) + '...' + t.slice(t.length - (n - 3 - half));
}

// 'openai/glm-5.3-flash' -> 'glm-5.3-flash' tail for the bottom bar
function modelTail(model) {
  const s = String(model ?? '');
  return s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
}

// Human phrase for a tool call. Returns [verb, argument, isCommand].
function toolLabel(name, input = {}) {
  const p = v => String(v ?? '');
  switch (name) {
    case 'read_file': return ['Reading', p(input.path)];
    case 'read_file_range': return ['Reading', p(input.path)];
    case 'list_files': return ['Listing', p(input.path) || '.'];
    case 'search_text': return ['Searching', `"${trunc(p(input.pattern), 40)}"`];
    case 'write_file': return ['Writing', p(input.path)];
    case 'edit_file': return ['Editing', p(input.path)];
    case 'delete_file': return ['Deleting', p(input.path)];
    case 'copy_file': return ['Copying', `${p(input.path)} -> ${p(input.to)}`];
    case 'move_file': return ['Moving', `${p(input.path)} -> ${p(input.to)}`];
    case 'shell': return ['Running', trunc(p(input.command), 70), true];
    case 'fetch_url': return ['Fetching', trunc(p(input.url), 60)];
    case 'web_search': return ['Searching web', `"${trunc(p(input.query), 40)}"`];
    case 'todo': return ['Updating', 'checklist'];
    case 'git_status': return ['Checking', 'git status'];
    case 'git_diff': return ['Checking', 'git diff'];
    case 'git_log': return ['Checking', 'git log'];
    case 'git_branch': return ['Listing', 'branches'];
    case 'git_add': return ['Staging', p(input.paths) || '.'];
    case 'git_commit': return ['Committing', trunc(p(input.message), 50)];
    case 'git_restore': return ['Restoring', p(input.path) || '.'];
    case 'process_start': return ['Starting', `${p(input.name)}: ${trunc(p(input.command), 50)}`, true];
    case 'process_output': return ['Reading log', p(input.name)];
    case 'process_stop': return ['Stopping', p(input.name)];
    case 'process_status': return ['Checking', 'background processes'];
    default: return [name, trunc(p(input.command ?? input.path ?? input.url ?? input.query ?? input.objective ?? ''), 50)];
  }
}

// inline tool activity: `• Reading src/auth.ts`
function fmtToolLine(name, input) {
  const [verb, arg, isCmd] = toolLabel(name, input);
  const head = '  ' + T.tool(`• ${verb}${arg ? ' ' : ''}`);
  if (!arg) return head;
  return head + (isCmd ? T.command(arg) : T.path(arg));
}

// real result right below the call that produced it: `✓ exit 0` plus indented
// stdout/stderr for commands, or a one-line summary for every other tool.
export function fmtResultLine(toolName, out) {
  const s = String(out ?? '').replace(/\s+$/, '');
  const cols = process.stdout.columns || 80;
  const w = Math.max(20, cols - 8);
  const bad = /^(Error|Refused|Denied)/i.test(s.trim());
  // a command that failed is a failure, whatever the text says: nonzero exit,
  // a timeout, a killed process, or no exit code at all
  const firstLine = s.split('\n')[0] ?? '';
  const exitCode = /^exit code:\s*(.+)$/.exec(firstLine)?.[1]?.trim() ?? '';
  const exitBad = Boolean(exitCode) && exitCode !== '0';
  const mark = bad || exitBad ? T.error('✗') : T.success('✓');
  if (toolName === 'shell' || toolName === 'process_output') {
    const rows = s.split('\n');
    const head = rows.shift() ?? '';
    const code = /^exit code:\s*(.+)$/.exec(head);
    const headLine = code
      ? mark + T.muted(` exit ${code[1]}`)
      : mark + (head ? ' ' + T.muted(trunc(head, w)) : '');
    const rest = rows.map(l => l.trim()).filter(Boolean);
    const shown = rest.slice(0, 8).map(l => '    ' + T.muted(trunc(l, w)));
    if (rest.length > 8) shown.push(T.muted('    ... +' + (rest.length - 8) + ' more lines'));
    return ['  ' + headLine, ...shown].join('\n');
  }
  const first = s.split('\n')[0] ?? '';
  if (!first) return '  ' + mark;
  return '  ' + mark + ' ' + T.muted(trunc(first, Math.max(20, cols - 6)));
}

// 'openai/glm-5.3-flash' -> 'GLM 5.3 Flash' (compact label for the composer corner)
function prettyModel(model) {
  const route = acpRoute(model);
  if (route) {
    const name = route.model.split(/[-_]/).filter(Boolean)
      .map(w => (/^[a-z]{1,3}$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(' ');
    return route.agent.short + ' · ' + name;
  }
  const tail = String(model || '').split('/').pop();
  return tail
    .split(/[-_]/)
    .filter(Boolean)
    .map(w => (/^[a-z]{1,3}$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

// Context compaction (master prompt #32): when the saved conversation grows past the
// cap, summarize the oldest half into a factual checkpoint and drop the raw turns.
const COMPACT_CHARS = 24_000;
function routeId(cfg) {
  const agent = acpRoute(cfg.model);
  const identity = agent ? ['acp', agent.agent.id, agent.model] : ['api', cfg.provider, cfg.baseUrl];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
async function compactHistory(cfg, history, hooks = {}) {
  const size = history.reduce((n, m) => n + (m.content?.length ?? 0) + 24, 0);
  if ((!hooks.force && size < COMPACT_CHARS) || history.length < 6) return history;
  if (hooks.signal?.aborted) return history;
  const cut = Math.floor(history.length / 2);
  const old = history.slice(0, cut);
  const rest = history.slice(cut);
  const digest = old.map(m => `${m.role}: ${String(m.content ?? '').replaceAll('\n', ' ').slice(0, 160)}`).join('\n');
  if (acpRoute(cfg.model)) return [{ role: 'user', content: '[local checkpoint]\n' + digest.slice(0, 1200) }, ...rest];
  try {
    const { chat } = await import('./provider.js');
    const msg = await chat({ ...cfg, reasoning: 'low' }, [
      { role: 'user', content: `Summarize this conversation into a factual checkpoint: goals, decisions, files touched, unresolved work. Max 12 lines. No prose flourish.\n---\n${digest.slice(0, 10_000)}` }
    ], undefined, hooks.signal);
    const summary = String(msg.content ?? '').trim();
    if (summary.length > 20) {
      hooks.onNote?.(`compacted ${cut} turns into a checkpoint (${(size / 1000).toFixed(0)}k -> ${((summary.length + rest.reduce((n, m) => n + (m.content?.length ?? 0) + 24, 0)) / 1000).toFixed(0)}k chars)`);
      return [{ role: 'user', content: '[conversation checkpoint] ' + summary }, { role: 'assistant', content: 'Checkpoint noted. Continuing from there.' }, ...rest];
    }
  } catch {}
  // the summariser is unavailable or its reply was too short: cutting the history
  // to ten turns here was then written over the saved session, wiping it silently
  return history;
}

function wrapLines(text, width) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    let line = raw;
    if (line === '') { out.push(''); continue; }
    while (visLen(line) > width) {
      let vis = 0, i = 0;
      while (i < line.length && vis < width) {
        if (line[i] === '\x1b') {
          // whole sequences (CSI and friends) carry zero width; anything else
          // is copied through and never counted
          const m = ESC_RE.exec(line.slice(i));
          if (m) i += m[0].length;
          else i++;
          continue;
        }
        const c = line.codePointAt(i);
        const cw = cpWidth(c);
        if (vis + cw > width) break;   // wide char does not fit: wrap first
        vis += cw;
        i += c > 0xffff ? 2 : 1;
      }
      // trailing escapes belong to the visible cut (colors stay balanced)
      let end = i;
      let m;
      while ((m = ESC_RE.exec(line.slice(end))) && m.index === 0) end += m[0].length;
      out.push(line.slice(0, end));
      line = line.slice(i);
    }
    out.push(line);
  }
  return out;
}

// plain-text wrap for the composer (typed input carries no ANSI)
function wrapPlain(t, width) {
  const out = [];
  for (const raw of String(t).split('\n')) {
    if (raw === '') { out.push(''); continue; }
    // by display width, not by code units: a wide glyph takes two columns and
    // slicing by count pushed the row past the terminal and over the status bar
    let line = '';
    let used = 0;
    for (const ch of raw) {
      // cpWidth takes a code point, not a string: passing a string counted every
      // glyph as one column, so a line of CJK overflowed the composer
      const w = cpWidth(ch.codePointAt(0)) || 0;
      if (used + w > width && line) { out.push(line); line = ''; used = 0; }
      line += ch;
      used += w;
    }
    out.push(line);
  }
  return out;
}

export async function startSession(cfg, { fresh = false, resume = null, resumeId = null, resumeRoute = null } = {}) {
  const state = normalize(cfg);
  setTheme(state.theme);   // theme tokens color the whole TUI from the first paint
  let history = resume?.length ? [...resume] : [];
  let historyRoute = resume?.length ? resumeRoute : routeId(state);
  let busy = false;
  let activeRun = null;
  let mode = state.mode;
  let lastSigint = 0;
  let closed = false;
  const approved = new Set(); // session-wide "always allow" grants
  const effective = cat => isAllowed(state, approved, cat) ? 'allow' : 'ask';
  const pendingLines = [];
  const steerQueue = [];      // notes typed while a task runs, injected mid-task

  // Full-screen TUI: great in ANSI terminals (Linux/macOS/Windows Terminal), but
  // legacy Windows consoles garble alt-screen sequences. On win32 the TUI turns on
  // when any ANSI-capable host is detected: Windows Terminal (WT_SESSION /
  // WT_PROFILE_ID), ConEmu, mintty/Git Bash (TERM_PROGRAM=mintty), VS Code, or a
  // modern ConPTY host. Modern PowerShell / pwsh reports PowerShell* in TERM and
  // its conhost does translate VT sequences (VirtualTerminalLevel), so it counts
  // too. Force with config "tui": true, disable with "tui": false.
  const noColor = process.env.NO_COLOR && process.env.NO_COLOR !== '0';
  const term = String(process.env.TERM ?? '');
  const windowsAnsi = !!(process.env.WT_SESSION || process.env.WT_PROFILE_ID
    || process.env.ConEmuANSI === 'ON'
    || process.env.TERM_PROGRAM          // vscode, mintty, wezterm, ...
    || /^xterm|powerShell|pwsh/i.test(term)
    || process.env.ANSICON);
  // legacy Windows console (conhost, raster/Consolas fonts): several symbols
  // render as empty boxes there, so plain output swaps them for ASCII
  const legacyConsole = process.env.INEED_LEGACY_CONSOLE === '1' || (process.platform === 'win32' && !windowsAnsi && Boolean(process.stdout.isTTY));
  const GLYPHS = [['❯', '>'], ['✓', '+'], ['✗', 'x'], ['⚠', '!'], ['◇', '*'], ['↳', '->'], ['■', '#'], ['▸', '>'], ['○', 'o'], ['…', '...'], ['⎿', '|']];
  const safeGlyphs = s => (legacyConsole && typeof s === 'string' ? GLYPHS.reduce((t, [a, b]) => t.split(a).join(b), s) : s);
  const TUI = process.stdout.isTTY && process.stdin.isTTY && !noColor
    && (state.tui === true || (state.tui === null && (process.platform !== 'win32' || windowsAnsi)));
  const workerWork = new Map();   // worker id -> what it is doing right now
  let lastProgressAt = 0;        // plain-mode progress throttle
  let activeOp = null;   // in-flight /model or /compact, so Ctrl+C can cancel it
  // a resumed conversation keeps its identity, so saving it again updates the same
  // file instead of writing a second copy next to it
  let sessionId = resumeId ?? null;
  let lastAnswer = '';   // the newest answer, so /copy has something to hand back
  let lastBoost = null;
  let usage = { input: 0, output: 0 };
  // cost visibility: people cannot budget what they cannot see. Tokens are
  // counted per task and for the whole session (price depends on the provider)
  let sessionTokens = 0;
  let taskTokens = 0;
  // token terakhir yang sudah dihitung untuk task berjalan: harus di scope yang
  // sama dengan hooksForRun, kalau tidak onUsage melempar ReferenceError
  let taskSeen = 0;
  const kfmt = n => n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  var tuiReady = false;
  let spinnerFrame = null;   // current frame of the live working-line spinner
  let spinnerText = null;    // label shown on the live working line
  let workTick = null;       // working-line interval
  let working = false;       // live "Working" status line visible?
  let runStartedAt = 0;
  let lastToolName = null;   // most recent tool call, so its result renders below it

  // ONE readline, ONE dispatcher. Mouse wheel sequences are decoded in the
  // keypress handler below (they arrive as keypress with key.sequence).
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let handleRef = null;
  // Piped input arrives in one burst, so a slow command could still be running
  // when the next line shows up (/exit especially). Every line joins one FIFO:
  // a pending question takes it first, the session loop takes the rest, one at
  // a time. Nothing is dropped and nothing overtakes anything.
  let pumpingHeld = false;
  let eofPending = false;
  let modelPickerLoading = false;
  const pumpHeld = () => {
    if (ask.busy() || ask.held() || setupActive) return;   // a question owns the next line
    const line = ask.peek();
    if (line == null) {
      if (eofPending && !busy) doExit();
      return;
    }
    if (!handleRef) { setTimeout(pumpHeld, 30); return; }
    // while a task runs, a held line is a live steer and must not wait for it
    if (busy && !modelPickerLoading) {
      ask.take();
      void handleRef(line);
      pumpHeld();
      return;
    }
    if (pumpingHeld) return;
    ask.take();
    pumpingHeld = true;
    void (async () => {
      try { await handleRef(line); } catch {}
      finally { pumpingHeld = false; pumpHeld(); }
    })();
  };
  // Bracketed-paste terminals (most modern ones) never get here: the paste
  // arrives as one ESC[200~ ... ESC[201~ burst and is staged atomically above.
  // This coalescer is the fallback for terminals without the markers: pastes
  // land as a burst of lines and readline submits each one. Coalesce the burst
  // into a single input so a 20-line prompt runs as one task, not twenty.
  // Trailing debounce: every arriving line resets the timer, so a slow terminal
  // paste stays in one piece; ~100ms after the last line, it all flushes at once.
  // (TUI only: pipes and tests keep the exact line-by-line behavior.)
  let pasteBuf = [];
  let pasteTimer = null;
  const flushPaste = () => {
    pasteTimer = null;
    const lines = pasteBuf.splice(0);
    if (!lines.length) return;
    const allSlash = lines.every(x => x.startsWith('/'));
    if (allSlash) {
      // separate commands (possibly interleaved with prose-only lines): run each
      // one after another, so /exit cannot race with the command before it
      void (async () => {
        try {
          for (const line of lines) {
            const t = line.trim();
            if (!t) continue;
            if (closed) return;
            await handleRef?.(t);
          }
        } catch (err) { say(red('  ✗ ' + (err?.message ?? String(err)))); }
      })();
      return;
    }
    const joined = lines.join('\n').replace(/^\n+|\n+$/g, '');
    if (joined) handleRef?.(joined);
  };
  const dispatchLine = l => {
    pasteBuf.push(l);
    if (pasteTimer) clearTimeout(pasteTimer);
    pasteTimer = setTimeout(flushPaste, 100);
  };
  // The composer repaints the input line itself, so readline must not echo:
  // its output would land as ghost text at whatever row the cursor sits on.
  // While a raw prompt is pending (approval, /model, /resume...) the prompt is
  // printed directly, so echo stays on just for it.
  let askPending = false;
  let setupActive = false;   // a provider wizard is asking the questions right now
  let paintingComposer = false;   // guards the one repaint after a height change
  let rlClosed = false;   // set when readline has closed (EOF) but a task still runs
  // Paste coalescing works on any real terminal (Windows consoles included).
  // Pipes and tests keep the exact line-by-line behavior.
  const readAnswer = makeInput(rl, process.stdout.isTTY ? dispatchLine : (l => { ask.hold(l); pumpHeld(); }), p => { askPending = p; if (!p) pumpHeld(); });
  const ask = Object.assign((q, opts = {}) => {
    let staleComposer = false;
    if (opts.fresh && TUI) {
      staleComposer = Boolean(pasteCapture || stagedPaste || typedAhead);
      if (pasteCapture) pasteCapture.discard = true;
      stagedPaste = ''; typedAhead = '';
      if (menuOpen) clearMenu();
    }
    const answer = readAnswer(q, opts);
    return staleComposer ? answer.then(() => opts.onEof ?? '') : answer;
  }, readAnswer);
  if (TUI) rl._writeToOutput = s => { if (askPending) process.stdout.write(s); };
  // EOF (Ctrl+D or closed pipe): exit cleanly, unless a task is still running
  rl.on('close', () => {
    rlClosed = true;
    if (ask.peek() != null || pumpingHeld || ask.busy()) {  // piped lines still waiting
      eofPending = true;
      pumpHeld();
      return;
    }
    if (!busy) doExit();
    else {
      // input closed while work is still going: say what is happening and leave
      // a nonzero exit code, because the task did NOT finish
      console.log(yellow('  Input closed while a task is still running.'));
      console.log(dim('  Waiting up to 30s for it to finish, then stopping. Ctrl+C stops now.'));
      const wait = setInterval(() => { if (!busy) { clearInterval(wait); doExit(); } }, 200);
      setTimeout(() => {
        clearInterval(wait);
        activeRun?.abort();
        console.log(yellow('  Stopped before the task finished.'));
        if (TUI) { try { screen.resetRegion(); screen.exit(); } catch {} }
        process.exit(2);
      }, 30_000);
    }
  });

  // plain mode: async output must not bury the half-typed input line (the
  // classic cmd complaint: "I delete/type and can't see what I wrote"). Wipe
  // the current visual line, print, then redraw the prompt WITH the typed
  // buffer so what the user wrote is always visible. During a task (busy)
  // there is no prompt to protect: print plainly, as tests and pipes expect.
  //
  // While a task runs, text typed ahead (a steer) is echoed by readline on the
  // current line; printing straight after it glued the answer onto the typed
  // text and left the cursor mid-line. So: whenever readline has something on
  // screen, wipe ALL of its rows first (prompt + typed text, wrapped or not),
  // print, then repaint it below. readline's own cursor helpers go through
  // libuv, which also translates them on legacy Windows consoles.
  const plainSay = lines => {
    lines = safeGlyphs(lines);
    if (closed || rlClosed || !process.stdout.isTTY) return console.log(lines);
    // a classic console (cmd.exe without VT) cannot move the cursor reliably, and
    // the repaint below overwrote the lines it had just printed: /help showed one
    // line out of thirty. Print plainly there and let the prompt redraw itself.
    if (legacyConsole || process.env.INEED_NO_REPAINT === '1') return console.log(lines);
    const typed = rl.line ?? '';
    if (!typed) return console.log(lines);
    try {
      const { rows } = rl.getCursorPos();
      readline.cursorTo(process.stdout, 0);
      if (rows) readline.moveCursor(process.stdout, 0, -rows);
      readline.clearScreenDown(process.stdout);
    } catch {
      const cols = Math.max(10, (process.stdout.columns || 80) - 1);
      process.stdout.write('\r' + ' '.repeat(cols) + '\r');
    }
    console.log(lines);
    rl.prevRows = 0; // input is being redrawn on a new line, not its old wrapped rows
    try { rl._refreshLine?.(); } catch { plainPrompt(); }
  };
  const say = TUI ? lines => tuiPrint(lines) : lines => plainSay(lines);

  function checkpoint(warn = say) {
    try {
      sessionId = saveSession({ id: sessionId, cwd: process.cwd(), model: state.model, route: historyRoute, history });
      return sessionId;
    } catch (err) {
      warn(yellow('Session not saved: ' + err.message));
      return null;
    }
  }

  function bindHistory() {
    const next = routeId(state);
    if (historyRoute === next) return;
    if (history.length) say(dim('  Different or unknown conversation route. Starting fresh; the old transcript stays local.'));
    history = [];
    historyRoute = next;
    sessionId = null;
    resetAgents();
  }

  function doExit() {
    closed = true;
    // an agent started for an ACP model outlives no session
    closeAcp();
    // a killed process must never leave the terminal in alt-screen with a
    // hidden cursor, so restore it on the way out no matter how we got here
    try { if (TUI) { screen.resetRegion(); screen.exit(); } } catch {}
    // save whatever happened and hand back the resume code
    let code = null;
    if (history.length) {
      code = checkpoint(console.error);
    }
    console.log(dim('Goodbye.'));
    if (code) {
      console.log('');
      console.log(bold(green('Session ' + code)) + dim(`  ${Math.floor(history.length / 2)} turns · ${state.model}`));
      console.log(dim('  Resume it: start ') + bold('ineed') + dim(' and type ') + bold('/resume ' + code));
    }
    process.exit(0);
  }

  // one way to pick from a list everywhere: arrow keys in the full-screen UI
  // and on a real terminal, a numbered prompt in pipes and on legacy consoles.
  // Resolves the picked option's value, or null when the person cancels
  async function choose(title, options) {
    const labels = options.map(o => o.label + (o.hint ? '  ·  ' + o.hint : '') + (o.current ? '  (current)' : ''));
    if (TUI) {
      say(T.muted('  ' + title));
      const idx = await pickFromList(labels, Math.max(0, options.findIndex(o => o.current)));
      return idx === null ? null : options[idx].value;
    }
    if (canPickInteractive()) {
      const r = await pickInteractive(labels, { title, initial: Math.max(0, options.findIndex(o => o.current)), hint: 'Up/Down move · Enter pick · type to filter · Esc cancel' });
      const idx = r.value === undefined ? -1 : labels.indexOf(r.value);
      return idx < 0 ? null : options[idx].value;
    }
    say(T.muted('   ' + title));
    labels.forEach((l, i) => say('   ' + (i + 1) + '. ' + l));
    const a = (await ask('   pick a number (Enter to cancel): ')).trim();
    if (!a) return null;
    const n = Number(a);
    if (!Number.isInteger(n) || n < 1 || n > options.length) { say(red('   pick 1-' + options.length + '.')); return null; }
    return options[n - 1].value;
  }

  function saveSettings(patch) {
    Object.assign(state, saveConfig({ ...state, ...patch }));
    setPermissions(state, approved, patch);
    mode = state.mode;
    if (TUI) drawStatus();
  }

  function applyModelSuffix(value) {
    saveSettings({ modelSuffix: value });
    say(green('  ✓ ') + T.text(state.modelSuffix
      ? 'model list: only names ending with "' + state.modelSuffix + '"'
      : 'model list: all models') + T.muted('  pick one now: /model'));
  }

  async function setModelSuffix() {
    say(T.muted('   Too many models? Keep only the ones whose name ends with a few letters, like ') + T.text('-free') + T.muted(' or ') + T.text(':cloud') + T.muted('.'));
    say(T.muted('   Several endings: separate them with commas. Empty = keep as it is, "off" = show all models again.'));
    const v = (await ask('   Show only models ending with: ')).trim();
    if (!v) return;
    applyModelSuffix(/^(off|all|none|-)$/i.test(v) ? '' : v);
  }

  async function pickModel() {
    modelPickerLoading = true;
    try { await pickCatalogModel(); }
    finally {
      // A choice typed while fetching a failed/empty catalog is not a task.
      if (modelPickerLoading && ask.peek() != null && !ask.peek().startsWith('/')) ask.take();
      modelPickerLoading = false;
    }
  }

  async function pickCatalogModel() {
    let models = [];
    const op = new AbortController();
    activeOp = op;
    try { models = await fetchModels(state, op.signal); }
    catch (err) {
      if (op.signal.aborted) { say(T.muted('   cancelled.')); return; }
      say(red('   ' + err.message));
      // the model list lives at the same unreachable address: another model
      // cannot help, another provider can
      if (isUnreachable(err.message)) say(T.muted('   this provider cannot be reached. Switch or add one: ') + T.text('/provider') + T.muted(' · ') + T.text('/provider add'));
      return;
    } finally { if (activeOp === op) activeOp = null; }
    if (models.length === 0) {
      say(yellow('   Server sent no list. Change model by editing ~/.ineedcodes/config.json'));
      return;
    }
    // the server's full catalog stays the truth (a saved model is valid even when
    // the filter hides it); the filter only decides what is shown here. The
    // picker scrolls, so nothing is hidden beyond a fixed slice
    let list = filterModels(models, state.modelSuffix);
    // every agent this computer has signed in adds its own models to the same
    // list: picking one runs that turn through the agent, no API key needed
    const acpList = await acpModels().catch(() => []);
    const acpShown = state.modelSuffix
      ? acpList.filter(m => m.id.toLowerCase().endsWith(state.modelSuffix.toLowerCase()))
      : acpList;
    if (acpShown.length) {
      list = [...list, ...acpShown.map(m => m.id)];
      say(T.muted('   agents: ' + [...new Set(acpShown.map(m => m.short))].join(', ') + ' (pick one, or type its id)'));
    }
    if (list.length === 0) {
      say(yellow(`   No model name ends with "${state.modelSuffix}".`) + T.muted(' Change or clear the filter: /config models <ending>, or /config models off'));
      return;
    }
    // last working model first, so a 403 "deposit required" recovery is one enter away
    const ordered = state.lastGood && list.includes(state.lastGood)
      ? [state.lastGood, ...list.filter(m => m !== state.lastGood)]
      : list;
    say(dim(`   ${list.length} models available` + (state.modelSuffix ? ` ending with "${state.modelSuffix}".` : '.') + (state.lastGood && ordered[0] === state.lastGood ? ' last working is first.' : '')));
    let chosen = null;
    if (TUI) {
      const idx = await pickFromList(ordered);
      if (idx !== null) chosen = ordered[idx];
      else return;   // Esc on the picker cancels, no second prompt
    }
    // plain REPL on a real terminal (legacy Windows console, "tui": false):
    // arrow keys + type-to-filter. Esc falls back to the numbered prompt below
    if (chosen === null && canPickInteractive()) {
      const r = await pickInteractive(ordered, { title: 'Model', initial: Math.max(0, ordered.indexOf(state.model)) });
      if (r.cancelled) { say(T.muted('   cancelled.')); return; }
      if (r.value) {
        if (!ordered.includes(r.value) && !/^[A-Za-z0-9._:\/-]{1,120}$/.test(r.value)) { say(red('   That does not look like a model id.')); return; }
        chosen = r.value;
      }
    }
    if (chosen === null) {
      // plain REPL: the numbered list must actually be visible to pick from
      ordered.forEach((m, i) => say(`   ${i + 1}. ${m}`));
      if (ask.peek()?.startsWith('/')) return;
      modelPickerLoading = false;
      const pick = await ask('   Model (number or full id, empty = keep current): ');
      const t = pick.trim();
      if (!t) return;
      if (/^\d+$/.test(t)) {
        const idx = Number(t);
        if (idx >= 1 && idx <= ordered.length) chosen = ordered[idx - 1];
        else { say(red(`   No model number ${t}. Pick 1-${ordered.length}.`)); return; }
      } else if (/^[A-Za-z0-9._:\/-]{1,120}$/.test(t)) {
        chosen = t;   // full id typed by hand
      } else {
        say(red('   That does not look like a model id.'));
        return;
      }
    }
    saveSettings({ model: chosen });
    say(green('   Model: ' + state.model));
    if (TUI) drawStatus();
  }

  // switch to a saved provider (by name), pulling its live model list.
  // Shared by /provider and the recovery prompt. Returns true when it switched.
  async function switchToProvider(pick) {
    if (!pick || !state.providers[pick]) {
      say(red(`  No provider named ${pick || '(empty)'}.`) + T.muted('  choices: ' + (providerNames(state).join(', ') || '(none yet)')));
      return false;
    }
    const wasBusy = busy;
    busy = true;
    say(T.muted('   fetching the model list from ' + state.providers[pick].baseUrl + '...'));
    try {
      const r = await switchProviderLive(state, pick, { signal: activeRun?.signal });
      if (!r.ok) { say(red('  ' + r.error)); return false; }
      Object.assign(state, normalize(r.cfg));
      say(green('  Provider: ' + state.provider) + T.muted('  ' + state.baseUrl + '  model: ' + state.model));
      if (r.modelChanged) say(T.muted('   old model is not in that catalog, now using: ') + T.text(r.model));
      if (r.fetchError) {
        say(yellow('   Could not fetch the model list: ' + r.fetchError));
        say(T.muted('   try again: /provider ' + state.provider));
      } else if (r.models.length > 1) {
        say(T.muted('   want another model? type: /model'));
      }
      return true;
    } catch (err) {
      say(red('  Could not switch provider: ' + (err.message ?? err)));
      return false;
    } finally {
      busy = wasBusy;
      if (TUI) drawStatus();
    }
  }

  // the /provider add flow: same wizard as first open (bring your own key),
  // saved as a named provider and made active. Returns true when saved.
  // The setup questions are plain lines in the scrollback. Inside the full-screen
  // TUI the composer painted over them, so the wizard looked blank: leave the
  // alt-screen for the duration and come back to a fresh screen afterwards.
  async function inPlainSetup(fn) {
    const wasTui = TUI;
    setupActive = true;
    if (wasTui) {
      try { screen.resetRegion(); screen.exit(); } catch {}
      console.log(dim('  setup runs on the normal screen; the full screen comes back after.'));
    }
    try {
      return await fn();
    } finally {
      setupActive = false;
      if (wasTui) {
        try {
          screen.enter();
          chatLines.length = 0;
          layout({ clear: true });
          drawStatus();
          drawInputBox();
          scrollRegion();
        } catch {}
      }
    }
  }

  async function addProviderFlow(name) {
    const wasBusy = busy;
    busy = true;
    try {
      return await inPlainSetup(async () => {
        name = String(name ?? '').trim() || (await setupAnswer(ask, '   provider name (e.g. openai, local): ')).trim();
        if (!name) return false;
        say(dim(`   Setting up provider "${name}"...`));
        const prof = await wizard(ask, { save: false });
        const next = addProvider(state, name, prof);
        if (!next) throw new Error('could not save the provider');
        Object.assign(state, normalize(next));   // addProvider already saved it
        say(green(`   Provider "${name}" saved and active.`) + T.muted('  ' + state.baseUrl + '  model: ' + state.model));
        return true;
      });
    } catch (err) {
      say(red(err.aborted ? '   Setup aborted. Nothing changed.' : '   Could not save provider. Nothing changed.'));
      // a hidden key typed at a cancelled question stays in rl.line otherwise, and
      // the next Enter sends it as a task
      clearQuestionLine();
      return false;
    } finally { busy = wasBusy; if (TUI) drawStatus(); }
  }

  // recovery [p]: pick another saved provider or add a new one, right where
  // the task failed. Returns true when the active provider changed.
  async function recoverProvider() {
    const others = providerNames(state).filter(n => n !== state.provider);
    if (!others.length) {
      say(T.muted('   no other provider saved yet: let\'s add one (bring your own key).'));
      return addProviderFlow('');
    }
    say(T.muted('   ── switch provider ──'));
    others.forEach((n, i) => {
      const p = state.providers[n];
      say('   ' + T.muted(String(i + 1) + '. ') + T.text(n) + T.muted('  ' + p.baseUrl + '  model: ' + (p.model || '(none)')));
    });
    say('   ' + T.muted(String(others.length + 1) + '. ') + T.text('add a new provider'));
    const t = (await ask(`   Provider (1-${others.length + 1} or name, Enter = cancel): `)).trim();
    if (!t) return false;
    const low = t.toLowerCase();
    if (low === 'add' || low === 'new' || t === String(others.length + 1)) return addProviderFlow('');
    if (/^\d+$/.test(t)) {
      const pick = others[Number(t) - 1];
      if (!pick) { say(red(`   No provider number ${t}. Pick 1-${others.length + 1}.`)); return false; }
      return switchToProvider(pick);
    }
    return switchToProvider(t);
  }

  let lastStreamedForHooks = '';
  let streamFlushTimer = null;
  let streamAnchor = -1;      // chatLines index where the growing answer starts
  let streamPainted = 0;      // lines the last flush painted for this stream
  const chatLines = [];

  function flushStreamed() {
    if (!TUI || !lastStreamedForHooks) return;
    const wrapped = wrapLines(lastStreamedForHooks, Math.max(10, (process.stdout.columns || 80) - 4));
    if (streamAnchor < 0 || streamAnchor > chatLines.length) streamAnchor = chatLines.length;
    // replace only the lines this stream painted; anything said in between
    // (tool lines, notes, approvals) keeps its place below the growing answer
    chatLines.splice(streamAnchor, streamPainted);
    chatLines.splice(streamAnchor, 0, ...wrapped);
    streamPainted = wrapped.length;
    redrawChat();
  }

  // a new reasoning round streams as its own block: the previous round's text
  // stays painted, this round starts a fresh growing answer
  const resetStream = () => {
    lastStreamedForHooks = '';
    streamAnchor = -1;
    streamPainted = 0;
    if (streamFlushTimer) { clearTimeout(streamFlushTimer); streamFlushTimer = null; }
  };

  function hooksForRun(stopSpinner) {
    let spinner = null;
    // phase-level stop: drops the plain-REPL spinner; the TUI working line is
    // owned by the task and keeps ticking across phases (spinnerStop ends it)
    const stop = () => {
      spinner?.stop(); spinner = null;
    };
    // Compact live status line: "• Working (12s · esc to interrupt)". The tick
    // only repaints that one row, so nothing else on screen can smear.
    const boxSpin = label => {
      if (!TUI) {
        // never paint over text typed ahead; repaint it after the wipe
        return startSpinner(label, {
          ascii: legacyConsole,
          say,
          hold: () => Boolean(rl.line),
          onStop: () => { if (rl.line && !rlClosed && !closed) { try { rl._refreshLine?.(); } catch {} } }
        });
      }
      startWork(label);
      return { stop: () => {} };
    };
    return {
      // task-level stop: also ends the live working line (runTask finally)
      spinnerStop: () => { stop(); stopWork(); },
      onMemoryStart: () => { stop(); spinner = boxSpin('Recalling memory'); },
      onMemoryEnd: () => stop(),
      onThinkingStart: () => { stop(); resetStream(); spinner = boxSpin('Working'); },
      onThinkingEnd: () => stop(),
      onWorkProgress: (line, ms) => {
        const secs = Math.round((ms ?? 0) / 1000);
        const tail = line ? trunc(line, 60) : 'no output yet';
        if (TUI) { startWork(`running (${secs}s) ${tail}`); return; }
        // plain mode: one line every 10s (the timer fires on even seconds, so
        // this must compare against the last print, not modulo)
        if (secs - lastProgressAt >= 10) {
          lastProgressAt = secs;
          say(T.muted(`    still running (${secs}s): ${tail}`));
        }
      },
      onWorkStart: label => { stop(); spinner = boxSpin(label || 'Working'); },
      onWorkEnd: () => stop(),
      onTool: (name, input2) => {
        stop();
        runStartedAt = runStartedAt || Date.now();
        lastToolName = name;
        say(fmtToolLine(name, input2));
      },
      onResult: out => {
        // renders right below the tool event that produced it; spawn_agent and
        // todo results are already reported by onAgentEnd / onTodos
        if (lastToolName === 'spawn_agent' || lastToolName === 'todo') return;
        say(fmtResultLine(lastToolName ?? '', out));
      },
      onText: t => { stop(); },
      onAcpLine: line => {
        stop();
        // an agent names its tools in its own words: keep one screen line
        const width = Math.max(20, (process.stdout.columns || 80) - 4);
        say(T.muted(trunc(String(line).replace(/^\s+/, '  '), width)));
      },
      onDelta: chunk => {
        // stream into the chat buffer; the full text lands on flushStreamed()
        lastStreamedForHooks += chunk;
        if (TUI && !streamFlushTimer) {
          streamFlushTimer = setTimeout(() => { streamFlushTimer = null; flushStreamed(); }, 120);
        }
      },
      onTodos: list => {
        stop();
        const mark = s => s === 'completed' ? T.success('✓') : s === 'in_progress' ? T.tool('▸') : T.muted('○');
        say(T.muted('  ── checklist ──'));
        for (const t of list.slice(0, 12)) say('  ' + mark(t.status) + ' ' + T.text(trunc(t.content, (process.stdout.columns || 80) - 10)));
      },
      onAgentStart: (id, input) => {
        stop();
        say('  ' + T.tool('•') + ' ' + T.text(id) + T.muted(' ' + (input.role ?? '') + ' · ') + T.muted(trunc(String(input.objective ?? ''), 70)));
      },
      onWorkerWork: (id, label) => {
        // while a worker grinds, the user sees what it is doing instead of a
        // spinner that could be the lead or any of the workers
        if (label) workerWork.set(id, label);
        else workerWork.delete(id);
        if (TUI && workerWork.size) startWork([...workerWork].map(([w, l]) => `${w}: ${trunc(l, 28)}`).join(' · '));
      },
      onAgentEnd: (id, r) => {
        workerWork.delete(id);
        stop();
        const bad = r.status !== 'completed';
        say('  ' + (bad ? T.warning('✗') : T.success('✓')) + ' ' + T.text(id) + T.muted(` ${bad ? r.status : 'completed'} · `) + T.muted(trunc(String(r.summary ?? '').replaceAll('\n', ' '), 90)));
      },
      onMCP: names => { if (names.length) say(T.muted('  MCP tools available: ' + names.join(', '))); },
      onMCPResult: (name, out) => { say(fmtResultLine(name, out)); },
        onNote: note => {
          stop();
          if (note.includes('applying your steer')) {
            // drop only the stale partial of the interrupted call; the rest of
            // the transcript (logo, prior turns, tool output) stays intact
            resetStream();
            if (TUI && typeof tuiReady !== 'undefined' && tuiReady) redrawChat();
          }
          say(T.muted('  ◇ ' + note));
        },
        onUsage: u => {
        usage = u;
        taskTokens = (u.input || 0) + (u.output || 0);
        sessionTokens += Math.max(0, taskTokens - taskSeen);
        taskSeen = taskTokens;
        if (TUI) drawStatus();
      },
        drainSteer: () => steerQueue.splice(0),
      onSteer: list => { for (const s of list) say(T.warning('  ↳ steer: ') + T.text(s)); },
      onApprove: async (cat, name, input2) => {
        if (ask.busy()) return false;
        stop();
        // show what will actually happen: the path or the command, not a slice of JSON
        const detail = input2?.command ? String(input2.command)
          : input2?.url ? String(input2.url)
          : input2?.path ? String(input2.path)
          : (input2 && Object.keys(input2).length ? trunc(JSON.stringify(input2), 90) : '');
        const overwrites = (name === 'write_file' || name === 'copy_file' || name === 'move_file') && input2?.path
          && fs.existsSync(path.resolve(process.cwd(), String(input2.path))) ? T.warning('  (overwrites an existing file)') : '';
        say(T.warning('  ⚠ approval needed') + ' ' + T.command(name) + (detail ? T.muted(' ' + detail) : '') + overwrites);
        const a = await ask('     [y] once (Enter) · [a] this session · [s] always (save) · [n] no: ', {
          fresh: true, onEof: 'n', signal: activeRun?.signal
        });
        const c = a.trim().toLowerCase();
        if (c === 's' || c === 'save' || c === 'simpan') {
          setPermissions(state, approved, { [permissionKeys[cat]]: 'allow' });
          saveConfig(state);
          say(T.success('     ✓ always allowed') + T.muted('  saved to config. /perm safe to undo.'));
          return 'always';
        }
        if (c === 'a' || c === 'always' || c === 'semua') { approved.add(cat); say(T.success('     ✓ always allowed') + T.muted('  for this session')); return 'always'; }
        if (c === '' || c === 'y' || c === 'yes' || c === 'ya') {
          // say the decision was registered: a silent "yes" looks like nothing
          // happened until the tool finishes
          say(T.success('     ✓ approved once') + T.muted('  running it now'));
          return true;
        }
        if (c === 'n' || c === 'no' || c === 'tidak' || c === 'batal' || c === 'cancel') {
          say(T.muted('     denied.'));
          return false;
        }
        say(T.muted('     denied.'));
        return false;
      },
      approved,
      isAllowed: category => isAllowed(state, approved, category),
      onRunStart: c => { activeRun = c; },
      onRunEnd: () => { activeRun = null; stop(); }
    };
  }

  async function runTask(input, retries = 0) {
    bindHistory();
    busy = true;
    // plain terminal: text typed during the task repaints as "  > ..." on its
    // own line instead of the full session prompt (restored by plainPrompt)
    if (!TUI && process.stdout.isTTY && !rlClosed) { try { rl.setPrompt('  > '); } catch {} }
    resetStream();
    lastToolName = null;
    runStartedAt = Date.now();
    if (TUI) tuiUserLine(input);
    const hooks = hooksForRun();
    const stopSpinner = hooks.spinnerStop;
    startWork('Working');
    taskSeen = 0;
    lastProgressAt = 0;
    let retrying = false;   // the retry's own finally owns the cleanup then
    try {
      const route = acpRoute(state.model);
      // an agent brings its own tools, and plan mode cannot see them: refuse here
      if (route && mode === 'plan') {
        say(yellow('  plan mode is read only.') + T.muted('  Switch to build mode with /build, or pick a provider model with /model.'));
        return;
      }
      if (route) activeRun = new AbortController();
      const res = route
        ? await acpTurn({ model: state.model, text: input, cwd: process.cwd(), hooks, signal: activeRun?.signal, history })
        : await runObjective(state, input, process.cwd(), history, hooks);
      // kill a pending stream flush before painting the verdict, or it would
      // truncate the chat back past the Done line
      if (streamFlushTimer) { clearTimeout(streamFlushTimer); streamFlushTimer = null; }
      if (TUI) flushStreamed();
      if (lastStreamedForHooks && TUI) process.stdout.write('\n');
      if (res.answer) lastAnswer = String(res.answer);
      history = pushTurn(history, input, res);
      stopSpinner();
      // task over: the working line disappears (or changes to the verdict line)
      stopWork();
      if (TUI) drawInputBox();
      // this model just finished a task cleanly: remember it as the fallback
      if (!res.aborted && state.model !== state.lastGood) {
        Object.assign(state, normalize({ ...state, lastGood: state.model }));
        try { saveConfig(state); } catch {}
      }
      const cop = new AbortController(); activeOp = cop;
      try { history = await compactHistory(state, history, { onNote: n => say(T.muted('  ◇ ' + n)), signal: cop.signal }); } catch {}
      finally { if (activeOp === cop) activeOp = null; }
      checkpoint();
      if (res.aborted) {
        if (res.stopReason === 'budget') {
          say(T.warning('  ■ Out of token budget') + T.muted(' - stopped before the task finished, so the bill stays bounded.'));
        } else if (res.stopReason === 'step_limit') {
          say(T.warning('  ■ Out of steps') + T.muted(` - hit the ${res.maxSteps ?? MAX_STEPS} step limit before finishing.`));
        } else {
          say(T.warning('  ■ Stopped') + T.muted(' - you interrupted the task.'));
        }
        // partial report: what actually happened before the stop, so "partly
        // done" is never a dead end with nothing to show
        if (res.changed?.length) say('  ' + T.muted('files touched: ') + T.text(res.changed.join(', ')));
        if (res.ran?.length) say('  ' + T.muted(`commands run: ${res.ran.length}`) + T.muted(' (last: ') + T.text(trunc(String(res.ran[res.ran.length - 1]), 60)) + T.muted(')'));
        const doneTodos = res.todos?.filter(t => t.status === 'completed').length ?? 0;
        if (res.todos?.length) say('  ' + T.muted(`checklist: ${doneTodos}/${res.todos.length} done`));
        const follow = ['step_limit', 'budget'].includes(res.stopReason) ? ' Say "continue" to pick up where it left off.' : ' Ask me to continue when ready.';
        say(T.muted('  ' + follow.trim()));
      } else {
        // flat summary: no card, just the result line plus the answer text
        const tIn = res.usage?.input ?? 0;
        const tOut = res.usage?.output ?? 0;
        say('  ' + T.success('✓ Done')
          + (res.changed?.length ? T.muted('  files: ' + res.changed.join(', ')) : '')
          + (tIn + tOut ? T.muted('  ' + kfmt(tIn + tOut) + ' tokens') : ''));
        // compare stripped text and use includes(): wrapLines repaints in place,
        // so byte equality is too brittle. Only in TUI, where streaming actually
        // painted something; in plain mode the answer must always be printed
        const answerIsStreamed = TUI && lastStreamedForHooks
          && plain(res.answer ?? '').includes(plain(lastStreamedForHooks));
        if (res.answer && !answerIsStreamed) String(res.answer).split('\n').slice(0, 14).forEach(l => say('  ' + l));
        else if (answerIsStreamed) say(T.muted('  (streamed above)'));
        else if (!res.changed?.length) say(T.muted('  (no output)'));
      }
    } catch (err) {
      if (streamFlushTimer) { clearTimeout(streamFlushTimer); streamFlushTimer = null; }
      stopSpinner();
      stopWork();
      history = pushTurn(history, input, { answer: '(task failed: ' + err.message + ')' });
      checkpoint();
      say(T.error('  ✗ ' + err.message) + T.muted('  context kept.'));
      if (err.partial?.changed?.length) say('  ' + T.muted('files already changed: ') + T.text(err.partial.changed.join(', ')));
      if (err.partial?.ran?.length) say('  ' + T.muted(`commands already run: ${err.partial.ran.length}`) + T.muted(' (last: ') + T.text(trunc(String(err.partial.ran[err.partial.ran.length - 1]), 60)) + T.muted(')'));
      if (err.partial?.changed?.length) say('  ' + T.muted('look at those files before re-running: a half-finished edit may be there'));
      // model/connection trouble: offer the fix right here instead of making the
      // user remember /model (bounded retries so it can never loop forever)
      const recoverable = !err?.stopped && !err?.noRetry
        && retries < 5
        && /HTTP \d{3}|model|timed out|cannot reach|fetch failed|ECONN|ENOTFOUND|network|401|403|404|429|5\d\d/i.test(String(err?.message ?? ''));
      if (recoverable) {
        stopWork();
        if (TUI) drawInputBox();
        const unreachable = isUnreachable(err?.message);
        if (unreachable) {
          say(yellow('  This provider cannot be reached (' + (state.baseUrl || 'no address') + ').')
            + T.muted(' Press p to switch to another provider or add your own key.'));
        }
        const lastGood = state.lastGood && state.lastGood !== state.model ? prettyModel(state.lastGood) : '';
        const a = (await ask(recoveryPrompt({ unreachable, lastGood }))).trim().toLowerCase();
        // awaited so finally does not clear busy/activeRun while the retry runs
        const retry = async () => {
          if (historyRoute !== routeId(state)) { bindHistory(); say(dim('  Task not forwarded. Enter a new task for this route.')); return; }
          retrying = true; return await runTask(input, retries + 1);
        };
        if (a === 'm') { await pickModel(); return await retry(); }
        if (a === 'p') {
          const changed = await recoverProvider();
          if (changed) return await retry();
          say(T.muted('  provider unchanged. Later: /provider or /provider add'));
        }
        if (a === 'l' && state.lastGood && state.lastGood !== state.model) {
          Object.assign(state, normalize({ ...state, model: state.lastGood }));
          try { saveConfig(state); } catch {}
          say(green('  Model: ' + state.model));
          return await retry();
        }
        if (a === 'r') { retrying = true; return await runTask(input, retries + 1); }
      }
    } finally {
      runStartedAt = 0;
      lastToolName = null;
      working = false;
      stopSpinner();
      busy = false;
      activeRun = null;
      if (!retrying) await afterTask();
    }
  }

  async function afterTask() {
    if (closed) return;
    // notes typed near the end that never reached the model become follow-up tasks
    if (steerQueue.length) pendingLines.unshift(...steerQueue.splice(0));
    if (TUI) { drawStatus(); drawInputBox(); scrollRegion(); }
    else plainPrompt();
    // queued commands/steer notes typed mid-task run now, in both modes
    while (!busy && !closed) {
      const next = pendingLines.shift();
      if (!next) break;
      await handle(next);
    }
  }

  const commands = {
    '/help': () => {
      const row = (cmd, desc) => say('  ' + cyan(cmd.padEnd(11)) + ' ' + desc);
      say(T.text('  Just type what you want in normal words, like "make a landing page".'));
      say(T.muted('  Not sure? ') + T.text('menu') + T.muted(' lets you pick with the arrow keys. Commands work without the slash too.'));
      say(T.muted('  ── getting started ──'));
      row('/menu', 'everything you can do, in one list');
      row('/config', 'settings: permissions, answer length, theme, model');
      row('/model', 'pick a model from your provider');
      row('/provider', 'list, switch, add or remove API providers');
      row('/perm', 'ask before changes, or work freely (/perm safe | /perm auto)');
      row('/status', 'everything about this session at a glance');
      say(T.muted('  ── how it works ──'));
      row('/plan', 'plan mode: read only, it only looks and suggests');
      row('/build', 'build mode: real changes (default)');
      row('/reason', 'toggle thinking effort normal/deeper');
      row('/depth', 'answer length: /depth short|normal|deep');
      row('/memory', 'remember past sessions: /memory on|off');
      row('/humanizer', 'natural wording for pages and posts (on/off)');
      row('/theme', 'pick a color theme');
      say(T.muted('  ── conversations ──'));
      row('/new', 'start a fresh session, keep the old one saved');
      row('/resume', 'continue a saved session, /resume <code> like 1425-0609');
      row('/compact', 'shrink the conversation into a checkpoint');
      row('/clear', 'forget this conversation');
      row('/acp', 'which outside agents this computer has');
      row('/copy', 'copy the last answer (or /copy all) without the mouse');
      row('/mouse', 'turn mouse capture off so you can select text by hand');
      say(T.muted('  ── advanced ──'));
      row('/boost', 'isolated git-worktree run: /boost <objective>');
      row('/init', 'scan this folder and write AGENTS.md for the agent');
      row('/skills', 'list installed skills, /skills <name> shows one');
      row('/mcp', 'list MCP servers and their tools');
      row('/setup', 'redo provider setup');
      row('/reset', 'clear saved config');
      row('/help', 'this list');
      row('/exit', 'quit (or type q, keluar)');
      say(dim('  while a task runs: type to steer it, /stop cancels it'));
      say(dim('  tip: perintah bisa tanpa slash (contoh: menu, pengaturan, provider, model, perm auto, keluar)'));
    },
    // one guided menu instead of a wall of toggles: the things a beginner
    // actually cares about, each in plain language with a hint per choice.
    // Arrow keys on a real terminal (it stays open until Done), numbers in pipes
    '/config': async () => {
      const allowText = v => v === 'allow' ? 'always allowed' : 'asks first';
      const save = (patch, msg) => {
        saveSettings(patch);
        say(green('  ✓ ') + T.text(msg));
      };
      const permChoices = (category, what) => ({
        current: allowText(effective(category)),
        choices: [
          { label: 'Always allowed', hint: 'faster, it never stops to ask', value: 'allow' },
          { label: 'Ask me every time', hint: 'safest, recommended when you are starting out', value: 'ask' }
        ].map(c => ({ ...c, current: c.value === effective(category) })),
        apply: v => save({ [permissionKeys[category]]: v }, what + ': ' + allowText(v))
      });
      const buildSettings = () => [
        { label: 'May it change files?', question: 'Permission to change files?', ...permChoices('edit', 'change files') },
        { label: 'May it run commands?', question: 'Permission to run commands?', ...permChoices('shell', 'run commands') },
        { label: 'May it use the internet?', question: 'Permission to use the internet?', ...permChoices('net', 'use the internet') },
        {
          label: 'Work mode', question: 'May the agent change files?',
          current: mode === 'plan' ? 'plan (read only)' : 'build (can change files)',
          choices: [
            { label: 'Build', hint: 'it creates and edits files for you', value: 'build', current: mode !== 'plan' },
            { label: 'Plan', hint: 'read only: it looks and suggests, changes nothing', value: 'plan', current: mode === 'plan' }
          ],
          apply: v => save({ mode: v }, 'mode: ' + (v === 'plan' ? 'plan (read only)' : 'build (can change files)'))
        },
        {
          label: 'Answer length', question: 'How long should answers be?',
          current: { short: 'short', normal: 'normal', deep: 'detailed' }[state.explain] ?? state.explain,
          choices: [
            { label: 'Short', hint: 'just the result', value: 'short' },
            { label: 'Normal', hint: 'what changed and why', value: 'normal' },
            { label: 'Detailed', hint: 'explains the reasoning, good for learning', value: 'deep' }
          ].map(c => ({ ...c, current: c.value === state.explain })),
          apply: v => save({ explain: v }, 'answers: ' + v)
        },
        {
          label: 'Remember past sessions?', question: 'Remember work from past sessions?',
          current: state.memory !== false ? 'on' : 'off',
          choices: [
            { label: 'On', hint: 'it keeps short notes about this project', value: true, current: state.memory !== false },
            { label: 'Off', hint: 'every session starts from zero', value: false, current: state.memory === false }
          ],
          apply: v => save({ memory: v }, 'memory: ' + (v ? 'on' : 'off'))
        },
        {
          label: 'Natural wording', question: 'Rewrite pages and posts so they read naturally?',
          current: state.humanize !== false ? 'on' : 'off',
          choices: [
            { label: 'On', hint: 'cleans up stiff wording in html and markdown it writes', value: true, current: state.humanize !== false },
            { label: 'Off', hint: 'keeps the text exactly as written', value: false, current: state.humanize === false }
          ],
          apply: v => save({ humanize: v }, 'natural wording: ' + (v ? 'on' : 'off'))
        },
        {
          label: 'Thinking effort', question: 'How hard should the model think?',
          current: state.reasoning === 'high' ? 'deeper' : 'normal',
          choices: [
            { label: 'Normal', hint: 'faster and cheaper, fine for most tasks', value: 'low', current: state.reasoning !== 'high' },
            { label: 'Deeper', hint: 'slower and costs more, for hard problems', value: 'high', current: state.reasoning === 'high' }
          ],
          apply: v => save({ reasoning: v }, 'thinking: ' + (v === 'high' ? 'deeper' : 'normal'))
        },
        { label: 'Color theme', current: getTheme(), run: () => commands['/theme']('') },
        { label: 'Model', current: state.model || '(none)', run: () => pickModel() },
        { label: 'Show only models ending with', current: state.modelSuffix || 'all models', run: () => setModelSuffix() }
      ];
      const change = async s => {
        if (s.run) return s.run();
        const v = await choose(s.question, s.choices);
        if (v !== null) s.apply(v);
      };
      if (TUI || canPickInteractive()) {
        for (;;) {
          const settings = buildSettings();
          const pick = await choose('Settings: pick one to change', [
            ...settings.map((s, i) => ({ label: s.label, hint: s.current, value: i })),
            { label: 'Done', hint: 'close this menu', value: -1 }
          ]);
          if (pick === null || pick < 0) return;
          await change(settings[pick]);
        }
      }
      const settings = buildSettings();
      say(T.muted('  ── settings ──'));
      settings.forEach((s, i) => say('  ' + ((i + 1) + '. ' + s.label).padEnd(30) + T.text(s.current)));
      say('  ' + T.muted('provider  ') + T.text(state.provider || '(none)') + T.muted('   ' + state.baseUrl + '   change: /provider'));
      say('  ' + T.muted('API key   ') + T.muted(state.apiKey ? 'set, hidden' : 'not set'));
      const n = (await ask('  change what? (number, Enter to quit): ')).trim();
      if (!n) return;
      const s = settings[Number(n) - 1];
      if (!Number.isInteger(Number(n)) || !s) { say(red('  pick 1-' + settings.length + ', or Enter to quit.')); return; }
      await change(s);
    },
    '/theme': async arg => {
      const apply = v => {
        saveSettings({ theme: v });
        setTheme(v);
        say(green('  Theme: ' + v));
        if (TUI) { layout({ clear: true }); drawStatus(); }
      };
      const names = themeNames();
      const v = String(arg ?? '').trim().toLowerCase();
      if (names.includes(v)) return apply(v);
      // an argument that is not a theme is a mistake, not an invitation to a prompt:
      // asking here swallowed the next line of whatever the person typed
      if (v && !process.stdin.isTTY) {
        say(red('  No theme named ' + v + '.') + dim('  themes: ' + themeNames().join(', ')));
        return;
      }
      if (v) {
        say(red('  No theme named ' + v + '.') + dim('  pick one below, or press Enter to keep ' + getTheme() + '.'));
      }
      const cur = getTheme();
      if (TUI) {
        // arrow-key picker, same as /model: live preview, Enter to keep
        const labels = names.map(n => n + (n === cur ? '  (current)' : ''));
        const idx = await pickFromList(labels);
        if (idx !== null) apply(names[idx]);
        else say(T.muted('  theme: ' + cur));
        return;
      }
      say('  ' + T.muted('themes (current: ' + cur + '):'));
      names.forEach((n, i) => say(`   ${i + 1}. ${n}`));
      const pick = await ask('   Theme number or name (empty = keep): ');
      const t = pick.trim().toLowerCase();
      if (!t) return;
      if (names.includes(t)) return apply(t);
      const n = Number(t);
      if (Number.isInteger(n) && n >= 1 && n <= names.length) return apply(names[n - 1]);
      say(red('  No theme named ' + t + '.'));
    },
    '/clear': async () => {
      resetAgents();
      history = [];
      chatLines.length = 0;   // what is on screen is part of the conversation
      resetStream();
      if (TUI) redrawChat();
      if (sessionId) {
        const savedId = sessionId;
        sessionId = null;
        const { deleteSession } = await import('./sessions.js');
        const answer = (await ask('  Also delete the saved copy on disk? [y/N] ', { fresh: true, onEof: 'n' })).trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') {
          say(dim(deleteSession(savedId) ? 'Conversation and its saved copy are gone.' : 'Chat cleared here. Could not delete the saved copy.'));
        } else {
          say(dim('Chat cleared here. The saved copy still exists (/resume ' + savedId + ').'));
        }
      } else {
        say(dim('Conversation forgotten.'));
      }
    },
    '/cls': async () => commands['/clear'](),
    '/bantuan': () => commands['/help'](),
    '/keluar': () => doExit()
  };

    // every dispatch path fires handle() without awaiting it, so it must never
  // reject: a cancelled prompt (Ctrl+C) or a stray error would otherwise end
  // as an unhandled rejection instead of a message on screen
  async function handle(input) {
    const wasBusy = busy;
    try { return await handleInner(input); }
    catch (err) {
      if (closed) return;
      if (err?.aborted) say(dim('  cancelled.'));
      else say(red('  ✗ ' + (err?.message ?? String(err))));
      if (!wasBusy && busy) { busy = false; await afterTask(); }
    }
  }

  async function handleInner(input) {
    if (!input) return;
    if (busy) {
      if (input === '/stop' || input.startsWith('/stop ') || input === 'stop') {
      if (!activeRun) { say(dim('  nothing is running right now.')); return afterTask(); }
      activeRun.abort();
      say(dim('  (stopping...'));
      return;
    }
      // a provider wizard is asking: the line is its answer, never a steer note
      if (setupActive) { ask.feed(input); return; }
      if (/^(y|ya|yes|n|no|tidak|batal|cancel|a|s|always|semua|save|simpan)$/i.test(input)) {
        say(T.muted('  Wait for the approval question, then answer it.'));
        return;
      }
      if (input.startsWith('/')) { pendingLines.push(input); return; }
      // a plain word like "provider" or "status" is a command, not a steer
      const asCommand = shortcutCommand(input);
      if (asCommand) { pendingLines.push(asCommand); say(T.muted('  (queued: ' + asCommand + ' runs when the task stops)')); return; }
      steerQueue.push(input);
      // interrupt the in-flight provider call so the steer applies immediately
      if (activeRun) activeRun.abort('steer');
      say(dim('  ↳ steer noted, applying it now...'));
      return;
    }
    if (['/exit', '/quit', 'exit', 'quit', 'q', ':q', ':q!', 'bye', 'keluar', '/keluar'].includes(input)) return doExit();
    if (input === '/help' || input === '?' || input === '/bantuan' || input === 'bantuan') return commands['/help']();
    if (input === '/clear' || input === '/cls' || input === 'cls') return commands['/clear']();
    if (input === '/theme' || input.startsWith('/theme ')) { busy = true; try { await commands['/theme'](input.slice(6).trim()); } finally { busy = false; } return afterTask(); }
    if (/^\/(?:models?|reason)\s/.test(input)) {
      const [command, ...args] = input.split(/\s+/);
      return handleInner('/config ' + (command === '/reason' ? 'reasoning' : 'model') + ' ' + args.join(' '));
    }
    if (input === '/config' || input === '/config show') { busy = true; try { await commands['/config'](''); } finally { busy = false; } return afterTask(); }
    if (input.startsWith('/config ')) {
      // /config <setting> <value>: change one setting and save
      const parts = input.slice(8).trim().split(/\s+/);
      const [setting, value] = parts;
      if (setting === 'model') {
        // "/config model <id>" read as an instruction and did nothing but point at
        // /model; setting it directly is what the command promises
        if (!value) {
          say(dim('  model: ') + bold(state.model) + dim('  set: /config model <id>  pick: /model'));
          return;
        }
        if (parts.length !== 2 || !/^[A-Za-z0-9._:/-]{1,120}$/.test(value)) { say(red('  usage: /config model <id>')); return; }
        saveSettings({ model: value });
        say(green('  model: ' + state.model));
        return;
      }
      if (setting === 'mode') {
        if (!['build', 'plan'].includes(value)) { say(dim('  usage: /config mode build|plan')); return; }
        saveSettings({ mode: value });
        say(green('  mode: ' + mode));
        return;
      }
      if (setting === 'reasoning') {
        if (parts.length !== 2 || !['low', 'high'].includes(value)) { say(dim('  usage: /reason low|high')); return; }
        saveSettings({ reasoning: value }); say(green('  reasoning: ' + value)); return;
      }
      if (setting === 'depth' && ['short', 'normal', 'deep'].includes(value)) { saveSettings({ explain: value }); say(green('  depth: ' + value)); return; }
      if (setting === 'memory' && ['on', 'off'].includes(value)) { saveSettings({ memory: value === 'on' }); say(green('  memory: ' + value)); return; }
      if (setting === 'humanizer' && ['on', 'off'].includes(value)) { saveSettings({ humanize: value === 'on' }); say(green('  humanizer: ' + value)); return; }
      if (setting === 'theme') {
        const want = String(value ?? '').toLowerCase();
        if (!themeNames().includes(want)) { say(red('  No theme named ' + (want || '(empty)') + '.') + dim('  themes: ' + themeNames().join(', '))); return; }
        saveSettings({ theme: want });
        setTheme(want);
        say(green('  theme: ' + want));
        if (TUI) { layout({ clear: true }); drawStatus(); }
        return;
      }
      if (setting === 'net' && ['allow', 'ask'].includes(value)) { saveSettings({ permNet: value }); say(green('  net perm: ' + value)); return; }
      if (setting === 'edit' && ['allow', 'ask'].includes(value)) { saveSettings({ permEdit: value }); say(green('  edit perm: ' + value)); return; }
      if (setting === 'shell' && ['allow', 'ask'].includes(value)) { saveSettings({ permShell: value }); say(green('  shell perm: ' + value)); return; }
      if (setting === 'models' || setting === 'modelsuffix') {
        const v = parts.slice(1).join(' ').trim();
        // with no value, report; clearing needs an explicit off/all/none
        if (!v) {
          say(dim('  model list filter: ') + (state.modelSuffix ? bold(state.modelSuffix) : 'all models')
            + dim('  set: /config models <ending>  clear: /config models off'));
          return;
        }
        applyModelSuffix(/^(off|all|none|-)$/i.test(v) ? '' : v);
        return;
      }
      if (setting === 'searchurl') {
        if (!value) { say(dim('  searchUrl: ') + (state.searchUrl || 'off')); return; }
        const searchUrl = parts.slice(1).join(' ');
        saveSettings({ searchUrl: searchUrl.toLowerCase() === 'off' ? '' : searchUrl });
        say(green(state.searchUrl ? '  searchUrl set.' : '  searchUrl off.')); return;
      }
      if (setting === 'baseurl' || setting === 'url') {
        const url = parts.slice(1).join(' ').trim();
        if (!/^https?:\/\//.test(url)) { say(red('  base URL must start with http:// or https://')); return; }
        const changed = state.baseUrl !== url.replace(/\/+$/, '');
        saveSettings({ baseUrl: url, apiKey: changed ? '' : state.apiKey });
        if (changed) say(dim('  Old API key removed. Use /setup if the new endpoint needs a key.'));
        say(green('  base URL: ' + state.baseUrl) + T.muted('  (provider: ' + (state.provider || 'default') + ', model: ' + state.model + ')'));
        if (TUI) drawStatus();
        return;
      }
      say(dim('  /config model|mode|reasoning|depth|memory|humanizer|edit|shell|net|theme|models|baseurl|searchurl <value>. Other settings: edit config.json.'));
      return;
    }
    if (input === '/config-menu') {
      // interactive settings menu
      busy = true;
      try {
        const opts = [
          ['model', state.model],
          ['mode', mode],
          ['reasoning', state.reasoning],
          ['depth', state.explain],
          ['edit perm', state.permEdit],
          ['shell perm', state.permShell],
          ['net perm', state.permNet],
          ['memory', state.memory === false ? 'off' : 'on'],
          ['humanizer', state.humanize === false ? 'off' : 'on']
        ];
        opts.forEach((o, i) => say(`   ${i + 1}. ${o[0].padEnd(12)} ${o[1]}`));
        const pick = await ask('   Setting number to change (empty = cancel): ');
        const n = Number(pick);
        if (!n || !opts[n - 1]) { say(dim('   Cancelled.')); busy = false; return afterTask(); }
        const key = opts[n - 1][0];
        if (key === 'model') { busy = false; await pickModel(); busy = true; }
        else if (key === 'mode') { const v = await ask('   mode (plan/build): '); if (['plan', 'build'].includes(v)) { mode = v; Object.assign(state, normalize({ ...state, mode: v })); saveConfig(state); } }
        else if (key === 'reasoning') { const v = await ask('   reasoning (low/high): '); if (['low', 'high'].includes(v)) { Object.assign(state, normalize({ ...state, reasoning: v })); saveConfig(state); } }
        else if (key === 'depth') { const v = await ask('   depth (short/normal/deep): '); if (['short', 'normal', 'deep'].includes(v)) { Object.assign(state, normalize({ ...state, explain: v })); saveConfig(state); } }
        else if (['edit perm', 'shell perm', 'net perm'].includes(key)) {
          const v = await ask('   ' + key + ' (allow/ask): ');
          if (['allow', 'ask'].includes(v)) { setPermissions(state, approved, { [permissionKeys[key.split(' ')[0]]]: v }); saveConfig(state); }
        }
        else if (key === 'memory') { const v = await ask('   memory (on/off): '); if (['on', 'off'].includes(v)) { Object.assign(state, normalize({ ...state, memory: v === 'on' })); saveConfig(state); } }
        else if (key === 'humanizer') { const v = await ask('   humanizer (on/off): '); if (['on', 'off'].includes(v)) { Object.assign(state, normalize({ ...state, humanize: v === 'on' })); saveConfig(state); } }
        say(green('   Saved.'));
      } catch (err) { say(red('   ' + err.message)); }
      busy = false;
      return afterTask();
    }
    if (input === '/clear') return commands['/clear']();
    if (input === '/provider' || input.startsWith('/provider ')) {
      const arg = input.slice(9).trim();
      const names = providerNames(state);
      const switchTo = async name => {
        const pick = /^\d+$/.test(name) ? names[Number(name) - 1] : name;
        if (!pick) {
          say(red(`  No provider named ${name || '(empty)'}.`) + T.muted('  choices: ' + (names.join(', ') || '(none yet)')));
          return;
        }
        await switchToProvider(pick);
      };
      if (!arg) {
        // a provider list that shouts the model reads like the model list, so the
        // name leads here and the model is only a dim suffix
        const host = url => String(url ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        say(T.muted('  providers') + (state.provider ? T.muted('   active: ') + T.text(state.provider) : ''));
        if (!names.length) say(yellow('  no providers saved') + T.muted('  · add one: /provider add'));
        const width = Math.max(...names.map(n => n.length), 8);
        names.forEach((n, i) => {
          const p = state.providers[n];
          say('  ' + (n === state.provider ? T.success('* ') : '  ') + T.muted(String(i + 1) + '. ')
            + bold(n.padEnd(width)) + '  ' + T.muted(host(p.baseUrl))
            + T.muted('   ' + (p.model || '(no model)')));
        });
        say(T.muted('  switch: /provider <number>  · add: /provider add  · remove: /provider remove <name>'));
        say(T.muted('  looking for a model instead? that is ') + T.text('/model'));
        return;
      }
      const parts = arg.split(/\s+/);
      const head = parts[0].toLowerCase();
      if (head === 'use') { await switchTo(parts[1] ?? ''); return; }
      if (head === 'remove') {
        if (!parts[1]) { say(T.muted('  usage: /provider remove <name>')); return; }
        if (!state.providers[parts[1]]) { say(red(`  No provider named ${parts[1]}.`)); return; }
        const ok = (await ask(`   remove provider "${parts[1]}" and its key? [y/N] `, { fresh: true, onEof: 'n' })).trim().toLowerCase();
        if (ok !== 'y' && ok !== 'yes') { say(T.muted('   cancelled.')); return; }
        const next = removeProvider(state, parts[1]);
        if (!next) { say(red(`  No provider named ${parts[1]}.`)); return; }
        Object.assign(state, normalize(next));
        say(green(`  Removed "${parts[1]}".`) + (state.provider ? T.muted(' Active: ' + state.provider) : T.muted(' No providers left.')));
        if (TUI) drawStatus();
        return;
      }
      if (head === 'add' || head === 'new') {
        busy = true;
        try { await addProviderFlow(parts[1] ?? ''); } finally { busy = false; }
        return afterTask();
      }
      await switchTo(arg);   // bare name or number switches
      return;
    }
    if (input === '/model') { busy = true; try { await pickModel(); } finally { busy = false; } return afterTask(); }
    if (input === '/menu') {
      busy = true;
      let pick = null;
      try {
        pick = await choose('What do you want to do?', [
          { label: 'Change settings', hint: 'permissions, answer length, theme, model', value: '/config' },
          { label: 'Pick a model', hint: 'which AI model does the work', value: '/model' },
          { label: 'Switch or add a provider', hint: 'where your API key lives', value: '/provider' },
          { label: 'Ask before changes, or work freely', hint: 'permissions', value: '/perm' },
          { label: 'See how things are set up', hint: 'model, folder, tokens used', value: '/status' },
          { label: 'Look only, change nothing', hint: 'plan mode', value: '/plan' },
          { label: 'Allow changes again', hint: 'build mode', value: '/build' },
          { label: 'Continue an earlier session', hint: 'pick from saved conversations', value: '/resume' },
          { label: 'Start a fresh conversation', hint: 'the old one stays saved', value: '/new' },
          { label: 'Explain this folder to the agent', hint: 'writes AGENTS.md', value: '/init' },
          { label: 'Change the colors', hint: 'theme', value: '/theme' },
          { label: 'Show every command', hint: 'help', value: '/help' },
          { label: 'Quit', hint: 'your session is saved', value: '/exit' }
        ]);
      } finally { busy = false; }
      if (pick) return handleInner(pick);
      return afterTask();
    }
    if (input === '/plan') { saveSettings({ mode: 'plan' }); say(yellow('Plan mode: read only.')); return; }
    if (input === '/build') { saveSettings({ mode: 'build' }); say(green('Build mode: real changes.')); return; }
    if (input === '/reason') {
      saveSettings({ reasoning: state.reasoning === 'high' ? 'low' : 'high' });
      say(dim('Reasoning effort: ' + state.reasoning));
      if (TUI) drawStatus();
      return;
    }
    if (input === '/perm' || input.startsWith('/perm ')) {
      const arg = input.slice(5).trim();
      const apply = (patch, msg) => {
        setPermissions(state, approved, patch);
        saveConfig(state);
        say(green(msg));
        if (TUI) drawStatus();
      };
      if (arg === 'auto') return apply({ permEdit: 'allow', permShell: 'allow' }, 'Permissions: edits and shell run without asking.');
      if (arg === 'safe') return apply({ permEdit: 'ask', permShell: 'ask' }, 'Permissions: edits and shell ask first.');
      const parts = arg.split(/\s+/);
      if (parts[0] === 'edit' && ['allow', 'ask'].includes(parts[1])) {
        return apply({ permEdit: parts[1] }, `Edit permission: ${parts[1]}.`);
      }
      if (parts[0] === 'shell' && ['allow', 'ask'].includes(parts[1])) {
        return apply({ permShell: parts[1] }, `Shell permission: ${parts[1]}.`);
      }
      if (!arg && (TUI || canPickInteractive())) {
        busy = true;
        let pick = null;
        try {
          const now = effective('edit') === 'ask' && effective('shell') === 'ask' ? 'safe' : effective('edit') === 'allow' && effective('shell') === 'allow' ? 'auto' : '';
          pick = await choose('Should it ask before it changes files or runs commands?', [
            { label: 'Ask first', hint: 'you approve every change, safest when starting out', value: 'safe', current: now === 'safe' },
            { label: 'Work freely', hint: 'no questions, faster for people who trust it', value: 'auto', current: now === 'auto' },
            { label: 'Choose one by one', hint: 'opens settings', value: 'custom', current: !now }
          ]);
        } finally { busy = false; }
        if (pick === 'safe') apply({ permEdit: 'ask', permShell: 'ask' }, 'Permissions: edits and shell ask first.');
        if (pick === 'auto') apply({ permEdit: 'allow', permShell: 'allow' }, 'Permissions: edits and shell run without asking.');
        if (pick === 'custom') return handleInner('/config');
        return afterTask();
      }
      say(T.muted('  ── permissions ──'));
      say('  ' + T.muted('edit') + '   ' + T.text(effective('edit')) + T.muted('  (write_file, edit_file, delete_file)'));
      say('  ' + T.muted('shell') + '   ' + T.text(effective('shell')));
      say('  ' + T.muted('granted this session') + '  ' + T.text([...approved].join(', ') || 'none'));
      say('');
      say('  ' + T.muted('/perm auto') + '   never ask (saved)');
      say('  ' + T.muted('/perm safe') + '   ask for edits and shell (saved)');
      say('  ' + T.muted('/perm edit allow|ask   /perm shell allow|ask'));
      return;
    }
    if (input === '/memory' || input.startsWith('/memory ')) {
      const arg = input.split(/\s+/)[1];
      if (arg === 'on' || arg === 'off') {
        Object.assign(state, normalize({ ...state, memory: arg === 'on' }));
        saveConfig(state);
        say(arg === 'on'
          ? green('Memory: on') + dim(' - durable facts are recalled before tasks and stored after real work.')
          : yellow('Memory: off') + dim(' - nothing is recalled or stored.'));
        if (TUI) drawStatus();
        return;
      }
      busy = true;
      const provider = getMemoryProvider(state);
      if (!provider) { say(yellow('Memory is off.') + dim(' Turn it on with /memory on')); busy = false; return afterTask(); }
      const ok = await ICMAdapter.available();
      say(ok ? green('Memory: on') + dim(` via ${provider.name}.`) : yellow('Memory: provider not installed.') + dim(' Install icm to enable.'));
      busy = false;
      return afterTask();
    }
    if (input === '/status') {
      const onOff = v => v === false ? T.muted('off') : T.success('on');
      const askState = v => v === 'allow' ? T.success('always allowed') : T.text('asks first');
      say(T.muted('  ── Current status ──'));
      say('  ' + T.muted('model     ') + T.text(state.model) + T.muted('  at ' + (state.provider || 'default provider')));
      say('  ' + T.muted('address   ') + T.text(state.baseUrl));
      say('  ' + T.muted('mode      ') + (mode === 'plan'
        ? T.text('plan') + T.muted(' (read only, changes nothing)')
        : T.text('build') + T.muted(' (may change files)')) + T.muted('  change: /build or /plan'));
      say('  ' + T.muted('allow     ') + T.muted('edit files ') + askState(effective('edit'))
        + T.muted(' · run commands ') + askState(effective('shell'))
        + T.muted(' · use internet ') + (effective('net') === 'ask' ? T.text('asks first') : T.success('always allowed'))
        + T.muted('  change: /perm auto'));
      say('  ' + T.muted('memory    ') + onOff(state.memory) + T.muted(' (notes from earlier sessions)')
        + T.muted('  change: /memory'));
      say('  ' + T.muted('humanizer ') + onOff(state.humanize) + T.muted(' (natural wording in html/md)')
        + T.muted('  change: /humanizer'));
      say('  ' + T.muted('detail    ') + T.text(state.explain) + T.muted(' (how long answers are)')
        + T.muted('  change: /depth'));
      say('  ' + T.muted('thinking  ') + T.text(state.reasoning === 'high' ? 'deeper (slower, costs more)' : 'normal')
        + T.muted('  change: /reason'));
      say('  ' + T.muted('mcp       ') + T.text(mcpConfigured() ? 'extra tools active' : 'no extra tools'));
      const spent = (usage.input || 0) + (usage.output || 0);
      say('  ' + T.muted('tokens    ') + T.text(spent
        ? usage.input + ' in / ' + usage.output + ' out  (this session ' + kfmt(sessionTokens) + ')'
        : '0 so far in this session'));
      say(T.muted('  price depends on your provider; /status shows the raw counts'));
      say('  ' + T.muted('session   ') + T.text(sessionId ?? 'not saved yet'));
      say('  ' + T.muted('folder    ') + T.path(shortPath(process.cwd())));
      say(T.muted('  change model: /model   change provider: /provider   all commands: /help'));
      return;
    }
    if (input === '/acp' || input.startsWith('/acp ')) {
      // people type "ineed acp" here, which used to become a task for the model:
      // answer the real question instead, from the same scan the cli uses
      const { detect } = await import('./acp.js');
      const list = detect();
      say(dim('  agents ineed can drive') + dim('  no API key, each keeps its own sign-in'));
      for (const a of list) {
        say('  ' + (a.found ? T.success('✓') : T.muted('·')) + ' ' + bold(a.short.padEnd(5)) + dim(a.id.padEnd(12)) + (a.found ? T.text(a.why) : T.muted('not installed')));
      }
      const ready = list.filter(a => a.found);
      say(dim(ready.length
        ? '  use one with /model (ids look like ' + ready[0].short + ':…) or exit and run: ineed acp ' + ready[0].short
        : '  install one from a terminal: ineed acp <agent>   (it offers to run the installer)'));
      return afterTask();
    }
    if (input === '/copy' || input.startsWith('/copy ')) {
      // the terminal's own selection is captured while mouse mode is on, so give
      // the answer a way out: OSC 52 to the system clipboard, and a file always
      const arg = input.split(/\s+/)[1] ?? '';
      const all = arg === 'all';
      const transcript = () => {
        // the TUI keeps the screen buffer; a plain session only has the history
        if (TUI && chatLines.length) return chatLines.map(l => plain(l)).join('\n');
        return history.map(m => (m.role === 'user' ? '> ' : '') + String(m.content ?? '')).join('\n\n');
      };
      const body = all
        ? transcript().trim()
        : (lastAnswer || chatLines.slice(-20).map(l => plain(l)).join('\n') || transcript().trim()).trim();
      if (!body) { say(dim('  nothing to copy yet.')); return afterTask(); }
      // beside the config, so a custom INEED_CONFIG_DIR keeps test runs separate
      const file = path.join(process.env.INEED_CONFIG_DIR || path.join(os.homedir(), '.ineedcodes'), 'last-copy.txt');
      let saved = false;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body + '\n');
        saved = true;
      } catch {}
      // OSC 52 works in Windows Terminal, iTerm2, kitty, WezTerm and most modern
      // terminals; where it is ignored the file path is the way out
      // a classic console would print the escape itself; the file is the way out there
      if (!legacyConsole && process.stdout.isTTY) {
        try {
          process.stdout.write('\x1b]52;c;' + Buffer.from(body, 'utf8').toString('base64') + '\x07');
        } catch {}
      }
      say(green('  copied') + dim((all ? ' the whole conversation' : ' the last answer') + ' to the clipboard')
        + (saved ? dim('   also saved to ' + file) : ''));
      if (TUI) drawStatus();
      return afterTask();
    }
    if (input === '/mouse') {
      Object.assign(state, normalize({ ...state, mouse: !state.mouse }));
      try { saveConfig(state); } catch {}
      if (TUI) screen.mouse(state.mouse);
      say(dim(state.mouse
        ? '  mouse capture on: wheel scrolls, but the terminal cannot select text (use /copy)'
        : '  mouse capture off: select and copy with the terminal as usual'));
      return afterTask();
    }
    if (input === '/compact') {
      bindHistory();
      busy = true;
      say(dim('   Compacting conversation...'));
      const before = history.reduce((n, m) => n + (m.content?.length ?? 0) + 24, 0);
      // its own controller: without one, Ctrl+C here quit the app mid-compaction
      const cop = new AbortController();
      activeOp = cop;
      try {
        history = await compactHistory(state, history, { force: true, signal: cop.signal, onNote: n => say(dim('  ◇ ' + n)) });
      } catch (err) {
        busy = false;
        say(cop.signal.aborted ? dim('   Compaction cancelled.') : red('  ✗ ' + String(err?.message ?? err)));
        return afterTask();
      } finally {
        if (activeOp === cop) activeOp = null;
      }
      const after = history.reduce((n, m) => n + (m.content?.length ?? 0) + 24, 0);
      say(after < before ? green(`   Compact: ${(before / 1024).toFixed(1)}k -> ${(after / 1024).toFixed(1)}k chars.`) : dim('   Conversation too small to compact further.'));
      busy = false;
      return afterTask();
    }
    if (input === '/depth' || input.startsWith('/depth ')) {
      const arg = input.split(/\s+/)[1];
      if (['short', 'normal', 'deep'].includes(arg)) {
        Object.assign(state, normalize({ ...state, explain: arg }));
        saveConfig(state);
        say(green('Explanation depth: ' + arg));
      } else {
        say(T.muted('  ── explanation depth ──'));
        say('  ' + T.muted('/depth short') + '   results only');
        say('  ' + T.muted('/depth normal') + ' what changed and why (default)');
        say('  ' + T.muted('/depth deep') + '   reasoning, trade-offs, ruled-out paths');
      }
      return;
    }
    if (input === '/humanizer' || input.startsWith('/humanizer ')) {
      const arg = input.split(/\s+/)[1];
      if (arg === 'on' || arg === 'off') {
        Object.assign(state, normalize({ ...state, humanize: arg === 'on' }));
        saveConfig(state);
        say(arg === 'on'
          ? green('Humanizer: on') + dim(' - web pages and posts get a natural-writing pass after they are written.')
          : yellow('Humanizer: off') + dim(' - files are written exactly as the model produces them.'));
        return;
      }
      say(T.muted('  ── humanizer ──'));
      say('  ' + T.muted('status') + '      ' + T.text(state.humanize === false ? 'off' : 'on'));
      say('  ' + T.muted('scope') + '      ' + T.text('.html .htm .md .txt (web pages, posts, docs)'));
      say('  ' + T.muted('never touches') + '  ' + T.text('code, tags, attributes, URLs, JSON, technical values'));
      say('  ' + T.muted('toggle') + '      ' + T.text('/humanizer on | /humanizer off'));
      return;
    }
    if (input === '/boost cancel') {
      if (!lastBoost) { say(dim('No boost run to cancel.')); return; }
      const { dir, branch } = lastBoost;
      boost.cleanupBoost(process.cwd(), dir, branch);
      lastBoost = null;
      say(yellow('Boost worktree and branch removed.'));
      return;
    }
    if (input === '/boost' || input.startsWith('/boost ')) {
      const objective = input.slice(6).trim();
      if (!objective) {
        say(T.muted('  ── boost: isolated execution in a git worktree ──'));
        say('  ' + T.muted('/boost <objective>') + '  run the task away from your tree, review, then merge');
        say('  ' + T.muted('/boost cancel') + '        remove the last boost worktree');
        return;
      }
      busy = true;
      startWork('Boosting');   // boost owns its own working line: nothing else stops it
      try {
        if (!boost.boostAvailable(process.cwd())) { say(yellow('Boost needs a git repository (with a commit).')); return; }
        const b = boost.startBoost(process.cwd());
        if (!b.ok) { say(red('Boost failed: ' + b.error)); return; }
        lastBoost = b;
        say(cyan(`  ⚡ boost ${b.branch}`) + dim(` worktree at ${b.dir}`));
        const res = await runObjective(state, objective, b.dir, [], hooksForRun(), { skipMemory: true });
        say((res.aborted ? yellow('  ■ Stopped') : green('  ⚡ Boost task done')) + dim(` in ${b.branch}`));
        const c = boost.commitBoost(b.dir, 'boost: ' + objective.slice(0, 80));
        if (c && c.empty && c.ignored?.length) {
          // keeping it means keeping it: this used to fall through to the cleanup
          // below and delete the very files the message had just named
          say(yellow('  only ignored files changed: ' + c.ignored.slice(0, 5).join(', '))
            + T.muted('  keeping the worktree at ' + b.dir));
          return;
        }
        if (c && c.empty) {
          say(T.muted('  nothing changed, no commit made'));
          boost.cleanupBoost(process.cwd(), b.dir, b.branch);
          lastBoost = null;
          return;
        }
        if (!c.ok) {
          say(red('  boost commit failed: ' + (c.error || 'unknown')));
          say(dim('Worktree kept: ' + b.dir + ' (' + b.branch + '). Commit there by hand, or /boost cancel removes it.'));
          return;
        }
        const d = boost.boostDiff(b.dir, b.base);
        if (!d.ok) {
          say(red('  boost diff failed: ' + d.error));
          say(dim('Worktree kept: ' + b.dir + ' (' + b.branch + '). /boost cancel removes it.'));
          return;
        }
        if (d.files.length) {
          say(T.muted('  ── boost changes ──'));
          if (d.stat) say(T.muted('  ' + trunc(String(d.stat).split('\n').pop() ?? '', 100)));
          for (const f of d.files) say('  ' + T.path(f));
          const a = await ask(`   [y] merge into ${boost.currentBranch(process.cwd())} · [n] keep worktree: `, { fresh: true, onEof: 'n' });
          if (/^y/i.test(a.trim())) {
            const m = boost.mergeBoost(process.cwd(), b.branch);
            if (m.ok) { say(green('Merged into your branch.')); boost.cleanupBoost(process.cwd(), b.dir, b.branch); lastBoost = null; }
            else { say(red('Merge conflict, worktree kept: ' + m.out)); }
          } else {
            say(dim('Worktree kept: ' + b.dir + ' (' + b.branch + '). /boost cancel removes it.'));
          }
        }
      } catch (err) {
        say(red('  ✗ boost failed: ' + err.message));
      } finally {
        stopWork();
        busy = false;
        await afterTask();
      }
      return;
    }
    if (input === '/skills' || input.startsWith('/skills ')) {
      const kw = devKeyword();
      const arg = input.slice(7).trim();
      // the keyword may ride along ("/skills my-secret-kw", "/skills sqli my-secret-kw"):
      // strip it so the remainder is the actual skill name to look up
      const argClean = kw ? arg.split(kw).join('').trim() : arg;
      if (argClean) {
        const s = findSkill(argClean, process.cwd(), input);
        if (s) {
          say(T.muted(`  ── skill ${s.name} ──`) + T.muted(` (${s.scope}${s.gated ? ', gated' : ''})`));
          say('  ' + T.text(s.description));
          say('');
          say(T.muted('  instructions:'));
          for (const l of s.instructions.slice(0, 1_500).split('\n').slice(0, 40)) say('  ' + T.text(l));
          say(T.muted('Say "use ' + s.name + ' to ..." and the agent follows them.'));
          if (s.gated) say(T.warning('  ⚠ use responsibly: only on targets you are authorized to test.'));
        }
        else say(red(`No skill named ${argClean}.`));
        return;
      }
      // listing: once a keyword is configured (ineed unlock / INEED_DEV_KEYWORD),
      // /skills reveals gated skills. With no keyword, they stay hidden.
      const objective = kw ? (input.includes(kw) ? input : kw) : input;
      const all = listSkills(process.cwd(), objective);
      const gated = all.filter(x => x.gated).length;
      const open = all.filter(x => !x.gated);
      say(open.length ? open.map(s => `  ${cyan(s.name)} ${dim('(' + s.scope + ')')} ${s.description}`).join('\n') : yellow('No skills installed.'));
      if (gated > 0) {
        say(dim(`  (+${gated} gated security skills visible with your unlock keyword)`));
        say(T.warning('  ⚠ use responsibly: only on systems you are authorized to test.'));
      } else if (!kw) {
        say(dim(`  Optional security pack is opt-in. Run ${bold('ineed skills-sync')} to download it, then ${bold('ineed unlock')} to set a keyword that reveals it.`));
      } else {
        say(dim(`  Security pack not installed (or still locked). Run ${bold('ineed skills-sync')}, then mention your unlock keyword in a task.`));
      }
      return;
    }
    if (input === '/new') {
      resetAgents();
      let code = null;
      if (history.length) {
        code = checkpoint();
        if (!code) return;
      }
      history = [];
      sessionId = null;
      say(code
        ? green('New session started.') + dim(` The old one is saved as ${code}. /resume ${code} brings it back.`)
        : green('New session started.'));
      if (TUI) { chatLines.length = 0; redrawChat(); drawStatus(); }
      return;
    }
    if (input === '/resume' || input.startsWith('/resume ')) {
      resetAgents();
      const codeArg = input === '/resume' ? '' : input.slice(8).trim();
      busy = true;
      const list = listSessions();
      if (!list.length) { say(yellow('No saved sessions yet.')); busy = false; return afterTask(); }
      if (codeArg) {
        const s = loadSession(codeArg);
        if (s?.history?.length) {
          history = s.history;
          historyRoute = s.route ?? null;
          sessionId = s.id;
          renderHistory(s.history);
          say(green(`Resumed ${s.id} (${Math.floor(s.history.length / 2)} turns). Continue where we left off.`));
        } else say(red(`No session with code ${codeArg}. Check /resume for the list of codes.`));
        busy = false;
        return afterTask();
      }
      let pick = '';
      if (TUI) {
        // arrow-key selection; typing anything falls back to the code prompt
        const labels = list.slice(0, 8).map(s =>
          `${s.id}  ${Math.floor((s.history?.length ?? 0) / 2)} turns  ` +
          trunc(String(s.history?.find(m => m.role === 'user')?.content ?? '').replaceAll('\n', ' '), 46));
        const idx = await pickFromList(labels);
        if (idx === null) { busy = false; return afterTask(); }   // Esc cancels
        pick = list[idx].id;
      } else {
        list.slice(0, 8).forEach((s, i) => {
          const first = String(s.history?.find(m => m.role === 'user')?.content ?? '').replaceAll('\n', ' ').slice(0, 70);
          say(`   ${s.id}  ·  ${Math.floor((s.history?.length ?? 0) / 2)} turns  ·  ${first}`);
        });
        pick = await ask('   Resume which? (code, e.g. 1425-0609, empty = newest): ');
      }
      const s = pick ? loadSession(pick.trim()) : list[0];
      if (s?.history?.length) {
        history = s.history;
        historyRoute = s.route ?? null;
        sessionId = s.id;
        renderHistory(s.history);
        say(green(`Resumed ${s.id} (${Math.floor(s.history.length / 2)} turns). Continue where we left off.`));
        if (TUI) redrawChat();
      } else say(red(`No session with code ${pick}. Check the list above.`));
      busy = false;
      return afterTask();
    }
    if (input === '/mcp' || input === '/mcp reload') {
      if (!mcpConfigured()) {
        say(yellow('No MCP servers configured.') + dim(' Add them to ~/.ineedcodes/mcp.json, e.g.: {"context7":{"command":"npx","args":["-y","@upstash/context7-mcp"]}}'));
        return;
      }
      busy = true;
      let mgr = null;
      try {
        const { McpManager } = await import('./mcp.js');
        mgr = new McpManager();
        const errors = await mgr.loadFromConfig();
        for (const e of errors) say(red('  ✗ ' + e));
        const tools = await mgr.allTools();
        if (tools.length) {
          say(green(`  ${mgr.servers.size} MCP server(s), ${tools.length} tool(s):`));
          for (const t of tools) say('  ' + cyan(t.name) + gray(' ' + trunc(t.description, 90)));
        } else if (!errors.length) {
          say(yellow('  Servers connected but exposed no tools.'));
        }
      } catch (err) { say(red('  ✗ ' + err.message)); }
      finally { mgr?.killAll(); }
      busy = false;
      return afterTask();
    }
    if (input === '/setup') {
      // reconfigure the active provider (add or update it), keep the other
      // saved providers untouched
      busy = true;
      try {
        const prof = await inPlainSetup(() => wizard(ask, { save: false }));
        const next = addProvider(state, state.provider || 'default', prof);
        if (!next) throw new Error('could not save the provider');
        Object.assign(state, normalize(next));
        mode = state.mode;
        setTheme(state.theme);
        say(green('Ready. ' + state.provider + ' -> ' + state.model));
        if (TUI) layout();
      } catch {
        busy = false;
        say(red('Setup aborted. Nothing changed.'));
        // a hidden answer that was cancelled stays in rl.line, and the next
        // prompt would paint it in the clear
        clearQuestionLine();
        return afterTask();
      }
      busy = false;
      return afterTask();
    }
    if (input === '/reset') {
      busy = true;
      try {
        const c = await inPlainSetup(async () => await confirmReset(ask) ? wizard(ask, { modelSuffix: '' }) : null);
        if (c) {
          Object.assign(state, c);
          approved.clear();
          mode = state.mode;
          setTheme(state.theme);
          say(green('Ready. ' + state.model));
          if (TUI) layout();
        } else say(dim('Cancelled. Nothing was deleted.'));
      } catch (err) {
        say(red(err.aborted ? 'Setup cancelled. Nothing changed.' : 'Could not save setup. Nothing changed.'));
        clearQuestionLine();
      }
      busy = false;
      return afterTask();
    }
    if (input === '/init') {
      // explicit user command: scan this folder and write AGENTS.md. Pure
      // filesystem work, so it runs even without a reachable provider; it is
      // the user's own action, so plan mode (which restricts the agent) allows it.
      busy = true;
      try {
        const r = runInit(process.cwd());
        say(green(r.updated ? '  AGENTS.md updated.' : '  AGENTS.md created.')
          + dim(`  scanned ${r.scanned} file${r.scanned === 1 ? '' : 's'} -> ${shortPath(r.wrote)}`));
        if (TUI) drawStatus();
      } catch (err) { say(red('  ✗ ' + err.message)); }
      busy = false;
      return afterTask();
    }
    // beginner shortcut: the common words work without the slash, so nobody has
    // to memorize /provider or /model before their first task
    const shortcut = shortcutCommand(input);
    if (shortcut) return handle(shortcut);
    // a command meant for the shell is not a task either
    if (/^ineed\b/i.test(input)) {
      const hint = /\bacp\b/i.test(input)
        ? '  that is a shell command. Inside a session: /acp lists the agents, /model picks one.'
        : '  that is a shell command. Open another terminal for it, or type /help for what works here.';
      say(yellow(hint));
      return afterTask();
    }
    // /stop with nothing running is not an unknown command
    if (input === '/stop' || input === 'stop') { say(dim('  nothing is running right now.')); return afterTask(); }
    // a slash command that matched nothing is a typo, not a task: sending it to the
    // model costs money and can end in a tool call the user never asked for
    if (input.startsWith('/') && !input.includes(' ')) {
      say(red('  unknown command: ' + input) + dim('  /help lists them all.'));
      return afterTask();
    }
    return runTask(input);
  }

  // exact single words (plus arguments for provider/model/perm/theme/etc) map to commands;
  // anything longer stays a real task, because "plan my week" is not a command
  function shortcutCommand(text) {
    const raw = String(text).trim();
    if (!raw) return null;
    const parts = raw.split(/\s+/);
    const word = parts[0].toLowerCase();
    const rest = parts.slice(1).join(' ');

    const lower = raw.toLowerCase();
    if (lower === 'ganti model' || lower === 'pilih model') return '/model';
    if (lower === 'ganti provider' || lower === 'pilih provider') return '/provider';

    const one = {
      help: '/help', '?': '/help', help2: '/help',
      status: '/status', model: '/model', models: '/model',
      provider: '/provider', providers: '/provider',
      memory: '/memory', humanizer: '/humanizer', perm: '/perm', permission: '/perm', izin: '/perm',
      plan: '/plan', build: '/build', depth: '/depth', reason: '/reason',
      theme: '/theme', tema: '/theme', skills: '/skills', init: '/init', compact: '/compact',
      new: '/new', clear: '/clear', cls: '/clear', bersihkan: '/clear',
      reset: '/reset', setup: '/setup', config: '/config', settings: '/config', setting: '/config', pengaturan: '/config', atur: '/config',
      exit: '/exit', quit: '/exit', q: '/exit', ':q': '/exit', ':q!': '/exit',
      keluar: '/exit', bye: '/exit', stop: '/stop', mcp: '/mcp', boost: '/boost',
      bantuan: '/help', menu: '/menu', tolong: '/help'
    };
    if (one[word] && !rest) return one[word];

    const withArgs = {
      provider: '/provider',
      providers: '/provider',
      model: '/model',
      models: '/model',
      perm: '/perm',
      permission: '/perm',
      izin: '/perm',
      theme: '/theme',
      tema: '/theme',
      reason: '/reason',
      depth: '/depth',
      memory: '/memory',
      humanizer: '/humanizer',
      skills: '/skills',
      boost: '/boost',
      resume: '/resume',
      config: '/config'
    };
    if (withArgs[word] && rest) return withArgs[word] + ' ' + rest;
    return null;
  }

  const plainPrompt = () => {
    if (closed || rlClosed) return;   // a closed readline cannot take a prompt
    // the branch is context, not a headline: its last name part only, and none
    // on main, so a long branch never eats the line you are typing on
    const full = currentBranch(process.cwd());
    const branch = full && !['main', 'master'].includes(full) ? full.split('/').pop() : null;
    const tok = usage.input || usage.output ? ` ${usage.output >= 1000 ? (usage.output / 1000).toFixed(1) + 'k' : usage.output} tok` : '';
    rl.setPrompt(`[${mode}/${state.reasoning}] ${bold(green('ineed'))}${branch ? ' ' + gray('(' + branch + ')') : ''}${tok} ${green(legacyConsole ? '>' : '❯')} `);
    // keep the cursor where the user left it: text typed during the task stays
    // editable at its end instead of new keys landing at the start of it
    rl.prompt(true);
  };

  const printWelcome = () => {
    const lines = fresh
      ? [
          green(bold('Welcome to ineed!')),
          '  You are all set: any OpenAI-compatible provider, any folder.',
          '  Type what you want in normal language, for example:',
          dim('    "create an animated landing page in this folder"'),
          dim('    "fix the failing tests and tell me what was wrong"'),
          dim('    "explain this repository like I am a beginner"'),
          '  ' + dim('Not sure what to do? Type ') + bold('menu') + dim(' and pick with the arrow keys.'),
          '  ' + dim('Settings: /config · ask first or work freely: /perm · all commands: /help')
        ]
      : [
          dim('Type what you want. ') + bold('menu') + dim(' shows what you can do, /help lists every command.')
            + (effective('edit') === 'ask' || effective('shell') === 'ask' ? dim(' Edits and shell ask first: /perm auto to relax.') : '')
        ];
    for (const l of lines) say(l);
    // an old config may still point at the retired built-in gateway: say so
    // instead of letting the first task fail with "fetch failed" four times.
    // The config itself is left alone.
    if (usesBuiltinGateway(state)) {
      say(yellow('  The ineed gateway (' + state.baseUrl + ') is not available.')
        + ' Bring your own key: ' + bold('/provider add') + dim(' (or /provider to switch to a saved one)'));
    }
  };

  // ── plain REPL mode (pipes, tests, NO_COLOR) ──
  if (!TUI) {
    rl.on('SIGINT', () => {
      if (activeRun) { activeRun.abort(); console.log(dim('\nStopping...')); return; }
      const now = Date.now();
      if (now - lastSigint < 3000) return doExit();
      lastSigint = now;
      console.log(dim('\n(Ctrl+C again to exit)'));
      rl.prompt();
    });
    handleRef = handle;
    pumpHeld();
    // big ANSI-shadow logo wraps on narrow terminals (Windows default 120 is fine,
    // but small windows and split panes are not): fall back to the one-line banner
    const cols = process.stdout.columns || 80;
    if (cols >= 47) console.log(logo());
    else console.log(green(bold('ineed')) + dim(` v${VERSION}`));
    // keep the info tail short so the banner never wraps into a broken layout
    console.log(BANNER() + dim(trunc(` · ${state.model} · ${process.cwd()}`, Math.max(10, cols - 48))));
    if (process.platform === 'win32' && !windowsAnsi && state.tui !== false) {
      console.log(dim('  tip: for the full-screen UI open this folder in Windows Terminal, or set "tui": true in ~/.ineedcodes/config.json'));
    }
    printWelcome();
    plainPrompt();
    return;
  }

  let chatTop = 1, chatBot = 0;   // scroll region rows (conversation viewport)
  let statusRow = 0;              // bottom bar: model / reasoning / working dir
  let composerTop = 0;            // top row of the composer panel
  let composerRows = 5;           // top pad + text rows + bottom pad
  let workRow = 0;                // live working-status row (just above composer)
  let viewStart = 0;              // absolute top line of the viewport while scrolled back
  let followTail = true;

  // ── slash command menu: filters while you type / ──
  const SLASH_COMMANDS = [
    { cmd: '/menu', desc: 'everything you can do, pick with the arrow keys' },
    { cmd: '/model', desc: 'pick a model from your provider' },
    { cmd: '/provider', desc: 'list, switch, add or remove API providers' },
    { cmd: '/plan', desc: 'plan mode: read only' },
    { cmd: '/build', desc: 'build mode: real changes (default)' },
    { cmd: '/reason', desc: 'toggle reasoning low/high' },
    { cmd: '/perm', desc: 'permissions: /perm auto | /perm safe' },
    { cmd: '/boost', desc: 'isolated git-worktree run: /boost <objective>' },
    { cmd: '/config', desc: 'show and change settings' },
    { cmd: '/memory', desc: 'memory status, /memory on|off' },
    { cmd: '/mcp', desc: 'list MCP servers and tools' },
    { cmd: '/skills', desc: 'list installed skills' },
    { cmd: '/init', desc: 'scan this folder and write AGENTS.md' },
    { cmd: '/humanizer', desc: 'natural-writing pass on/off' },
    { cmd: '/status', desc: 'session overview' },
    { cmd: '/compact', desc: 'shrink conversation into a checkpoint' },
    { cmd: '/depth', desc: 'answer depth: short|normal|deep' },
    { cmd: '/theme', desc: 'pick a color theme: dark, light, mono, nord, dracula, synthwave' },
    { cmd: '/resume', desc: 'resume a saved session' },
    { cmd: '/new', desc: 'start a fresh session' },
    { cmd: '/clear', desc: 'forget this conversation' },
    { cmd: '/cls', desc: 'clear conversation (same as /clear)' },
    { cmd: '/setup', desc: 'redo provider setup' },
    { cmd: '/help', desc: 'all commands' },
    { cmd: '/exit', desc: 'quit' }
  ];
  let menuOpen = false;
  let menuItems = [];
  let menuSelected = 0;
  let menuDrawnRows = 0;

  // first row a floating list/menu may occupy: while the working line is up it
  // must stay visible, so floats anchor above it
  const composerAnchor = () => (working ? composerTop - 1 : composerTop);

  // lowest row the conversation may paint: keeps the working line and any open
  // floating menu clear of streaming output
  const chatFloor = () => {
    const base = composerAnchor() - 1;
    const lift = menuOpen
      ? Math.min(menuItems.length, Math.max(3, composerAnchor() - chatTop - 1))
      : pickerActive
        ? Math.min(pickerItems.length, Math.max(3, composerAnchor() - chatTop - 1))
        : 0;
    return Math.max(chatTop, base - lift);
  };

  function drawMenu() {
    menuDrawnRows = 0;
    if (!menuOpen || !menuItems.length) return;
    const anchor = composerAnchor();        // menu floats just above the composer
    const maxShow = Math.min(menuItems.length, Math.max(3, anchor - chatTop - 1));
    if (anchor - maxShow < 1) return;       // terminal too small for a float
    const start = Math.max(0, Math.min(menuSelected - Math.floor(maxShow / 2), menuItems.length - maxShow));
    const w = Math.min(process.stdout.columns || 80, 64);
    let buf = '';
    for (let i = 0; i < maxShow; i++) {
      const item = menuItems[start + i];
      const sel = start + i === menuSelected;
      const label = (sel ? T.accent('› ') : '  ') + T.accent(item.cmd) + ' ' + T.muted(trunc(item.desc, w - 24));
      buf += `\x1b[${anchor - maxShow + i};1H\x1b[2K` + label;
    }
    menuDrawnRows = maxShow;
    process.stdout.write(buf);
  }

  function clearMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menuItems = [];
    menuSelected = 0;
    menuDrawnRows = 0;
    chatBot = chatFloor(); // give the chat its rows back, repaint the menu zone
    redrawChat();
    drawInputBox();
    scrollRegion();
  }

  function updateMenu(typed) {
    const q = typed.toLowerCase();
    const matches = SLASH_COMMANDS.filter(c => c.cmd.startsWith(q) || c.desc.toLowerCase().includes(q));
    if (typed.startsWith('/') && matches.length && matches[0].cmd !== typed) {
      menuOpen = true;
      menuItems = matches;
      menuSelected = 0;
      // lift the chat floor so streaming output can't repaint over the floating menu
      if (menuDrawnRows) redrawChat(); // wipe rows left over from a taller menu
      chatBot = chatFloor();
      drawMenu();
      scrollRegion();
    } else if (menuOpen) {
      clearMenu();
    }
  }

  // live status while a task runs: `• Working (27s · esc to interrupt)`.
  // One compact line between the conversation and the composer; no spinner panel.
  function drawWorking() {
    if (!working || !workRow) return;
    const cols = process.stdout.columns || 80;
    const secs = Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000));
    const bullet = spinnerFrame ?? '•';
    const line = ' ' + T.tool(bullet) + ' ' + T.text(spinnerText ?? 'Working')
      + ' ' + T.muted(`(${secs}s · `) + T.muted('esc to interrupt') + T.muted(')');
    screen.at(workRow, 1);
    screen.clearLine();
    // pad to the full width so the previous frame can never peek through
    process.stdout.write(ansiPad(ansiTrunc(line, cols - 1), cols - 1));
  }

  function startWork(label) {
    if (!TUI) return;
    if (!runStartedAt) runStartedAt = Date.now();   // elapsed belongs to the task
    const wasWorking = working;
    working = true;
    spinnerText = label || 'Working';
    if (workTick) clearInterval(workTick);
    const frames = ['·', '•'];
    let i = 0;
    spinnerFrame = frames[0];
    drawWorking();
    workTick = setInterval(() => {
      spinnerFrame = frames[++i % frames.length];
      drawWorking();
    }, 500);
    // first line-up only: pull the chat floor up so the working row can never
    // overwrite the newest conversation line (bug: history got painted over)
    if (!wasWorking) layout({ clear: false });
  }

  function stopWork() {
    if (workTick) { clearInterval(workTick); workTick = null; }
    spinnerFrame = null;
    spinnerText = null;
    if (working) {
      working = false;
      if (workRow) { screen.at(workRow, 1); screen.clearLine(); }
      // hand the row back to the conversation and repaint it from chatLines
      layout({ clear: false });
    }
  }

  // Composer: one wide flat panel. A thin accent rail on the left, a small `>`
  // prompt marker, input blended straight onto a subtle panel background.
  // No top/right/bottom border, no nested input box, no rounded corners, no pill.
  function drawInputBox() {
    // re-entry guard for BOTH directions: layout() repaints this box and this box
    // asks layout() when its height changes, which used to recurse until the stack
    // died on a pasted line of three or more rows
    if (!composerTop || paintingComposer) return;
    if (setupActive) return;   // the wizard owns the plain screen while it runs
    paintingComposer = true;
    try {
      paintComposer();
    } finally {
      paintingComposer = false;
    }
  }

  function paintComposer() {
    const cols = process.stdout.columns || 80;
    // a staged paste wins the box in both states: it is the next message
    const text = stagedPaste || (busy ? typedAhead : (rl.line ?? ''));
    const width = Math.max(10, cols - 7);          // rail + 2 pad + '> ' + cursor margin
    // the box must keep at least its frame: a computed height of 0 or 1 left a
    // terminal with an empty gap where the field should be
    const want = Math.max(3, composerRowsFor(text, width, cols));
    if (want !== composerRows) {
      composerRows = want;
      layout({ clear: false });   // repositions the region; the paint below uses it
    }
    const textRows = Math.max(1, composerRows - 2);
    const lines = wrapPlain(text, width).slice(-textRows);
    let buf = '';
    const row = (r, content) => {
      // one flat surface: panel background spans the full row, content on top
      const vis = visLen(content);
      buf += `\x1b[${r};1H\x1b[2K` + bgOn('panel') + content + ' '.repeat(Math.max(0, cols - 1 - vis)) + resetOff();
    };
    const rail = working ? fgOn('divider') + '│' + fgOff() : fgOn('focus') + '│' + fgOff();
    row(composerTop, rail);                                        // top pad
    for (let i = 0; i < textRows; i++) {
      const r = composerTop + 1 + i;
      const line = lines[i];
      if (line === undefined) { row(r, rail); continue; }
      const marker = i === 0 ? fgOn('accent') + '>' + fgOff() + ' ' : '  ';
      const body = (i === 0 && !text) ? fgOn('muted') + 'Ask iNeedCodes to do anything' + fgOff() : line;
      row(r, rail + '  ' + marker + body);
    }
    // Bottom pad carries the few facts a person needs while composing, on the
    // right and dim: where am I, is memory on, how much will it ask. Three at
    // most, and dropped one by one when the terminal is narrow.
    const bits = [trunc(shortPath(process.cwd()), 30)];
    if (cols >= 64) bits.push(state.memory ? 'icm on' : 'icm off');
    if (cols >= 84) bits.push(effective('edit') === 'allow' && effective('shell') === 'allow' ? 'perm auto' : 'perm ask');
    const hint = bits.join(' · ');
    const pad = Math.max(0, cols - 2 - visLen(rail) - 1 - visLen(hint));
    row(composerTop + 1 + textRows, rail + ' '.repeat(pad) + fgOn('muted') + hint + fgOff() + ' ');
    // INEED_TUI_DEBUG=1: say what the box thinks it has, on the status row, so a
    // report about a missing field can carry facts instead of a photo
    if (process.env.INEED_TUI_DEBUG && statusRow) {
      const dbg = 'box top=' + composerTop + ' rows=' + composerRows + ' text=' + JSON.stringify(String(text).slice(0, 20));
      process.stdout.write(ansiTrunc('\x1b[' + statusRow + ';1H\x1b[2K' + dbg, cols - 1));
    }
    process.stdout.write(buf);
  }

  function composerRowsFor(text, width, cols) {
    const rows = process.stdout.rows || 24;
    const maxRows = Math.max(3, rows - 3);          // keep chat + status bar visible
    const need = Math.max(3, Math.min(12, wrapPlain(text, width).length));
    return Math.min(need + 2, maxRows);
  }

  // Bottom status: active model, reasoning level, working directory. Real values
  // only; the path is the live cwd with a `~` shorthand inside the home dir.
  function drawStatus() {
    if (!TUI || !statusRow) return;
    const cols = process.stdout.columns || 80;
    let model = trunc(modelTail(state.model), 40);
    const items = ['  ' + T.model(model)];
    if (mode === 'plan') items.push(T.warning('plan'));
    items.push(T.muted(state.reasoning));
    let base = items.join(T.muted('   ')) + T.muted('   ');
    // a very wide terminal can still be beaten by a huge model id: shrink it first
    if (visLen(base) > cols - 10) {
      model = truncMid(model, Math.max(8, cols - 10 - (visLen(base) - visLen(model))));
      base = '  ' + T.model(model) + (mode === 'plan' ? T.muted('   ') + T.warning('plan') : '') + T.muted('   ') + T.muted(state.reasoning) + T.muted('   ');
    }
    const room = Math.max(8, cols - visLen(base) - 1);
    let cwd = shortPath(process.cwd());
    if (visLen(cwd) > room) cwd = truncMid(cwd, room);
    screen.at(statusRow, 1);
    screen.clearLine();
    process.stdout.write(base + T.path(cwd));
  }

  function scrollRegion() {
    screen.region(chatTop, chatBot);
    screen.at(chatBot, 1);
  }

  // drops whatever a cancelled question left on the line, in both modes
  function clearQuestionLine() {
    try { rl.line = ''; } catch {}
    try { stagedPaste = ''; } catch {}
    try { typedAhead = ''; } catch {}
    try { drawInputBox(); } catch {}
    // readline repaints its own buffer: ask it to redraw the now-empty line
    try { rl._refreshLine?.(); } catch {}
  }

  function redrawChat() {
    // build the whole frame in one buffer, then paint once: no flicker.
    // viewStart is an absolute anchor: while scrolled back, new output must not
    // slide the lines the user is reading.
    const vis = chatBot - chatTop + 1;
    if (followTail || viewStart >= chatLines.length - vis) { followTail = true; viewStart = 0; }
    const show = followTail ? chatLines.slice(-vis) : chatLines.slice(viewStart, viewStart + vis);
    let buf = '';
    for (let i = 0; i < vis; i++) {
      buf += `\x1b[${chatTop + i};1H\x1b[2K` + (show[i] ?? '');
    }
    if (!followTail) {
      const back = Math.max(0, chatLines.length - (viewStart + vis));
      const pos = ` ${back} lines back · mouse down to return `;
      buf += `\x1b[${chatTop};${Math.max(1, (process.stdout.columns || 80) - visLen(pos) - 2)}H` + yellow(pos);
    }
    process.stdout.write(buf);
    scrollRegion();
  }

  const SCROLL_STEP = 3; // lines per wheel tick: fine-grained, recent lines stay visible

  function scrollUp(lines = SCROLL_STEP) {
    const vis = chatBot - chatTop + 1;
    if (chatLines.length <= vis) return; // everything already fits
    if (followTail) { viewStart = Math.max(0, chatLines.length - vis - lines); followTail = false; }
    else viewStart = Math.max(0, viewStart - lines);
    redrawChat();
    drawInputBox();
  }

  function scrollDown(lines = SCROLL_STEP) {
    const vis = chatBot - chatTop + 1;
    if (followTail) return;
    viewStart = Math.min(Math.max(0, chatLines.length - vis), viewStart + lines);
    if (viewStart >= chatLines.length - vis) { followTail = true; viewStart = 0; }
    redrawChat();
    drawInputBox();
  }

  // a page at a time for PageUp/PageDown
  const pageStep = () => Math.max(3, (chatBot - chatTop + 1) >> 1);

  function tuiPrint(text) {
    for (const l of wrapLines(String(text), Math.max(10, (process.stdout.columns || 80) - 4))) chatLines.push(l);
    redrawChat();
  }

  function renderHistory(h) {
    if (!TUI) {
      for (const m of h) {
        const c = String(m.content ?? '').replaceAll('\n', ' ').slice(0, 90);
        if (c) console.log('  ' + gray((m.role === 'user' ? 'you: ' : 'ineed: ') + c));
      }
      return;
    }
    if (!tuiReady) return;
    setTimeout(() => {
      for (const m of h) {
        if (m.role === 'user') tuiUserLine(String(m.content ?? ''));
        else if (m.content) tuiPrint(T.muted('  (earlier) ') + T.muted(trunc(String(m.content).replaceAll('\n', ' '), 90)));
      }
      drawStatus();
      scrollRegion();
    }, 0);
  }

  function tuiUserLine(input) {
    for (const l of wrapLines(userBlock(input), Math.max(10, (process.stdout.columns || 80) - 4))) chatLines.push(l);
    redrawChat();
  }

  // ── arrow-key list picker (TUI): a floating list above the composer, like the slash menu ──
  // Returns the index of the picked item, or null when cancelled/answered by typing.
  let pickerActive = false;
  let pickerItems = [];
  let pickerSelected = 0;
  let pickerRows = 0;
  let pickerResolver = null;

  function drawPicker() {
    if (!pickerActive || !pickerItems.length) return;
    const cols = process.stdout.columns || 80;
    const anchor = composerAnchor();
    const maxShow = Math.min(pickerItems.length, Math.max(3, anchor - chatTop - 1));
    if (anchor - maxShow < 1) return;       // terminal too small for a float
    const start = Math.max(0, Math.min(pickerSelected - Math.floor(maxShow / 2), pickerItems.length - maxShow));
    let buf = '';
    for (let i = 0; i < maxShow; i++) {
      const item = pickerItems[start + i];
      const sel = start + i === pickerSelected;
      const label = (sel ? T.accent('› ') : '  ') + T.command(item);
      buf += `\x1b[${anchor - maxShow + i};1H\x1b[2K` + ansiTrunc(label, cols - 1);
    }
    pickerRows = maxShow;
    process.stdout.write(buf);
  }

  function closePicker(restoreChat = true) {
    if (!pickerActive) return;
    pickerActive = false;
    const rowsWiped = pickerRows;
    pickerItems = []; pickerSelected = 0; pickerRows = 0;
    if (restoreChat) { chatBot = chatFloor(); redrawChat(); drawInputBox(); scrollRegion(); }
    else if (rowsWiped) { /* zone repaint happens on next redraw */ }
  }

  function pickFromList(items, initial = 0) {
    return new Promise(resolve => {
      pickerActive = true;
      pickerItems = items;
      pickerSelected = Math.max(0, Math.min(items.length - 1, initial));
      pickerResolver = resolve;
      // lift the chat floor so streaming/approval output cannot paint over the list
      chatBot = chatFloor();
      scrollRegion();
      drawPicker();
    });
  }

  // Geometry: conversation viewport on top, live working line, flat composer,
  // bottom status bar. Everything recomputes on resize; the composer can grow
  // with multiline input and the viewport shrinks to make room.
  const layout = (opts = {}) => {
    const rows = process.stdout.rows || 24;
    statusRow = rows;
    // the staged paste owns the box while it is there: sizing from rl.line alone
    // kept an eight-line paste painted as three rows
    const composerText = stagedPaste || (busy ? typedAhead : (rl.line ?? ''));
    composerRows = composerRowsFor(composerText, Math.max(10, (process.stdout.columns || 80) - 7), (process.stdout.columns || 80));
    // composer spans composerRows rows and must end one above the status bar
    composerTop = Math.max(chatTop + 2, statusRow - composerRows);
    workRow = composerTop - 1;                 // live working line above the composer
    chatTop = 1;                               // full-height conversation, no header
    chatBot = chatFloor();
    if (opts.clear) { screen.at(1, 1); process.stdout.write('\x1b[2J'); }
    redrawChat();
    if (menuOpen) drawMenu();
    if (pickerActive) drawPicker();
    drawWorking();
    drawInputBox();
    drawStatus();
    scrollRegion();
  };

  rl.on('resize', () => layout({ clear: true }));

  // typed-ahead input while busy: echo it inside the input box; slash menu when typing /
  let typedAhead = '';
  let wheelBuf = null;
  // ── bracketed paste (the opencode way) ──
  // The terminal wraps pasted text in ESC[200~ ... ESC[201~. We catch the whole
  // burst atomically so readline never sees it as a run of typed lines, then
  // stage it in the composer as one multi-line block. Enter submits it whole;
  // nothing auto-runs on paste. Terminals without the markers still get the
  // debounce coalescer in dispatchLine as a fallback.
  let stagedPaste = '';        // full pasted block waiting for Enter
  let pasteCapture = null;     // non-null while a paste burst is in flight
  let pasteGuard = null;       // flush a paste whose end marker never arrived
  const finishPaste = () => {
    if (pasteGuard) { clearTimeout(pasteGuard); pasteGuard = null; }
    if (!pasteCapture) return;
    const raw = pasteCapture.discard ? '' : pasteCapture.text;
    pasteCapture = null;
    const clean = String(raw)
      .replace(/\r\n?/g, '\n')                          // normalize newlines
      .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')     // stray CSI sequences
      .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')         // control chars, keep \n
      .replace(/^\n+|\n+$/g, '');
    if (!clean) { drawInputBox(); return; }
    if (askPending) {
      // a raw prompt (approval, /model, /resume...) owns the line: fill it as
      // one line; Enter still submits, nothing runs on paste
      origWrite(clean.replace(/\n+/g, ' '));
      return;
    }
    stagedPaste = clean;
    drawInputBox();
    updateMenu(stagedPaste);
    scrollRegion();
  };
  // keypress events are emitted on the INPUT stream, not the readline interface.
  // readline also listens there and copies printable keys into its line buffer,
  // so SGR mouse fragments (digits, final M/m) leak into the prompt as stray
  // numbers while scrolling. We take over the routing: mouse bytes are decoded
  // here and never reach readline; every other key is forwarded unchanged.
  const readlineKeypress = process.stdin.listeners('keypress');
  process.stdin.removeAllListeners('keypress');
  // a real terminal sends \r for Enter ("return"); a pipe or a script harness
  // sends \n ("enter"). Both must submit, or pasted blocks cannot be sent.
  const ENTER = key => key?.name === 'return' || key?.name === 'enter';
  process.stdin.on('keypress', (ch, key) => {
    if (!key) return;
    const forward = () => { for (const fn of readlineKeypress) fn.call(process.stdin, ch, key); };
    // paste markers first: they must not reach the mouse decoder or readline
    if (key.sequence === '\x1b[200~') {
      pasteCapture = { text: '' };
      pasteGuard = setTimeout(finishPaste, 3000);   // end marker lost: flush anyway
      return;
    }
    if (key.sequence === '\x1b[201~') { finishPaste(); return; }
    if (pasteCapture) {
      // swallow the whole burst: accumulate raw text, feed nothing to readline
      pasteCapture.text += ENTER(key) ? '\n' : (key.sequence ?? ch ?? '');
      return;
    }
    // SGR mouse arrives in pieces: ESC[< then digits/; then final M/m
    if (key.sequence === '\x1b[<') { wheelBuf = ''; return; }
    if (wheelBuf !== null) {
      const cstr = String(ch);
      if (/^[0-9;]+$/.test(cstr)) { wheelBuf += cstr; return; }
      if (cstr === 'M' || cstr === 'm') {
        const btn = Number(wheelBuf.split(';')[0]);
        if (btn === 64) scrollUp();
        else if (btn === 65) scrollDown();
        wheelBuf = null;
        return;
      }
      // not a mouse continuation: recover instead of swallowing every keypress
      wheelBuf = null;
      // fall through to normal key handling
    }
    // keyboard scrollback: PageUp/PageDown, shift+arrows.
    // Old conversation stays readable while a task streams below.
    if (key.name === 'pageup' || (key.shift && key.name === 'up')) { scrollUp(pageStep()); return; }
    if (key.name === 'pagedown' || (key.shift && key.name === 'down')) { scrollDown(pageStep()); return; }
    if (pickerActive) {
      // the list selector owns up/down/enter/esc; everything else goes to readline
      if (key.name === 'up') { pickerSelected = Math.max(0, pickerSelected - 1); drawPicker(); return; }
      if (key.name === 'down') { pickerSelected = Math.min(pickerItems.length - 1, pickerSelected + 1); drawPicker(); return; }
      if (key.name === 'return') {
        const picked = pickerSelected;
        const r = pickerResolver; pickerResolver = null;
        closePicker();
        r?.(picked);
        return;
      }
      if (key.name === 'escape') {
        const r = pickerResolver; pickerResolver = null;
        closePicker();
        r?.(null);
        return;
      }
      // any other key: cancel the picker so the user can type an id by hand
      const r = pickerResolver; pickerResolver = null;
      closePicker();
      r?.(null);
      forward();
      return;
    }
    if (menuOpen && key.name === 'up') { menuSelected = Math.max(0, menuSelected - 1); drawMenu(); return; }
    if (menuOpen && key.name === 'down') { menuSelected = Math.min(menuItems.length - 1, menuSelected + 1); drawMenu(); return; }
    if (menuOpen && key.name === 'tab' && menuItems[menuSelected]) {
      // pick BEFORE clearing: clearMenu resets the list, so read the item first
      const picked = menuItems[menuSelected].cmd;
      menuOpen = false; menuItems = []; menuSelected = 0; menuDrawnRows = 0;
      chatBot = chatFloor(); // lift the menu zone back, wipe leftover menu rows
      redrawChat();
      // replace whatever partial is typed: the picked command takes its place,
      // in the real readline buffer so Enter submits exactly what is shown
      if (stagedPaste) {
        stagedPaste = picked;
        drawInputBox();
        updateMenu(picked);
        return;
      }
      if (!busy) {
        rl.write(null, { name: 'u', ctrl: true });   // clear the line, then fill it
        rl.write(picked);
      } else {
        rl.write(null, { name: 'u', ctrl: true });
        rl.write(picked);
        typedAhead = picked;
      }
      drawInputBox();
      return;
    }
    // Esc: drops a staged paste when one is open, closes an open menu when idle,
    // interrupts the running task when busy
    if (key.name === 'escape' && !key.ctrl && !key.meta) {
      if (busy && activeRun) { activeRun.abort(); tuiPrint(T.muted('  (stopping...')); return; }
      if (stagedPaste) { stagedPaste = ''; drawInputBox(); updateMenu(''); return; }
      if (menuOpen) { clearMenu(); return; }
      return; // swallow, do not insert anything into the input
    }
    if (!busy) {
      // a staged paste waits in the composer: Enter submits it whole, editing
      // keys work on the block, everything else is appended to it
      if (stagedPaste) {
        if (ENTER(key)) {
          const text = stagedPaste;
          stagedPaste = '';
          if (menuOpen) clearMenu();
          drawInputBox();
          void handleRef?.(text);   // one input, one task
          return;
        }
        if (key.ctrl && key.name === 'u') { stagedPaste = ''; drawInputBox(); updateMenu(''); return; }
        if (key.name === 'backspace') { stagedPaste = stagedPaste.slice(0, -1); drawInputBox(); updateMenu(stagedPaste); return; }
        if (key.ctrl || !ch || ch < ' ') { forward(); return; }
        stagedPaste += ch;
        drawInputBox();
        updateMenu(stagedPaste);
        return;
      }
      // idle: readline owns the input; just update the box text and menu from rl.line
      if (ENTER(key)) { typedAhead = ''; if (menuOpen) clearMenu(); }
      forward();
      setImmediate(() => { drawInputBox(); updateMenu(rl.line ?? ''); });
      return;
    }
    // busy: a staged paste is the queued message; Enter submits it whole
    if (stagedPaste) {
      if (ENTER(key)) {
        const text = stagedPaste;
        stagedPaste = '';
        if (menuOpen) clearMenu();
        drawInputBox();
        void handleRef?.(text);
        return;
      }
      if (key.ctrl && key.name === 'u') { stagedPaste = ''; drawInputBox(); updateMenu(''); return; }
      if (key.name === 'backspace') { stagedPaste = stagedPaste.slice(0, -1); drawInputBox(); updateMenu(stagedPaste); scrollRegion(); return; }
      if (key.ctrl || !ch || ch < ' ') { forward(); return; }
      stagedPaste += ch;
      drawInputBox();
      updateMenu(stagedPaste);
      scrollRegion();
      return;
    }
    if (key.name === 'backspace') typedAhead = typedAhead.slice(0, -1);
    else if (ENTER(key)) { typedAhead = ''; if (menuOpen) clearMenu(); }
    else if (key.ctrl || !ch || ch < ' ') { forward(); return; }
    // while a question owns the line (an approval, a hidden key, a name), the
    // characters belong to that question and must never be painted or kept
    else if (!askPending) typedAhead += ch;
    else { forward(); return; }
    drawInputBox();
    updateMenu(typedAhead);
    scrollRegion();
    forward();
  });

  // keep Ctrl+Z from suspending us in raw mode: swallow the key, tell the user
  const origWrite = rl.write.bind(rl);
  rl.write = (d, key) => {
    if (key && key.ctrl && key.name === 'z') { tuiPrint(dim('  (Ctrl+Z is disabled here. Use /exit, or Ctrl+C twice.)')); return; }
    return origWrite(d, key);
  };

  rl.on('SIGINT', () => {
    if (activeRun) { activeRun.abort(); return; }
    if (activeOp) { activeOp.abort('user'); tuiPrint(T.muted('  (cancelled')); return; }
    const now = Date.now();
    if (now - lastSigint < 3000) return doExit();
    lastSigint = now;
    // same affordance as the plain REPL: tell the user how to actually quit
    tuiPrint(T.muted('  (Ctrl+C again to exit)'));
  });

  handleRef = handle;
  pumpHeld();

  screen.enter();
  // SIGTERM, uncaught exceptions and normal exit all have to give the terminal back
  const restoreTerminal = () => { try { screen.resetRegion(); screen.exit(); } catch {} };
  for (const sig of ['SIGTERM', 'SIGHUP', 'uncaughtException']) {
    process.on(sig, err => {
      restoreTerminal();
      if (sig === 'uncaughtException') {
        console.error(red('  ✗ ' + (err?.message ?? err)));
        process.exit(1);
      }
      process.exit(0);
    });
  }
  screen.mouse(state.mouse);
  layout({ clear: true });
  // first-open brand block: the ANSI-shadow logo leads the conversation once,
  // then scrolls away naturally. Falls back to the one-liner on narrow terms.
  const bootCols = process.stdout.columns || 80;
  if (bootCols >= 47) for (const l of logo().split('\n')) chatLines.push(l);
  else chatLines.push(green(bold('ineed')));
  chatLines.push(BANNER() + dim(trunc(` · ${state.model} · ${shortPath(process.cwd())}`, Math.max(10, bootCols - 48))));
  chatLines.push('');
  printWelcome();
  redrawChat();
  scrollRegion();
  tuiReady = true;   // history rendering and stream-reset hooks may paint from here
}

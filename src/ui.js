// ui.js: terminal helpers. No dependencies, respects NO_COLOR and non-TTY.

import { readFileSync } from 'node:fs';

// single source of truth: the version lives in package.json only, so it can
// never drift between the binary banner and the published package again
export const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

const USE_COLOR = process.stdout.isTTY && !(process.env.NO_COLOR && process.env.NO_COLOR !== '0');
const wrap = (code, t) => USE_COLOR ? `\x1b[${code}m${t}\x1b[0m` : String(t);

// ── semantic theme tokens ──
// Every TUI color goes through these. Components never hardcode a palette color;
// they pick a token (accent, muted, error...) and the active theme maps it to
// an SGR parameter. Values are raw SGR params so backgrounds can carry 256-color
// codes ("48;5;236"). NO_COLOR and non-TTY degrade everything to plain text.
const THEMES = {
  dark: {
    background: '49',  panel: '48;5;236',  userBg: '48;5;238',
    text: '39',        muted: '90',        accent: '36',
    success: '32',     warning: '33',      error: '31',
    divider: '90',     focus: '36',        command: '97',
    tool: '96',        model: '94',        path: '36'
  },
  light: {
    background: '49',  panel: '48;5;254',  userBg: '48;5;252',
    text: '39',        muted: '90',        accent: '34',
    success: '32',     warning: '33',      error: '31',
    divider: '90',     focus: '34',        command: '30',
    tool: '34',        model: '32',        path: '34'
  },
  mono: {
    background: '49',  panel: '49',        userBg: '49',
    text: '39',        muted: '2',         accent: '1',
    success: '1',      warning: '2',       error: '7',
    divider: '2',      focus: '1',         command: '1',
    tool: '2',         model: '2',         path: '2'
  },
  nord: {
    background: '49',  panel: '48;5;235',  userBg: '48;5;237',
    text: '97',        muted: '38;5;245',  accent: '38;5;111',
    success: '38;5;113', warning: '38;5;179', error: '38;5;174',
    divider: '38;5;240', focus: '38;5;111', command: '97',
    tool: '38;5;111',  model: '38;5;129',  path: '38;5;109'
  },
  dracula: {
    background: '49',  panel: '48;5;236',  userBg: '48;5;60',
    text: '97',        muted: '38;5;245',  accent: '38;5;141',
    success: '38;5;120', warning: '38;5;215', error: '38;5;210',
    divider: '38;5;238', focus: '38;5;141', command: '38;5;117',
    tool: '38;5;141',  model: '38;5;117',  path: '38;5;151'
  },
  synthwave: {
    background: '49',  panel: '48;5;54',   userBg: '48;5;53',
    text: '97',        muted: '38;5;146',  accent: '38;5;213',
    success: '38;5;49', warning: '38;5;201', error: '38;5;203',
    divider: '38;5;98', focus: '38;5;213', command: '38;5;51',
    tool: '38;5;213',  model: '38;5;51',   path: '38;5;189'
  }
};

let themeName = 'dark';
let palette = THEMES.dark;

export function setTheme(name) {
  if (THEMES[name]) { themeName = name; palette = THEMES[name]; }
  return themeName;
}
export const getTheme = () => themeName;
export const themeNames = () => Object.keys(THEMES);

// token -> wrapper. Self-contained: sets the attribute, then resets it.
export const tBackground = t => wrap(palette.background, t);
export const tPanel = t => wrap(palette.panel, t);
export const tText = t => wrap(palette.text, t);
export const tMuted = t => wrap(palette.muted, t);
export const tAccent = t => wrap(palette.accent, t);
export const tSuccess = t => wrap(palette.success, t);
export const tWarning = t => wrap(palette.warning, t);
export const tError = t => wrap(palette.error, t);
export const tDivider = t => wrap(palette.divider, t);
export const tFocus = t => wrap(palette.focus, t);
export const tCommand = t => wrap(palette.command, t);
export const tTool = t => wrap(palette.tool, t);
export const tModel = t => wrap(palette.model, t);
export const tPath = t => wrap(palette.path, t);

// live token functions: always paint with the currently active theme, so a
// /theme switch recolors everything painted afterwards without a restart.
export const T = {
  background: tBackground, panel: tPanel, text: tText, muted: tMuted,
  accent: tAccent, success: tSuccess, warning: tWarning, error: tError,
  divider: tDivider, focus: tFocus, command: tCommand, tool: tTool,
  model: tModel, path: tPath
};

// primitives for mixed-attribute rows (panel/rail/box painting): turn one
// attribute on without resetting the others, so a background can survive
// inline foreground changes. resetOff() closes the row.
export const bgOn = token => USE_COLOR ? `\x1b[${palette[token]}m` : '';
export const fgOn = token => USE_COLOR ? `\x1b[${palette[token]}m` : '';
export const fgOff = () => USE_COLOR ? `\x1b[39m` : '';
export const resetOff = () => USE_COLOR ? `\x1b[0m` : '';

export const bold = t => wrap('1', t);
export const dim = t => wrap('2', t);
export const red = t => wrap('31', t);
export const green = t => wrap('32', t);
export const yellow = t => wrap('33', t);
export const cyan = t => wrap('36', t);
export const gray = t => wrap('90', t);

export const trunc = (s, n = 120) => {
  const o = String(s).replaceAll('\n', ' ');
  if (visLen(o) <= n) return o;
  // budget the ellipsis: visible width of the kept part is n-3. Escapes are
  // skipped, never split, and closed before the cut so colors cannot leak
  const keep = Math.max(0, n - 3);
  let w = 0, i = 0;
  while (i < o.length) {
    if (o[i] === '\x1b') {
      const m = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(o.slice(i));
      if (m) { i += m[0].length; continue; }
      i++;
      continue;
    }
    const c = o.codePointAt(i);
    const cw = cpWidth(c);
    if (w + cw > keep) break;
    w += cw;
    i += c > 0xffff ? 2 : 1;
  }
  let out = o.slice(0, i);
  if (out.includes('\x1b[')) out += '\x1b[0m';
  return out + '...';
};

// Terminal-safe markdown: **bold** becomes ANSI bold (or disappears without color),
// headers lose their hashes. Files keep their markdown; only the screen is cleaned.
export const mdTerm = t => {
  let s = String(t);
  if (USE_COLOR) s = s.replace(/\*\*([^*\n]+)\*\*/g, `\x1b[1m$1\x1b[0m`);
  else s = s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  s = s.replace(/(^|\n)#{1,6} /g, '$1');
  s = s.replace(/\*([^*\n]+)\*/g, '$1');
  return s;
};

const plain = s => String(s).replace(/\x1b\[[0-9;]*m/g, '');

// ── display width helpers (CJK / fullwidth / emoji take 2 columns) ──
// combining marks take 0; astral code points (emoji) take 2
export const cpWidth = c => {
  if (c === 0x200b || (c >= 0x0300 && c <= 0x036f)) return 0;
  if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0x303e) || (c >= 0x3041 && c <= 0x33ff)
    || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xa000 && c <= 0xa4cf)
    || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f)
    || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || c > 0xffff) return 2;
  return 1;
};

// visible width of a string: ANSI escapes are skipped, wide code points count 2,
// and surrogate pairs are never split mid-run
export const visLen = s => {
  const t = String(s);
  let w = 0;
  for (let i = 0; i < t.length;) {
    if (t[i] === '\x1b') {
      const m = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(t.slice(i));
      if (m) { i += m[0].length; continue; }
      i++;
      continue;
    }
    const c = t.codePointAt(i);
    w += cpWidth(c);
    i += c > 0xffff ? 2 : 1;
  }
  return w;
};

// Square flat box around lines. Width follows the longest line, capped to the
// terminal. Used by command views; crisp corners, no web-style rounding.
export function box(lines, colorFn = t => t) {
  const cols = process.stdout.columns || 80;
  // a window narrower than the box used to produce a negative repeat count and
  // throw; very narrow terminals get plain lines instead
  if (cols < 12) return lines.join('\n');
  const inner = Math.min(cols - 4, Math.max(10, ...lines.map(l => visLen(l))) + 2);
  const top = colorFn('┌' + '─'.repeat(inner) + '┐');
  const bot = colorFn('└' + '─'.repeat(inner) + '┘');
  const mid = lines.map(l => colorFn('│') + ' ' + l + ' '.repeat(Math.max(0, inner - visLen(l) - 1)) + colorFn('│'));
  return [top, ...mid, bot].join('\n');
}

const SPIN_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// Spinner for TTYs only. In pipes and tests it becomes a no-op.
// opts.hold(): while it returns true the spinner does not repaint (the user is
// typing on that line); opts.ascii uses frames every console font can show
export function startSpinner(text = 'thinking', opts = {}) {
  // NO_COLOR only removes colors, never progress: a long task must not look
  // frozen in a pipe, a log file, or a terminal with colors turned off
  if (!process.stdout.isTTY) return { stop: () => {} };
  if (process.env.NO_COLOR) {
    // opts.say prints around text typed ahead instead of gluing onto it
    if (opts.say) opts.say(`... ${text}`);
    else process.stdout.write(`... ${text}\n`);
    return { stop() {} };
  }
  let i = 0;
  let stopped = false;
  const frames = opts.ascii ? ['|', '/', '-', '\\'] : SPIN_FRAMES;
  const held = () => { try { return Boolean(opts.hold?.()); } catch { return false; } };
  const line = () => `\r${tAccent(frames[i++ % frames.length])} ${tMuted(text + '...')}  `;
  if (!held()) process.stdout.write(line());
  const iv = setInterval(() => { if (!held()) process.stdout.write(line()); }, 90);
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(iv);
      process.stdout.write('\r' + ' '.repeat(plain(text).length + 20) + '\r');
      opts.onStop?.();
    }
  };
}

export const RULE = () => tDivider('─'.repeat(Math.min(process.stdout.columns || 80, 64)));

// user message: one wide horizontal band. Subtle full-width background, a small
// `>` marker on the left, no rounded bubble, no thick border, no nested card.
// Fills most of the terminal width. Each painted row is exactly cols-4 visible
// columns, matching the chat wrap width, so wrapLines never splits the band.
export function userBlock(text) {
  const cols = process.stdout.columns || 80;
  const width = Math.max(20, cols - 4);          // same budget as tuiPrint wrapping
  const inner = width - 5;                       // '  > ' head + trailing pad column
  const band = s => USE_COLOR ? bgOn('userBg') + s + resetOff() : s;
  const marker = USE_COLOR ? fgOn('accent') + '>' + fgOff() + ' ' : '> ';
  const lines = [];
  let first = true;
  for (const raw of String(text).split('\n')) {
    let line = raw;
    do {
      // cut at display width `inner`, never splitting a surrogate pair, so
      // wrapLines never has to split the band afterwards
      let cut = '', w = 0, i = 0;
      while (i < line.length) {
        const c = line.codePointAt(i);
        const cw = cpWidth(c);
        if (w + cw > inner) break;
        cut += String.fromCodePoint(c);
        w += cw;
        i += c > 0xffff ? 2 : 1;
      }
      const head = first ? '  ' + marker : '    ';
      lines.push(band(head + cut + ' '.repeat(Math.max(0, inner - w)) + ' '));
      first = false;
      line = line.slice(i);
    } while (line.length > 0);
  }
  return lines.join('\n');
}

// ── raw screen plumbing for the full-screen chat layout ──
// enter/exit also toggle bracketed paste (?2004): terminals wrap pasted text
// in ESC[200~ ... ESC[201~ so the app receives a paste as one atomic event
// instead of a burst of typed lines that readline would submit one by one.
export const screen = {
  enter() { process.stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[H\x1b[2J'); },
  exit() { process.stdout.write('\x1b[r\x1b[?25h\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?1049l'); },
  mouse(on) { process.stdout.write(on ? '\x1b[?1006h\x1b[?1000h' : '\x1b[?1006l\x1b[?1000l'); },
  region(top, bot) { process.stdout.write(`\x1b[${top};${bot}r`); },
  resetRegion() { process.stdout.write('\x1b[r'); },
  at(row, col = 1) { process.stdout.write(`\x1b[${row};${col}H`); },
  clearLine() { process.stdout.write('\x1b[2K'); }
};

export const BANNER = () =>
  bold(green('ineed')) + dim(` v${VERSION}`) + dim(' · your terminal, now autonomous');

// Big startup logo, ANSI-shadow style. Six fixed-width lines.
const LOGO_LINES = [
  '██╗ ███╗   ██╗  ███████╗  ███████╗  ██████╗ ',
  '██║ ████╗  ██║  ██╔════╝  ██╔════╝  ██╔══██╗',
  '██║ ██╔██╗ ██║  █████╗    █████╗    ██║  ██║',
  '██║ ██║╚██╗██║  ██╔══╝    ██╔══╝    ██║  ██║',
  '██║ ██║ ╚████║  ███████╗  ███████╗  ██████╔╝',
  '╚═╝ ╚═╝  ╚═══╝  ╚══════╝  ╚══════╝  ╚═════╝ '
];
export const LOGO = LOGO_LINES.join('\n');
export const logo = () => LOGO_LINES.map(l => green(bold(l))).join('\n');

// Ask a question and await one line. `secret` hides typed characters.
// onLine: receiver for lines typed when no question is pending (REPL dispatch).
export function makeInput(rl, onLine, onPending = null) {
  let pending = null;
  let freshPending = false;
  let dataBatch = 0;
  const countBatch = () => { dataBatch++; };
  rl.input?.prependListener('data', countBatch);
  let closed = false;
  const queue = [];
  const CANCEL = Symbol('sigint');
  const EOF = Symbol('eof');
  // Right after a line is delivered, the code that asked for it resumes in a
  // microtask, while readline emits the next buffered line synchronously. A
  // pasted or piped burst would therefore feed question 2 with question 3's
  // answer. Holding lines for one tick lets the next ask() claim its own.
  let held = false;
  const releaseHold = () => {
    if (!held) return;
    held = false;
    if (!pending) onPending?.(false);
  };

  rl.on('line', line => {
    const l = line.trim();
    if (pending) {
      const r = pending;
      pending = null;
      held = true;
      r(l);
      setImmediate(releaseHold);
      return;
    }
    if (held) { queue.push(l); return; }
    if (onLine) { onLine(l); return; }
    queue.push(l);
  });
  rl.on('close', () => {
    rl.input?.removeListener('data', countBatch);
    closed = true;
    if (pending) { const r = pending; pending = null; r(EOF); }
  });
  // Ctrl+C while a question is pending CANCELS that question: the ask()
  // promise rejects with {aborted:true}. Without this the caller was left
  // re-asking forever (the wizard trap: Ctrl+C cleared the line, every later
  // keystroke became the answer, nothing ever exited).
  rl.on('SIGINT', () => {
    if (pending) { const r = pending; pending = null; r(CANCEL); }
  });

  const ask = (q, { secret = false, fresh = false, onEof = '', signal } = {}) => new Promise((res, rej) => {
    if (signal?.aborted) return res(onEof);
    if (pending) return rej(Object.assign(new Error('Another question is pending.'), { aborted: true }));
    const batchAtPrompt = dataBatch;
    const partialAtPrompt = fresh && Boolean(rl.terminal ? rl.line : rl._line_buffer);
    process.stdout.write(q + ' ');
    let prevEcho = null;
    if (secret && process.stdin.isTTY) {
      prevEcho = rl._writeToOutput;
      rl._writeToOutput = () => {}; // hide keystrokes while the user types
    }
    let wasPending = false;
    const abort = () => { if (pending === deliver) { pending = null; deliver(EOF); } };
    const deliver = v => {
      signal?.removeEventListener('abort', abort);
      freshPending = false;
      if (prevEcho) rl._writeToOutput = prevEcho;
      else if (secret) delete rl._writeToOutput;
      if (secret) process.stdout.write('\n');
      if (wasPending) { wasPending = false; onPending?.(false); }
      if (v === CANCEL) rej(Object.assign(new Error('Cancelled.'), { aborted: true }));
      else {
        const stale = fresh && (partialAtPrompt || dataBatch === batchAtPrompt || rl.input?.readableEnded);
        res(v === EOF || stale ? onEof : v);
      }
    };
    if (!fresh && queue.length > 0) deliver(queue.shift());
    else if (closed) deliver(EOF);
    else {
      pending = deliver; freshPending = fresh; wasPending = true;
      signal?.addEventListener('abort', abort, { once: true });
      onPending?.(true);
    }
  });

  // push a line as if typed: lands on a pending question, or waits in the queue
  ask.feed = l => {
    if (pending && !freshPending) { const r = pending; pending = null; r(l); return; }
    queue.push(l);
  };
  // piped input: every line joins one FIFO. A pending question takes the next
  // line; whatever is left is read by the session loop, so a pasted or piped
  // burst of command lines can never overtake a slow command.
  ask.hold = l => {
    if (pending && !freshPending) {
      const r = pending;
      pending = null;
      r(l);
      held = true;
      setImmediate(releaseHold);
      return true;
    }
    queue.push(l);
    return false;
  };
  ask.busy = () => Boolean(pending);
  ask.held = () => held;
  ask.peek = () => (queue.length ? queue[0] : null);
  ask.take = () => (queue.length ? queue.shift() : null);
  return ask;
}

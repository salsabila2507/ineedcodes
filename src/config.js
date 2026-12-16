// config.js: load, validate, save provider config. Secrets never get printed here.
// Multiple providers can be saved; the active one is mirrored on the top-level
// fields (baseUrl/apiKey/model) so every other module keeps working unchanged.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export const CONFIG_DIR = process.env.INEED_CONFIG_DIR || path.join(os.homedir(), '.ineedcodes');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export { CONFIG_DIR as configDirPath };

const cleanUrl = u => String(u ?? '').replace(/\/+$/, '');

// Some gateways front several upstream providers and list them as
// "upstream/model". Set modelAlias in a provider entry to show all of them in
// one namespace instead ("mine/model"); the real id goes back on the wire.
// Off by default: nothing about any particular service is assumed here.
export function defaultModelAlias() {
  return '';
}

// step budget: 30 was too small for real builds, so it is configurable now
export const DEFAULT_MAX_STEPS = 100;

export function clampSteps(v) {
  if (v == null || typeof v === 'boolean' || (typeof v === 'string' && !v.trim())) return DEFAULT_MAX_STEPS;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(200, Math.max(5, n)) : DEFAULT_MAX_STEPS;
}

// resolve the providers map and the active name. A legacy flat config (baseUrl
// at top level) migrates into a "default" provider, and top-level fields act as
// overrides of the active provider so model/url changes keep working.
function resolveProviders(c) {
  const raw = (c.providers && typeof c.providers === 'object' && !Array.isArray(c.providers)) ? c.providers : {};
  const providers = {};
  for (const [name, p] of Object.entries(raw)) {
    if (!p || typeof p !== 'object') continue;
    const baseUrl = cleanUrl(p.baseUrl);
    providers[String(name)] = {
      baseUrl,
      apiKey: String(p.apiKey ?? ''),
      model: String(p.model ?? ''),
      modelAlias: String(p.modelAlias ?? defaultModelAlias())
    };
  }
  let provider = String(c.provider ?? '');
  if (!Object.keys(providers).length && (c.baseUrl || c.model)) {
    providers.default = {
      baseUrl: cleanUrl(c.baseUrl),
      apiKey: String(c.apiKey ?? ''),
      model: String(c.model ?? ''),
      modelAlias: defaultModelAlias()
    };
    provider = provider || 'default';
  }
  if (!providers[provider]) provider = Object.keys(providers)[0] ?? '';
  if (provider) {
    const active = providers[provider];
    if (c.baseUrl !== undefined) active.baseUrl = cleanUrl(c.baseUrl);
    if (c.apiKey !== undefined) active.apiKey = String(c.apiKey ?? '');
    if (c.model !== undefined) active.model = String(c.model);
    if (c.modelAlias !== undefined) active.modelAlias = String(c.modelAlias);
  }
  const active = provider
    ? providers[provider]
    : { baseUrl: '', apiKey: '', model: '', modelAlias: '' };
  return {
    providers,
    provider,
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    model: active.model,
    modelAlias: active.modelAlias
  };
}

export function normalize(c) {
  const p = resolveProviders(c ?? {});
  return {
    providers: p.providers,
    provider: p.provider,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: p.model,
    modelAlias: p.modelAlias,
    reasoning: c.reasoning === 'high' ? 'high' : 'low',
    mode: c.mode === 'plan' ? 'plan' : 'build',
    memory: c.memory !== false,
    mcp: c.mcp !== false,
    tui: c.tui === true ? true : c.tui === false ? false : null,
    // mouse capture is useful for scrolling and blocks text selection in most
    // terminals, so it can be turned off when someone wants to copy by hand
    mouse: c.mouse !== false,
    // fetching a loopback or private address is refused unless this is set
    netLocal: c.netLocal === true,
    theme: ['light', 'mono', 'nord', 'dracula', 'synthwave'].includes(c.theme) ? c.theme : 'dark',
    humanize: c.humanize !== false,
    stream: c.stream === true,
    searchUrl: c.searchUrl ? String(c.searchUrl) : '',
    modelSuffix: String(c.modelSuffix ?? '').trim(),
    // remote control: ineed serve / ineed telegram
    servePort: Math.min(65535, Math.max(1, Math.floor(Number(c.servePort)) || 7777)),
    serveToken: String(c.serveToken ?? ''),
    telegramToken: String(c.telegramToken ?? ''),
    telegramChats: String(c.telegramChats ?? '').trim(),
    explain: ['short', 'deep'].includes(c.explain) ? c.explain : 'normal',
    permEdit: c.permEdit === 'allow' ? 'allow' : 'ask',
    permShell: c.permShell === 'allow' ? 'allow' : 'ask',
    permNet: c.permNet === 'ask' ? 'ask' : 'allow',
    maxSteps: clampSteps(c.maxSteps),
    maxWorkers: Math.min(8, Math.max(1, Math.floor(Number(c.maxWorkers)) || 4)),
    parallelReads: Math.min(8, Math.max(1, Math.floor(Number(c.parallelReads)) || 6)),
    // 0 = no limit. Otherwise a task stops itself once it has used this many
    // tokens, so a runaway loop cannot quietly spend a month of quota
    tokenBudget: Math.max(0, Math.floor(Number(c.tokenBudget) || 0)),
    models: (c.models && typeof c.models === 'object' && !Array.isArray(c.models))
      ? Object.fromEntries(Object.entries(c.models).map(([k, v]) => [k, String(v)]))
      : {},
    lastGood: String(c.lastGood ?? '')   // last model that completed a task without error
  };
}

// env overrides are for this process only: saveConfig writes the file value
// back for every field that still holds the value the environment supplied.
// Provider fields restore only onto the provider they were read from
const envOverrides = {};
const PROVIDER_FIELDS = new Set(['baseUrl', 'apiKey', 'model']);

function applyEnv(cfg, field, value) {
  envOverrides[field] = { env: value, file: cfg[field], provider: cfg.provider, fileUrl: envOverrides.baseUrl?.file ?? cfg.baseUrl };
  cfg[field] = value;
}

let brokenKept = false;   // the corrupt-config backup happens once per process
let unreadable = false;   // the config exists but this user cannot read it

export function loadConfig() {
  let raw = null;
  let text = null;
  try {
    text = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (err) {
    // the file is there but this user cannot read it (a sudo run left it root-owned):
    // starting setup over it would replace providers and keys with a fresh file
    if (err?.code && err.code !== 'ENOENT') {
      try {
        process.emitWarning('ineed: cannot read ' + CONFIG_FILE + ' (' + err.code + '). Fix its permissions; setup will not overwrite it.');
      } catch {}
      unreadable = true;
      return null;
    }
  }
  if (text !== null) {
    try { raw = JSON.parse(text); } catch {
      // the file is there but unreadable: keep a copy, so the providers and keys it
      // held are never lost when setup writes a fresh config over it
      // one backup per process, and never more than three on disk: loadConfig runs
      // more than once per start, and each copy holds the API key
      if (!brokenKept) {
        brokenKept = true;
        try {
          const kept = fs.readdirSync(path.dirname(CONFIG_FILE)).filter(f => f.includes('.broken-')).sort();
          for (const old of kept.slice(0, Math.max(0, kept.length - 2))) {
            try { fs.unlinkSync(path.join(path.dirname(CONFIG_FILE), old)); } catch {}
          }
          fs.copyFileSync(CONFIG_FILE, CONFIG_FILE + '.broken-' + Date.now());
        } catch {}
      }
      try {
        process.emitWarning('ineed: ' + CONFIG_FILE + ' could not be read; a copy was kept beside it as .broken-<time>');
      } catch {}
    }
  }
  const cfg = normalize(raw ?? {});
  for (const field of Object.keys(envOverrides)) delete envOverrides[field];
  // env overrides win over the file: switch provider or run headless with no
  // config at all (INEED_BASE_URL / INEED_API_KEY / INEED_MODEL)
  if (process.env.INEED_BASE_URL) {
    const url = cleanUrl(process.env.INEED_BASE_URL);
    const changed = url !== cfg.baseUrl;
    applyEnv(cfg, 'baseUrl', url);
    if (changed && !process.env.INEED_API_KEY) applyEnv(cfg, 'apiKey', '');
  }
  if (process.env.INEED_API_KEY) applyEnv(cfg, 'apiKey', String(process.env.INEED_API_KEY));
  if (process.env.INEED_MODEL) applyEnv(cfg, 'model', String(process.env.INEED_MODEL));
  if (process.env.INEED_MAX_STEPS != null) applyEnv(cfg, 'maxSteps', clampSteps(process.env.INEED_MAX_STEPS));
  if (process.env.INEED_TOKEN_BUDGET) applyEnv(cfg, 'tokenBudget', Math.max(0, Math.floor(Number(process.env.INEED_TOKEN_BUDGET) || 0)));
  if (!cfg.baseUrl || !cfg.model) return null;
  return cfg;
}

export function saveConfig(c) {
  if (unreadable) {
    throw new Error('refusing to overwrite ' + CONFIG_FILE + ' because it could not be read in this run');
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const clean = normalize(c);
  const onDisk = { ...clean };
  for (const [field, { env, file, provider, fileUrl }] of Object.entries(envOverrides)) {
    const owner = provider || 'default'; // normalize gives an env-only session a default profile
    if (PROVIDER_FIELDS.has(field) && onDisk.provider !== owner) {
      const inactive = clean.providers[owner];
      if (inactive?.[field] === env) inactive[field] = field === 'apiKey' && inactive.baseUrl !== fileUrl ? '' : file;
      continue;
    }
    if (onDisk[field] === env) onDisk[field] = field === 'apiKey' && onDisk.baseUrl !== fileUrl ? '' : file;
  }
  // write then rename: a crash mid-save must never leave a truncated file, which
  // the next start would read as "no config" and then overwrite with an empty one
  const tmp = CONFIG_FILE + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(normalize(onDisk), null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_FILE);
  } catch (err) {
    // a rename that fails (EPERM on Windows, a directory in the way) must not leave
    // its temporary copy behind, complete with the API key
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
  if (process.platform === 'win32') {
    // NTFS has no POSIX mode bits, so 0600 is a no-op there. Match the Linux
    // guarantee (only the owner can read the file with the API key) by
    // replacing the inherited ACL with a single full-control grant for the
    // current user. Best effort: a missing/blocked icacls must not fail a save.
    try {
      const user = process.env.USERNAME || process.env.USER || '';
      if (user) spawnSync('icacls', [CONFIG_FILE, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore' });
    } catch {}
  }
  return clean;
}

// ── provider profiles ──
export function providerNames(cfg) {
  return Object.keys(cfg?.providers ?? {});
}

export function setActiveProvider(cfg, name) {
  const p = cfg?.providers?.[name];
  if (!p) return null;
  return saveConfig(normalize({ ...cfg, provider: name, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, modelAlias: p.modelAlias }));
}

export function addProvider(cfg, name, profile) {
  const key = String(name ?? '').trim();
  if (!key) return null;
  const baseUrl = cleanUrl(profile?.baseUrl);
  const prof = {
    baseUrl,
    apiKey: String(profile?.apiKey ?? ''),
    model: String(profile?.model ?? ''),
    modelAlias: String(profile?.modelAlias ?? defaultModelAlias())
  };
  if (!prof.baseUrl || !prof.model) return null;
  const providers = { ...(cfg?.providers ?? {}), [key]: prof };
  // adding a provider makes it active: that is the usual intent
  return saveConfig(normalize({ ...cfg, providers, provider: key, baseUrl: prof.baseUrl, apiKey: prof.apiKey, model: prof.model, modelAlias: prof.modelAlias }));
}

export function removeProvider(cfg, name) {
  const providers = { ...(cfg?.providers ?? {}) };
  if (!providers[name]) return null;
  delete providers[name];
  const provider = cfg.provider === name ? (Object.keys(providers)[0] ?? '') : cfg.provider;
  const p = providers[provider] ?? { baseUrl: '', apiKey: '', model: '', modelAlias: '' };
  return saveConfig(normalize({ ...cfg, providers, provider, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, modelAlias: p.modelAlias }));
}

export function clearConfig() {
  try { fs.unlinkSync(CONFIG_FILE); } catch {}
}

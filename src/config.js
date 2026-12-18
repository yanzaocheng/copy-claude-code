// Ordinary settings live at the top level of settings.json; optional advanced keys live in its env block.
// Sources, lowest precedence first:
//   1. built-in defaults
//   2. ~/.sev/settings.json
//   3. <project>/.sev/settings.json
//   4. <project>/.sev/settings.local.json
//   5. process environment (advanced keys only)
//   6. command line flags (--model, --effort ...)
// The model and effort chosen with /model and /effort are remembered apart from these (see
// rememberChoice) and win over 1-5. The gateway key comes from /connect alone (gateway.json, see
// gatewayLogin): there is no variable for it, and no .env file is read.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeTtl } from './core/cache.js';
import { CONFIG_DIR, configRoot } from './utils/config-dir.js';
import { writeJson } from './utils/jsonfile.js';
import { GATEWAY_PROVIDER, splitModelRef, providerModel, providerInfo, normalizeBaseUrl, connectedProviders, readConnections, knownModel } from './providers/providers.js';

export const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A source checkout (a git clone, also when npm links to one), as opposed to a copy installed from npm: the agent
// edits its own code only in a checkout, since the next update replaces an installed copy.
export const SOURCE_CHECKOUT = fs.existsSync(path.join(INSTALL_DIR, '.git'));
export { CONFIG_DIR, configRoot };

// A running source checkout may have been moved with a junction left at its old
// address. Don't split its sessions across two project names after a restart.
// Other projects keep their original path, even when opened through a link.
export function checkoutCwd(cwd) {
  if (SOURCE_CHECKOUT && cwd !== INSTALL_DIR) {
    try { if (fs.realpathSync.native(cwd) === INSTALL_DIR) return INSTALL_DIR; } catch { /* missing */ }
  }
  return cwd;
}
// The config directory holds keys, conversations, the tokens with which sessions take tasks: on a computer with other
// users (Linux, macOS; a home directory others may enter), only its owner may enter it. (Windows keeps a user's
// profile to that user.)
if (process.platform !== 'win32') {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    const st = fs.statSync(CONFIG_DIR);
    if (st.uid === process.getuid?.() && (st.mode & 0o077)) fs.chmodSync(CONFIG_DIR, 0o700);
  } catch { /* made later, as before */ }
}
export const APP_NAME = 'Sev';
export const CLI_NAME = 'sev';
export const GATEWAY_DEFAULT_URL = 'https://7bit.fun';
// The gateway's earlier address (until 2026-11-19), no longer used: a login or a setting saved with it means the same
// gateway, so it is read as the new one (and gateway.json rewritten with it, readGatewayLogin) and no computer has to
// log in again.
const OLD_GATEWAY_URLS = new Set(['https://gw.predix.icu', 'http://gw.predix.icu']);
export function normalizeGatewayUrl(url) {
  const base = String(url || GATEWAY_DEFAULT_URL).trim().replace(/\/+$/, '');
  return OLD_GATEWAY_URLS.has(base.toLowerCase()) ? GATEWAY_DEFAULT_URL : base;
}
export const VERSION = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8')).version;

// The gateway key /connect saved (gateway.json): {url, apiKey, account, savedAt} for this gateway, or null. Read again
// at most once a second (the model is resolved at every frame of the footer), and at once after this process changed
// the file (forgetGatewayLogin). gateway.js's gatewayLogin is this.
let gatewayMemo = null; // {at, data}
export function readGatewayLogin(url) {
  if (!gatewayMemo || Date.now() - gatewayMemo.at >= 1000) {
    let data = null;
    const file = path.join(CONFIG_DIR, 'gateway.json');
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none */ }
    // saved with the old address: the file says the new one from now on (what reads it raw sees it too)
    if (data?.url && normalizeGatewayUrl(data.url) !== String(data.url).trim().replace(/\/+$/, '')) {
      data = { ...data, url: normalizeGatewayUrl(data.url) };
      try { writeJson(file, data, { pretty: true, mode: 0o600 }); } catch { /* read as the new one all the same */ }
    }
    gatewayMemo = { at: Date.now(), data };
  }
  const data = gatewayMemo.data;
  if (!data?.apiKey || (url && normalizeGatewayUrl(data.url) !== normalizeGatewayUrl(url))) return null;
  return { ...data, url: normalizeGatewayUrl(data.url) };
}
export function forgetGatewayLogin() { gatewayMemo = null; }

// The ordinary settings /config shows. `legacy`: the old spelling accepted in settings.json.env and by config
// commands, but no longer read from the process environment. Writes use only the ordinary spelling.
export const BASIC_SETTINGS = {
  // (unset: see Config.defaultModelSpec, which follows the providers connected)
  model: { default: 'opus', legacy: 'CLAUDE_PRO_GATEWAY_MODEL', description: 'Default model, provider/model (unset: opus where Claude is connected, else a model of the first connected provider); /model and --model override it' },
  effort: { default: 'auto', legacy: 'CLAUDE_CODE_EFFORT_LEVEL', description: 'Reasoning effort; /effort and --effort override it' },
  delegation: { default: 'auto', userOnly: true, description: 'Sub-agents: off, auto (judge each task), parallel (prefer concurrent independent work). Independent of reasoning effort.' },
  toolSearch: { default: 'auto', userOnly: true, description: 'Tool discovery: auto (large MCP catalogs), on (also defer specialist tools), or off (list everything).' },
  imageGeneration: { default: 'ask', userOnly: true, description: 'Built-in ImageGen: ask before each billable image on supported connections, or off. No unattended approvals.' },
  serviceTier: { default: 'auto', userOnly: true, description: 'Main requests to supported OpenAI models only: auto or fast (premium pricing). Other providers stay on auto.' },
  desktopNotifications: { default: 'off', userOnly: true, description: 'Native desktop notifications on the computer running Sev when a task finishes: on or off.' },
  decisionModel: { default: '', description: 'Model for decisions and reviews, provider/model (e.g. 7bit/claude-fable-5-2): the Plan, architect and reviewer sub-agents run on it while the session works on its own model; empty or off: none (no architect and reviewer agents, Plan on the session model)' },
  promptCacheTtl: { default: '1h', legacy: 'CLAUDE_CODE_PROMPT_CACHE_TTL', description: 'Conversation prompt cache: 5m or 1h' },
  subagentPromptCacheTtl: { default: '5m', legacy: 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', description: 'Sub-agent, compaction and side-query prompt cache: 5m or 1h' },
  // `userOnly`: read from ~/.sev/settings.json only. It deletes the data of every project, so a project's
  // settings file (it comes with the repository) must not lower it.
  persistentBudgetUsd: { default: 10, userOnly: true, description: 'Persistent only: estimated spend per turn in USD before pausing (0 = unlimited). Not a hard billing limit.' },
  cleanupPeriodDays: { default: 30, userOnly: true, description: 'Days a conversation is kept after it was last used (then deleted with its traces, as in Claude Code; at least 1)' },
};

// Advanced keys, shown only by /config advanced (or config list --advanced). Settings files may also carry
// unrelated env entries; those are left alone, but are not advertised as configuration of this program.
export const KNOWN_KEYS = {
  SEV_MACHINE_NAME: 'This computer\'s name for sessions on your other computers (@公司 ...; default: the host name)',
  SEV_PYTHON: 'The Python interpreter the REPL tool runs (default: python on Windows, python3 elsewhere, from PATH)',
};

// Read from the process environment as the keys above are, but not offered as settings (the user's call, 2026-11-28:
// nobody needs to set them). The tests and the self-check point the gateway elsewhere (SEV_GATEWAY_URL) and keep
// sessions off the relay (SEV_ONLINE=0); the gateway is connected with /connect, and a computer's sessions reach
// the relay when it is paired. max_tokens is lowered by itself to what the gateway allows, the models of now refuse
// thinking off (the effort sets it), Git Bash is found through the git on PATH and rg on PATH or in VS Code, and
// prompt caching off only costs more (it is for looking into the cache). Then the agent's choice (the user left it
// to it): the retries and the longest wait for a rate limit have defaults nobody tunes, and the topic titles name the
// conversations in the console's sidebar. Then the user's again: the project memory and the trace (the usage page's
// data) stay on, and the Browser tool finds the browser by itself (and remembers the one it used). These stay
// read, Claude Code's spellings among them, for whoever has them in a shell.
const ENV_ONLY_KEYS = ['SEV_GATEWAY_URL', 'SEV_ONLINE', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'MAX_THINKING_TOKENS', 'API_TIMEOUT_MS', 'CLAUDE_CODE_GIT_BASH_PATH', 'SEV_RIPGREP_PATH', 'DISABLE_PROMPT_CACHING', 'SEV_MAX_RETRIES', 'SEV_RATE_LIMIT_MAX_WAIT_MS', 'SEV_DISABLE_TOPIC_TITLE', 'SEV_DISABLE_AUTO_MEMORY', 'SEV_TRACE', 'SEV_BROWSER'];

function basicValue(key, value) {
  if (key === 'persistentBudgetUsd') {
    // Only explicit zero disables the budget: blank strings and underflow also coerce to 0.
    if (value === 0 || (typeof value === 'string' && /^0+(?:\.0+)?$/.test(value.trim()))) return 0;
    const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
    throw new Error('persistentBudgetUsd must be a non-negative number in USD (0 = unlimited).');
  }
  if (key === 'cleanupPeriodDays') {
    const days = typeof value === 'number' ? value : /^\s*\d+\s*$/.test(String(value)) ? Number(value) : NaN;
    if (Number.isInteger(days) && days >= 1) return days;
    throw new Error(`Invalid ${key}: ${value}. A whole number of days, at least 1 (e.g. 3650 to keep conversations for years).`);
  }
  if (typeof value !== 'string') throw new Error(`${key} must be a string.`);
  const text = value.trim();
  if (key === 'model') {
    if (!text) throw new Error('model must not be empty.');
    return text;
  }
  if (key === 'decisionModel') return /^(off|none)$/i.test(text) ? '' : text;
  const normalized = text.toLowerCase();
  if (key === 'delegation' && ['auto', 'off', 'parallel'].includes(normalized)) return normalized;
  if (key === 'toolSearch' && ['auto', 'off', 'on'].includes(normalized)) return normalized;
  if (key === 'imageGeneration' && ['ask', 'off'].includes(normalized)) return normalized;
  if (key === 'serviceTier' && ['auto', 'fast'].includes(normalized)) return normalized;
  if (key === 'desktopNotifications' && ['on', 'off'].includes(normalized)) return normalized;
  if (key === 'effort' && ['auto', 'default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(normalized)) return normalized;
  if ((key === 'promptCacheTtl' || key === 'subagentPromptCacheTtl') && normalizeTtl(normalized)) return normalized;
  throw new Error(`Invalid ${key}: ${text}. ${BASIC_SETTINGS[key].description}.`);
}

// Resolve aliases within each source, before applying the next (higher priority) one.
const legacyKey = (key) => key.replace(/^SEV_/, 'CLAUDE_PRO_');
export const envSetting = (env, key) => env?.[key] ?? env?.[legacyKey(key)];

// The supported spelling, or an error instead of saving a setting that will do nothing.
export function configKey(key) {
  if (Object.hasOwn(BASIC_SETTINGS, key)) return key;
  const advanced = String(key).replace(/^CLAUDE_PRO_/, 'SEV_');
  if (Object.hasOwn(KNOWN_KEYS, advanced)) return advanced;
  const alias = Object.entries(BASIC_SETTINGS).find(([, spec]) => spec.legacy === key);
  if (alias) return alias[0];
  throw new Error(`Unknown setting: ${key}. Use /config for ordinary settings or /config advanced for advanced settings.`);
}

// Shared by the terminal and slash commands, so both list and write the same settings.
export function configEntries(config, { advanced = false } = {}) {
  const keys = [...Object.keys(BASIC_SETTINGS), ...(advanced ? Object.keys(KNOWN_KEYS) : [])];
  return keys.map((key) => ({ key, value: config.setting(key), source: config.sources[key] || 'default', description: BASIC_SETTINGS[key]?.description || KNOWN_KEYS[key] }));
}

export function writeConfigSetting(file, key, value) {
  key = configKey(key);
  const basic = BASIC_SETTINGS[key];
  const normalized = basic ? basicValue(key, value) : String(value);
  if (basic?.userOnly && path.resolve(file) !== path.resolve(userSettingsFile())) throw new Error(`${key} is read from ${userSettingsFile()} only.`);
  updateSettingsFile(file, (json) => {
    if (basic) {
      json[key] = normalized;
      if (json.env) { delete json.env[basic.legacy]; if (!Object.keys(json.env).length) delete json.env; }
    } else {
      json.env = { ...(json.env || {}), [key]: normalized };
      delete json.env[legacyKey(key)];
    }
  });
  return key;
}

export function unsetConfigSetting(file, key) {
  // Unknown env names may still be removed, including settings that this program no longer reads.
  try { key = configKey(key); } catch { /* old or unrelated env name */ }
  updateSettingsFile(file, (json) => {
    const basic = Object.hasOwn(BASIC_SETTINGS, key) ? BASIC_SETTINGS[key] : null;
    if (basic) delete json[key];
    if (json.env) {
      delete json.env[basic?.legacy || key];
      if (Object.hasOwn(KNOWN_KEYS, key)) delete json.env[legacyKey(key)];
      if (!Object.keys(json.env).length) delete json.env;
    }
  });
  return key;
}

function readJson(file) {
  try {
    // a BOM in front (Windows PowerShell's Set-Content -Encoding UTF8 writes one) made the whole file unreadable
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code !== 'ENOENT') process.stderr.write(`warning: could not parse ${file}: ${e.message}\n`);
    return null;
  }
}

export function settingsFiles(cwd) {
  const root = configRoot(cwd);
  return {
    user: path.join(CONFIG_DIR, 'settings.json'),
    project: path.join(root, 'settings.json'),
    local: path.join(root, 'settings.local.json'),
  };
}


// ---------------------------------------------------------------- trusting a project
//
// What a project can make this program run or send elsewhere: hooks and MCP servers (commands), and env (it can
// point the gateway, the shell or a provider somewhere else) in its .sev/settings.json and
// settings.local.json, and the MCP servers of its .mcp.json. A repository cloned from elsewhere carries them, so they
// apply only once the user trusted the project as it is: trusted-projects.json keeps, by project, a hash of them, and
// a change asks again. A project that has none of them asks nothing. SEV_TRUST_PROJECT=1 trusts without
// asking (a script, CI).
const trustFile = () => path.join(CONFIG_DIR, 'trusted-projects.json');
const projectKey = (cwd) => {
  const abs = path.resolve(cwd);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
};

// The project files of `cwd` (not the user's own: in the home directory, .sev/settings.json is the user's)
function projectFiles(files) {
  const user = path.resolve(files.user);
  const out = [];
  for (const scope of ['project', 'local']) if (path.resolve(files[scope]) !== user) out.push(files[scope]);
  return out;
}

// What of the project needs trust: {hash, items: [{kind: 'mcp'|'hooks'|'env', name, file}]}, or null when nothing.
export function projectRisk(cwd, files = settingsFiles(cwd)) {
  const parts = [];
  const items = [];
  for (const file of projectFiles(files)) {
    const json = readJson(file);
    if (!json) continue;
    const pick = { mcpServers: json.mcpServers || null, hooks: json.hooks || null, env: json.env || null };
    if (!pick.mcpServers && !pick.hooks && !pick.env) continue;
    parts.push([path.basename(file), pick]); // (names, not paths: the same project however its path is written)
    for (const name of Object.keys(pick.mcpServers || {})) items.push({ kind: 'mcp', name, file });
    for (const [event, entries] of Object.entries(pick.hooks || {})) if (Array.isArray(entries) && entries.length) items.push({ kind: 'hooks', name: event, file });
    for (const name of Object.keys(pick.env || {})) items.push({ kind: 'env', name, file });
  }
  const mcpFile = path.join(cwd, '.mcp.json');
  // (in the home directory, as its .sev/settings.json, a .mcp.json is the user's own)
  const mcpJson = path.resolve(cwd) === path.resolve(os.homedir()) ? null : readJson(mcpFile);
  if (mcpJson?.mcpServers && Object.keys(mcpJson.mcpServers).length) {
    parts.push(['.mcp.json', { mcpServers: mcpJson.mcpServers }]);
    for (const name of Object.keys(mcpJson.mcpServers)) items.push({ kind: 'mcp', name, file: mcpFile });
  }
  if (!items.length) return null;
  const hash = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return { hash, items };
}

function readTrust() {
  try {
    const data = JSON.parse(fs.readFileSync(trustFile(), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

export function projectTrusted(cwd, risk = projectRisk(cwd)) {
  if (!risk) return true;
  if (/^(1|true|yes)$/i.test(envSetting(process.env, 'SEV_TRUST_PROJECT') || '') || process.env.CLAUDE_PRO_SELF_CHECK === '1') return true;
  return readTrust()[projectKey(cwd)]?.hash === risk.hash;
}

// Trust the project as it is now (`hash`: what was shown to the user, which must still be what is there).
export function trustProject(cwd, hash) {
  const risk = projectRisk(cwd);
  if (!risk) return true;
  if (hash && hash !== risk.hash) return false;
  const data = readTrust();
  data[projectKey(cwd)] = { hash: risk.hash, at: Date.now() };
  writeJson(trustFile(), data, { pretty: true });
  return true;
}

export function untrustProject(cwd) {
  const data = readTrust();
  if (!data[projectKey(cwd)]) return;
  delete data[projectKey(cwd)];
  writeJson(trustFile(), data, { pretty: true });
}

export function loadConfig({ cwd = process.cwd(), flags = {} } = {}) {
  const env = {};
  const sources = {};
  const set = (obj, source) => {
    for (const [name, v] of Object.entries(obj || {})) {
      if (v === undefined || v === null) continue;
      const k = name.replace(/^CLAUDE_PRO_/, 'SEV_');
      if (name !== k && obj[k] != null) continue;
      env[k] = String(v);
      sources[k] = source;
    }
  };

  const files = settingsFiles(cwd);
  // Settings files can still carry "permissions" from other tools; there are no permission rules here, so they are ignored.
  const settings = { mcpServers: {}, hooks: {} };
  // a project's hooks, MCP servers and env apply once it is trusted (see projectRisk)
  const risk = projectRisk(cwd, files);
  const trusted = projectTrusted(cwd, risk);
  const projectOnes = new Set(projectFiles(files).map((f) => path.resolve(f)));
  for (const [scope, file] of Object.entries(files)) {
    let json = readJson(file);
    if (!json) continue;
    if (!trusted && projectOnes.has(path.resolve(file))) {
      const { mcpServers, hooks, env, ...safe } = json;
      json = safe;
    }
    set(json.env, file);
    for (const [key, spec] of Object.entries(BASIC_SETTINGS)) {
      if (spec.userOnly && scope !== 'user') continue;
      // A top-level field wins over its legacy spelling in the same file; later files win over earlier ones.
      const value = json[key] ?? (spec.legacy ? json.env?.[spec.legacy] : undefined);
      if (value == null) continue;
      try { settings[key] = basicValue(key, value); sources[key] = file; } catch { /* invalid: use the earlier value or default */ }
    }
    if (json.mcpServers) Object.assign(settings.mcpServers, json.mcpServers);
    for (const [event, entries] of Object.entries(json.hooks || {})) {
      if (Array.isArray(entries)) (settings.hooks[event] ||= []).push(...entries);
    }
    settings[scope] = json;
  }
  // Project level .mcp.json, same format as Claude Code.
  const mcpJson = trusted ? readJson(path.join(cwd, '.mcp.json')) : null;
  if (mcpJson?.mcpServers) Object.assign(settings.mcpServers, mcpJson.mcpServers);
  settings.projectTrust = risk && !trusted ? { needed: true, hash: risk.hash, items: risk.items } : null;

  const fromProcess = {};
  for (const k of [...Object.keys(KNOWN_KEYS), ...ENV_ONLY_KEYS]) {
    const value = envSetting(process.env, k);
    if (value !== undefined && value !== '') fromProcess[k] = value;
  }
  set(fromProcess, 'process environment');

  for (const key of ['model', 'effort']) {
    if (flags[key]) {
      // Long-running mode must be chosen explicitly for a session, not enabled by project settings.
      settings[key] = key === 'effort' && flags[key] === 'persistent' ? 'persistent' : basicValue(key, flags[key]);
      sources[key] = `--${key} flag`;
    }
  }

  if (flags.delegation) {
    settings.delegation = basicValue('delegation', flags.delegation);
    sources.delegation = '--delegate flag';
  }
  if (flags.fast) {
    settings.serviceTier = 'fast';
    sources.serviceTier = '--fast flag';
  }
  return new Config(env, sources, settings, cwd);
}

const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};
const isOn = (v) => /^(1|true|yes)$/i.test(String(v ?? '').trim());

// The input window of each model a gateway serves (max_input_tokens in its GET /v1/models, which fetchGatewayModels
// passes on here), by gateway and model id: what resolveModel takes. Kept on disk too (cache/gateway-models.json, the
// last list of each gateway), so that a new process has them before its first list arrives, and while the gateway
// does not answer: until then a model the gateway serves with 1M showed 200k (2026-11-20).
const servedWindows = new Map();
const servedFile = () => path.join(CONFIG_DIR, 'cache', 'gateway-models.json');
let servedOnDisk = null; // {url: {id: tokens}}, read once
function readServed() {
  if (servedOnDisk) return servedOnDisk;
  try { servedOnDisk = JSON.parse(fs.readFileSync(servedFile(), 'utf8')); } catch { /* none kept yet */ }
  if (!servedOnDisk || typeof servedOnDisk !== 'object') servedOnDisk = {};
  for (const [url, models] of Object.entries(servedOnDisk)) {
    for (const [id, tokens] of Object.entries(models || {})) {
      if (Number.isInteger(tokens) && tokens > 0 && !servedWindows.has(`${url}\n${id}`)) servedWindows.set(`${url}\n${id}`, tokens);
    }
  }
  return servedOnDisk;
}
export function noteServedModels(url, models) {
  const kept = readServed();
  const windows = {};
  for (const m of models || []) {
    const tokens = Number(m?.max_input_tokens);
    if (typeof m?.id === 'string' && Number.isInteger(tokens) && tokens > 0) {
      servedWindows.set(`${url}\n${m.id}`, tokens);
      windows[m.id] = tokens;
    }
  }
  // (written only when the list changed: it comes again every 10 minutes)
  if (!Object.keys(windows).length || JSON.stringify(kept[url]) === JSON.stringify(windows)) return;
  kept[url] = windows;
  try { writeJson(servedFile(), kept); } catch { /* kept in memory only */ }
}
const servedWindow = (url, id) => { readServed(); return servedWindows.get(`${url}\n${id}`); };

export class Config {
  constructor(env, sources, settings, cwd) {
    this.env = env;
    this.sources = sources;
    this.settings = settings;
    this.cwd = cwd;
    this.modelOverride = null; // set by /model during a session
    this.effortOverride = null; // set by /effort during a session
    this.effortBoost = null; // set by the model with the Effort tool, for the rest of the user's current request
    this.effortBoostKeepNext = false; // a restart continues the request: the next turn keeps the boost
  }

  get gatewayUrl() { return normalizeGatewayUrl(this.env.SEV_GATEWAY_URL); }
  // The gateway is one provider among the others (7bit in model names), connected when its key is saved.
  get gatewayConnected() { return Boolean(readGatewayLogin(this.gatewayUrl)); }
  providerConnected(id) { return id === GATEWAY_PROVIDER ? this.gatewayConnected : connectedProviders().some((p) => p.id === id); }
  providerName(id) { return id === GATEWAY_PROVIDER ? '7bit.fun' : providerInfo(id)?.name || id; }
  // Whether any provider is connected at all.
  get anyProviderConnected() { return this.gatewayConnected || connectedProviders().length > 0; }

  // Where the current model's requests go, for /status and the welcome box.
  get endpointLabel() {
    const provider = this.model.provider;
    const connected = this.providerConnected(provider) ? '' : ', not connected: /connect';
    if (provider === GATEWAY_PROVIDER) return `${this.gatewayUrl} (7bit.fun${connected})`;
    const info = providerInfo(provider);
    if (!info) return `${provider} (no such provider: /connect lists them)`;
    return `${normalizeBaseUrl(info.connection?.baseUrl || info.baseUrl, info.protocol)} (${info.name}${connected})`;
  }

  // The connected provider the Claude aliases (opus, sonnet, haiku) go to: the first of 7bit.fun and Anthropic that is
  // connected, in /connect's order; null with neither.
  claudeProvider() {
    if (this.gatewayConnected) return GATEWAY_PROVIDER;
    if (connectedProviders().some((p) => p.id === 'anthropic')) return 'anthropic';
    return null;
  }

  // What an alias names: the model of the provider that serves Claude here (Anthropic's newest of the family in the
  // list it gave, else the same id); 7bit.fun's when it is that provider, when neither is connected (the models
  // then cannot be reached: /connect is said), and with `gateway` (7bit/opus).
  aliasTarget(alias, { gateway = false } = {}) {
    const id = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' }[alias];
    if (!id) return null;
    if (!gateway && this.claudeProvider() === 'anthropic') {
      const listed = readConnections().anthropic?.models?.find((m) => m.id.includes(alias));
      return `anthropic/${listed?.id || id}`;
    }
    return `${GATEWAY_PROVIDER}/${id}`;
  }

  // The model when the settings name none: opus where a provider of Claude is connected, else the model chosen when the
  // first connected provider was connected (or the first it listed); opus when nothing is connected.
  defaultModelSpec() {
    if (this.claudeProvider()) return 'opus';
    for (const p of connectedProviders()) {
      const model = p.connection.model || p.connection.models?.[0]?.id;
      if (model) return `${p.id}/${model}`;
    }
    return 'opus';
  }

  // Resolve a model spec (alias or name, maybe with [1m]) to {id, provider, contextWindow, label}. The window is the
  // model's max_input_tokens from the gateway's model list, once loaded, else what is known of it here; [1m] asks for
  // 1M. A provider's model (deepseek/deepseek-v4-pro, see providers.js) is sent as its own id to its provider, with
  // the window, output limit and price it was listed with at /connect.
  resolveModel(spec) {
    let name = (spec || '').trim() || 'sonnet';
    let oneM = false;
    if (/\[1m\]$/i.test(name)) { oneM = true; name = name.replace(/\[1m\]$/i, ''); }
    const ref = splitModelRef(name);
    if (ref.provider !== GATEWAY_PROVIDER) {
      const listed = providerModel(ref.provider, ref.model);
      // (a list without windows, as DeepSeek's: what is known of the model here)
      const known = { ...knownModel(ref.model), ...Object.fromEntries(Object.entries(listed || {}).filter(([, v]) => v != null)) };
      const claudeOneM = /^claude-(?:(?:sonnet|haiku)-5(?:-|$)|opus-(?:5(?:-|$)|4-[78](?:-|$)))/i.test(ref.model);
      return {
        id: ref.model,
        provider: ref.provider,
        contextWindow: oneM ? 1_000_000 : known.window || (claudeOneM ? 1_000_000 : 200_000),
        label: `${ref.provider}/${ref.model}${oneM ? '[1m]' : ''}`,
        ...(known.maxOutput ? { maxOutput: known.maxOutput } : {}),
        ...(known.price ? { price: known.price } : {}),
      };
    }
    // A name without a provider is 7bit.fun's (as before there were others), and an alias goes where Claude is (see
    // aliasTarget); 7bit/<name> is 7bit.fun's in any case.
    const explicit = /^7bit\//i.test(name);
    name = ref.model;
    const aliased = this.aliasTarget(name.toLowerCase(), { gateway: explicit });
    if (aliased) {
      const inner = this.resolveModel(aliased);
      return { ...inner, contextWindow: oneM ? 1_000_000 : inner.contextWindow, label: `${explicit ? '7bit/' : ''}${name}${oneM ? '[1m]' : ''} (${inner.label})` };
    }
    // (the gateway's list, else the last one kept, else what is known of the model here)
    const served = servedWindow(this.gatewayUrl, name) || knownModel(name)?.window;
    const label = `${GATEWAY_PROVIDER}/${name}${oneM ? '[1m]' : ''}`;
    // GPT models are served by the gateway's Codex backend, whose standard window is 272k. A request above 272k costs
    // twice as much (see pricing.js), but the user wants the gateway's window here too (2026-10-27).
    if (/^gpt-/i.test(name)) return { id: name, provider: GATEWAY_PROVIDER, contextWindow: served || knownModel(name)?.window || 272_000, label };
    const nativeOneM = /^claude-(?:(?:sonnet|haiku)-5(?:-|$)|opus-(?:5(?:-|$)|4-[78](?:-|$)))/i.test(name);
    return { id: name, provider: GATEWAY_PROVIDER, contextWindow: oneM ? 1_000_000 : served || (nativeOneM ? 1_000_000 : 200_000), label };
  }

  // The selected model: the configured default unless /model has overridden it for this session.
  get configuredModelSpec() { return this.setting('model'); }
  get configuredEffort() { return this.setting('effort'); }
  get delegation() {
    if (this.delegationOverride) return this.delegationOverride;
    // Existing Ultra sessions opted into automatic delegation. An explicit policy wins.
    return this.settings.delegation ?? (this.effort === 'ultra' ? 'parallel' : 'auto');
  }
  get toolSearch() { return this.setting('toolSearch'); }
  get serviceTier() { return this.tierOverride ?? this.setting('serviceTier'); }

  setting(key) {
    const spec = BASIC_SETTINGS[key];
    if (key === 'model' && this.settings.model == null) return this.defaultModelSpec();
    return spec ? this.settings[key] ?? spec.default : this.env[key];
  }
  get modelSpec() { return this.modelOverride || this.configuredModelSpec; }
  get model() { return this.resolveModel(this.modelSpec); }
  // The model the user set for decisions and reviews (decisionModel), which the sub-agents defined with
  // `model: decision` run on (agents.js); null: none set, they run on the session's model like every other agent.
  get decisionModelSpec() { return String(this.setting('decisionModel') || '').trim() || null; }
  // The spec of the model a sub-agent definition runs on.
  agentModelSpec(def) { return (def?.model === 'decision' && this.decisionModelSpec) || this.modelSpec; }

  get effort() {
    const v = (this.effortBoost ?? this.effortOverride ?? this.configuredEffort).trim().toLowerCase();
    return v && v !== 'auto' && v !== 'default' ? v : null;
  }

  // Generous by default so large files can be written in one go; if the API turns out to allow
  // less, streamMessage learns the real limit from the error and clamps (see api.js).
  // The gateway holds back balance for max_tokens of output before each request, so a smaller default there keeps a
  // modest balance usable. 48K: in 812 Opus requests through it (2026-10-12) p99 was 14K, three went over 24K (the
  // longest that finished: 27K) and one was cut off at the old 32K; the hold is $0.96 on Opus instead of $0.64.
  get maxOutputTokens() { return int(this.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, 48_000); }
  get thinkingBudget() {
    return this.env.MAX_THINKING_TOKENS === undefined ? null : int(this.env.MAX_THINKING_TOKENS, null);
  }
  // The conversation uses the main TTL (default 1h); sub-agents, compaction and side queries use the other (5m).
  cacheTtl(bucket = 'main') {
    const own = normalizeTtl(this.setting(bucket === 'main' ? 'promptCacheTtl' : 'subagentPromptCacheTtl'));
    if (own) return own;
    // The gateway too: measured on its usage records (533 Opus requests), pauses of 5 to 60 minutes rewrote the whole
    // conversation 9 times at 1.25x, $14.77; writing every turn at 2x instead costs $2.80 more.
    return bucket === 'main' ? '1h' : '5m';
  }
  promptCachingDisabled() { return isOn(this.env.DISABLE_PROMPT_CACHING); }
  get apiTimeout() { return int(this.env.API_TIMEOUT_MS, 600_000); }
  get persistentBudgetUsd() { return this.setting('persistentBudgetUsd'); }
  get maxRetries() { return int(this.env.SEV_MAX_RETRIES, 6); }
  get rateLimitMaxWait() { return Math.max(0, int(this.env.SEV_RATE_LIMIT_MAX_WAIT_MS, 6 * 3_600_000)); }
  // A rate limit that does not say when it resets is tried again at most this far apart.
  get rateLimitPoll() { return 300_000; }
  // An overloaded API (529): the backoff, and how long to keep trying once the retries are used up (see planRetry).
  get overloadedRetryBaseDelay() { return 1000; }
  get overloadedRetryMaxDelay() { return 32_000; }
  get overloadedMaxWait() { return this.rateLimitMaxWait; }

  // At the model's input window (only sub-agent definitions may ask for a smaller one), less the room the compaction
  // itself takes: its request is the conversation with the instruction at its end, and its reply (the summary and
  // the thinking before it) counts against the window too. With no room left, the summary request of a
  // conversation at the window was refused as too long and the conversation sent again without its cache (895k
  // tokens of plain input on Opus, 2026-11-02; a request that fits reads them from the cache at a twentieth).
  compactWindow(model = this.model, own = 0) {
    const window = own > 0 ? Math.min(own, model.contextWindow) : model.contextWindow;
    return window - Math.min(40_000, Math.round(window * 0.05));
  }

  get bashDefaultTimeout() { return 600_000; }
  get bashMaxTimeout() { return 3_600_000; }
  get bashMaxOutput() { return 60_000; }
  // Tool results longer than this are saved to a file and only a preview is sent.
  get maxToolResultChars() { return 100_000; }
  // Clearing old tool results after a long pause (see Agent.clearAfterIdle): the gateway prompt cache has
  // expired by then, so retaining old tool payloads would only make the next request larger.
  get clearAfterIdle() { return true; }
  // How deep sub-agents may nest: the main agent is depth 0; an agent below this depth gets the Task tool.
  get maxSubagentDepth() { return 2; }

  get autoMemoryEnabled() { return !/^(1|true|yes)$/i.test(this.env.SEV_DISABLE_AUTO_MEMORY || ''); }
  get traceEnabled() {
    const value = this.env.SEV_TRACE;
    return value === undefined || !/^(0|false|no|off)$/i.test(String(value).trim());
  }

}

// Update the "env" block (or another top level key) of a settings file. A file that is there but is not
// valid JSON is an error, not an empty file: writing it back would throw away everything in it.
export function updateSettingsFile(file, mutate) {
  let json = {};
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (text !== null && text.trim()) {
    try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error(`${file} is not valid JSON (left as it is; fix it by hand)`); }
  }
  mutate(json);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // written aside and renamed over it, so that a crash or a full disk does not leave half a settings file; when the
  // rename is refused (Windows: the file held open by another program), written in place as before
  const text2 = JSON.stringify(json, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text2);
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(file, text2);
  }
}

// What /model and /effort chose, kept per provider in the "remembered" block of the user settings so that
// the choice is still the one in use at the next start (interactive or -p). It is applied as the session's
// override (applyRememberedChoices), so it wins over every configured value; only --model / --effort on
// the command line win over it, for that run. "/model default" and "/effort default" forget it.
const userSettingsFile = () => path.join(CONFIG_DIR, 'settings.json');

// Kept under the name of the provider they were made with, from when there were others: the gateway's.
const REMEMBERED_KEY = 'gateway';

// The models ticked in the web console's 模型列表 (provider/model): its model menus offer only these (and the
// default and the model in use); none ticked, all. CONFIG_DIR/picker-models.json, {models: [...]}.
const pickedFile = () => path.join(CONFIG_DIR, 'picker-models.json');
export function pickedModels() {
  const list = readJson(pickedFile())?.models;
  return Array.isArray(list) ? list.filter((m) => typeof m === 'string' && m.trim()) : [];
}
export function savePickedModels(models) {
  const list = [...new Set((Array.isArray(models) ? models : []).filter((m) => typeof m === 'string' && /^[^\s\x00-\x1f]{1,200}$/.test(m)))].slice(0, 500);
  writeJson(pickedFile(), { models: list }, { pretty: true });
  return list;
}

export function rememberedChoices() {
  const entry = readJson(userSettingsFile())?.remembered?.[REMEMBERED_KEY];
  return entry && typeof entry === 'object' ? entry : {};
}

// patch: {model?, effort?}; null or '' forgets that one. Returns whether the file changed.
export function rememberChoice(patch) {
  const before = rememberedChoices();
  const after = { ...before };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null || value === '') delete after[key];
    else after[key] = String(value);
  }
  if (JSON.stringify(after) === JSON.stringify(before)) return false;
  updateSettingsFile(userSettingsFile(), (json) => {
    const all = json.remembered && typeof json.remembered === 'object' ? json.remembered : {};
    if (Object.keys(after).length) all[REMEMBERED_KEY] = after;
    else delete all[REMEMBERED_KEY];
    if (Object.keys(all).length) json.remembered = all;
    else delete json.remembered;
  });
  return true;
}

// A running session may have an older settings snapshot. Resolve the picker badge and
// /model default as a fresh conversation here would, without changing any live settings.
export function newConversationModel(cwd) {
  const fresh = loadConfig({ cwd });
  applyRememberedChoices(fresh);
  return fresh.modelSpec;
}

export function applyRememberedChoices(config, flags = {}) {
  const remembered = rememberedChoices();
  if (!flags.model && typeof remembered.model === 'string' && remembered.model.trim()) config.modelOverride = remembered.model.trim();
  if (!flags.effort && typeof remembered.effort === 'string' && remembered.effort.trim() && remembered.effort.trim().toLowerCase() !== 'persistent') config.effortOverride = remembered.effort.trim().toLowerCase();
  return remembered;
}

// The 7bit.fun provider (the gateway, 7bit in model names): one of the providers, whose model requests go to a shared
// gateway (https://7bit.fun by default) with an API key of the user's gateway account, which pays for them from its
// balance. The user makes the key on the gateway's web page
// (its user page, "API 密钥") and pastes it into /connect (7bit.fun), which checks it (GET /v1/account) and saves it.
// (Until 2026-11-19 /login did, and before that it opened the gateway's page in the browser and took a key back
// through a local callback server.)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJson } from '../utils/jsonfile.js';
import { CONFIG_DIR, GATEWAY_DEFAULT_URL, normalizeGatewayUrl, noteServedModels, readGatewayLogin, forgetGatewayLogin } from '../config.js';
import { EFFORT_ORDER, parseEffortInfo } from './providers.js';

export { GATEWAY_DEFAULT_URL, normalizeGatewayUrl };
export const gatewayLoginFile = () => path.join(CONFIG_DIR, 'gateway.json');

// The login /connect saved for this gateway, {url, apiKey, account, savedAt}, or null when there is none. It is where
// the key of every gateway request comes from: there is no environment variable or .env file for it. A login saved
// with the gateway's old address is this gateway's (see normalizeGatewayUrl), and comes back with the new one.
export const gatewayLogin = (url) => readGatewayLogin(url);

// Where the gateway's users make their keys.
export const gatewayKeyPage = (url) => `${normalizeGatewayUrl(url)}/user#keys`;

export function saveGatewayLogin(login) {
  forgetGatewayLogin();
  writeJson(gatewayLoginFile(), { ...login, url: normalizeGatewayUrl(login.url), savedAt: new Date().toISOString() }, { pretty: true, mode: 0o600 });
}

export function clearGatewayLogin() {
  forgetGatewayLogin();
  try { fs.unlinkSync(gatewayLoginFile()); return true; } catch { return false; }
}

async function gatewayJson(url, init = {}, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error?.message || `HTTP ${res.status}`), { status: res.status });
  return body;
}

// The account behind a key: balance, usage totals (GET /v1/account).
export async function fetchGatewayAccount({ url, apiKey }, { fetchImpl = globalThis.fetch, signal } = {}) {
  const body = await gatewayJson(`${normalizeGatewayUrl(url)}/v1/account`, { headers: { authorization: `Bearer ${apiKey}` }, signal }, fetchImpl);
  return body.account;
}

// The models the gateway serves (GET /v1/models), kept per gateway and key. The reasoning fields are optional so
// older gateways still work; when present they are kept with the model for /effort and requests. Each model's
// max_input_tokens is its window (see Config.resolveModel).
// The first request waits for the list, so it gives up after a few seconds, and after a failure it is not asked again
// for a minute: a gateway whose /v1/models fails must not slow down every request. A list older than
// MODELS_MAX_AGE_MS is still answered at once, and a new one is fetched behind it; `fresh` (the /model and /effort
// pickers, the remote page's options) asks the gateway now and falls back to the kept list when it does not answer.
// The list used to be kept for the life of the process: a model the gateway added (or dropped) showed up in /model
// only after a restart.
const modelLists = new Map(); // key -> {list, at}
const modelListFailures = new Map(); // key -> {at, error}
const modelListFetches = new Map(); // key -> the request in flight, shared by its callers
const MODELS_TIMEOUT_MS = 5000;
const MODELS_RETRY_MS = 60_000;
const MODELS_MAX_AGE_MS = 10 * 60_000;

const listKey = ({ url, apiKey }) => `${normalizeGatewayUrl(url)}\n${apiKey}`;

// The last list of each gateway and key, on disk too (cache/gateway-model-lists.json; the key only as a hash): the
// web console's pickers read it instead of asking the gateway each time they open, also after a restart. Refreshed
// by every fetch, and by the console's 刷新模型列表 button.
const listFile = () => path.join(CONFIG_DIR, 'cache', 'gateway-model-lists.json');
const diskKey = ({ url, apiKey }) => `${normalizeGatewayUrl(url)} ${crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16)}`;
let diskListMemo = null; // {file, at, data}, so misses on every footer frame do not keep reading disk
const readListFile = ({ fresh = false } = {}) => {
  const file = listFile();
  if (!fresh && diskListMemo && diskListMemo.file === file && Date.now() - diskListMemo.at < 1000) return diskListMemo.data;
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none yet */ }
  diskListMemo = { file, at: Date.now(), data };
  return data;
};
function keepListOnDisk(login, list, images) {
  try {
    const all = readListFile({ fresh: true });
    all[diskKey(login)] = { at: Date.now(), list, images };
    diskListMemo = null;
    writeJson(listFile(), all);
  } catch { /* kept in memory still */ }
}

// The list kept for this login (in memory, else on disk) and when it was fetched, without asking the gateway:
// {list, at}, or null when there is none yet.
export function keptGatewayList(login) {
  if (!login?.url || !login?.apiKey) return null;
  const key = listKey(login);
  if (modelLists.has(key)) return modelLists.get(key);
  const kept = readListFile()[diskKey(login)];
  if (!Array.isArray(kept?.list)) return null;
  const entry = { list: kept.list, at: kept.at || 0, images: Array.isArray(kept.images) ? kept.images : undefined };
  modelLists.set(key, entry);
  return entry;
}
export const keptGatewayModels = (login) => keptGatewayList(login)?.list || null;

// One GET /v1/models at a time per key. It carries only its own timeout: a caller that gives up (its signal) leaves
// it running for the others and the cache (see untilAborted).
function requestModels(key, { url, apiKey }, { fetchImpl, timeoutMs }) {
  if (modelListFetches.has(key)) return modelListFetches.get(key);
  const base = normalizeGatewayUrl(url);
  const pending = gatewayJson(`${base}/v1/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeoutMs) }, fetchImpl)
    .then((body) => {
      // (an image model, which only the gateway's Images API serves, is no model to chat with: left out)
      const images = (body.data || []).filter((m) => typeof m?.id === 'string' && m.capabilities?.image_output?.supported)
        .map(({ id, pricing }) => ({ id, pricing }));
      const list = (body.data || []).filter((m) => typeof m?.id === 'string' && !m.capabilities?.image_output?.supported).map((m) => {
        const eff = parseEffortInfo(m);
        return {
          ...m,
          supported_reasoning_levels: eff.levels,
          default_reasoning_level: eff.defaultLevel,
          ...(!eff.supported ? { effortSupported: false } : {}),
        };
      });
      modelLists.set(key, { list, at: Date.now(), images });
      modelListFailures.delete(key);
      noteServedModels(base, list);
      keepListOnDisk({ url, apiKey }, list, images);
      return list;
    }, (e) => {
      modelListFailures.set(key, { at: Date.now(), error: e });
      throw e;
    })
    .finally(() => modelListFetches.delete(key));
  modelListFetches.set(key, pending);
  return pending;
}

const untilAborted = (promise, signal) => (!signal ? promise : new Promise((resolve, reject) => {
  const onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
  if (signal.aborted) return onAbort();
  signal.addEventListener('abort', onAbort, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
}));

export async function fetchGatewayModels(login, { fetchImpl = globalThis.fetch, signal, timeoutMs = MODELS_TIMEOUT_MS, fresh = false } = {}) {
  const key = listKey(login);
  const kept = modelLists.get(key);
  const failed = modelListFailures.get(key);
  const failedLately = failed && Date.now() - failed.at < MODELS_RETRY_MS;
  if (kept && !fresh) {
    if (Date.now() - kept.at >= MODELS_MAX_AGE_MS && !failedLately) requestModels(key, login, { fetchImpl, timeoutMs }).catch(() => {});
    return kept.list;
  }
  if (failedLately && !fresh) throw failed.error;
  try {
    return await untilAborted(requestModels(key, login, { fetchImpl, timeoutMs }), signal);
  } catch (e) {
    if (kept) return kept.list; // the gateway does not answer now: the list it gave last
    throw e;
  }
}

// The gateway's model list for a configuration, for the synchronous code that reads it: buildParams (a GPT model's
// effort levels) and Config.resolveModel (every model's window). When the gateway does not answer, the built-in
// values stand in. Never throws.
export async function loadGatewayModels(config, signal) {
  const login = gatewayLogin(config.gatewayUrl);
  if (!login) return;
  try { await fetchGatewayModels(login, { signal }); } catch { /* the built-in values stand in */ }
}

export function cachedGatewayModel(login, modelId) {
  if (!login?.url || !login?.apiKey) return null;
  return keptGatewayModels(login)?.find((m) => m.id === modelId) || null;
}

export function gatewayEfforts(model) { return parseEffortInfo(model).levels; }
export function gatewayDefaultEffort(model) { return parseEffortInfo(model).defaultLevel; }
export function gatewayEffortSupported(model) { return parseEffortInfo(model).supported; }
export function gatewayEffort(model, effort) { return nearestEffort(effort, gatewayEfforts(model)); }

// The level of `supported` nearest to `effort` (in EFFORT_ORDER), or `effort` itself when it is one of them or there
// are none.
export function nearestEffort(effort, supported) {
  if (!effort || !supported.length || supported.includes(effort)) return effort;
  const want = EFFORT_ORDER.indexOf(effort);
  if (want < 0) return supported[0];
  const dist = (level) => { const idx = EFFORT_ORDER.indexOf(level); return idx < 0 ? Infinity : Math.abs(idx - want); };
  return supported.reduce((best, item) => (dist(item) < dist(best) ? item : best), supported[0]);
}

// Log in with a key the user made on the gateway's page and pasted into /connect: checked with the account it belongs to
// (GET /v1/account) before it is saved. Resolves with the saved login and the account (its balance); throws {status}
// when the gateway refuses the key (401/403), and the gateway's error when it cannot be reached.
export async function loginWithKey({ url = GATEWAY_DEFAULT_URL, apiKey, fetchImpl = globalThis.fetch, signal } = {}) {
  const base = normalizeGatewayUrl(url);
  const key = String(apiKey || '').replace(/\s+/g, '');
  if (!key) throw new Error('no key was given');
  const account = await fetchGatewayAccount({ url: base, apiKey: key }, { fetchImpl, signal });
  const login = { url: base, apiKey: key, account: { id: account?.id, name: account?.name, email: account?.email } };
  saveGatewayLogin(login);
  return { ...login, balance: account };
}

export const formatUsd = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toFixed(n !== 0 && Math.abs(n) < 0.01 ? 4 : 2)}` : '-';
};

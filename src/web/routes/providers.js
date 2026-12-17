// Settings, remembered choices, model providers, gateway login, and model catalogue routes.

import fs from 'node:fs';
import { readJson } from '../../utils/jsonfile.js';
import {
  BASIC_SETTINGS, KNOWN_KEYS, envSetting, loadConfig, settingsFiles, writeConfigSetting, unsetConfigSetting,
  rememberChoice, pickedModels, savePickedModels,
} from '../../config.js';
import {
  PRESETS, GATEWAY_PROVIDER, readConnections, saveConnection, removeConnection, providerInfo, connectedProviders,
  listProviderModels, testProviderModel, modelsDevCatalogue, enrichModels, cleanProviderId, nextInstanceId,
  normalizeBaseUrl, validBaseUrl, parseEffortInfo, withKnownEffort,
} from '../../providers/providers.js';
import { gatewayLogin, loginWithKey, clearGatewayLogin, fetchGatewayAccount, fetchGatewayModels, keptGatewayList } from '../../providers/gateway.js';
import { refreshModelLists } from '../../providers/choices.js';
import { modelEffortLevels } from '../../providers/api.js';
import { httpError } from '../data.js';
import { home, mask, safe, displayName, rememberedChoice, scopeFile } from './ctx.js';

// ---------------------------------------------------------------- settings

function settingsView(project) {
  const cwd = project && fs.existsSync(project) ? project : home;
  const config = loadConfig({ cwd });
  const all = settingsFiles(cwd);
  // without a project, only the user's file (the home directory's "project" settings would be the same file)
  const files = cwd === home ? { user: all.user } : all;
  const perFile = Object.fromEntries(Object.entries(files).map(([scope, file]) => [scope, { file, json: readJson(file) }]));
  const inFile = (json, key) => {
    if (!json) return undefined;
    if (Object.hasOwn(BASIC_SETTINGS, key)) return json[key] ?? (BASIC_SETTINGS[key].legacy ? json.env?.[BASIC_SETTINGS[key].legacy] : undefined);
    return envSetting(json.env, key);
  };
  const entry = (key, basic) => ({
    key, basic,
    description: basic ? BASIC_SETTINGS[key].description : KNOWN_KEYS[key],
    default: basic ? BASIC_SETTINGS[key].default : null,
    userOnly: Boolean(basic && BASIC_SETTINGS[key].userOnly),
    value: safe(() => config.setting(key)) ?? null,
    source: config.sources[key] || 'default',
    scopes: Object.fromEntries(Object.entries(perFile).map(([scope, f]) => [scope, inFile(f.json, key) ?? null])),
  });
  return {
    project: project && cwd === project ? cwd : null,
    files,
    remembered: rememberedChoice(),
    entries: [...Object.keys(BASIC_SETTINGS).map((k) => entry(k, true)), ...Object.keys(KNOWN_KEYS).map((k) => entry(k, false))],
  };
}

// ---------------------------------------------------------------- providers & models

// What the gateway's own login is called in the console (名称, kept in providers.json under its id), else 7bit.fun.
const gatewayName = (connections = readConnections()) => (typeof connections[GATEWAY_PROVIDER]?.name === 'string' && connections[GATEWAY_PROVIDER].name.trim()) || '7bit.fun';

function providersView() {
  const connections = readConnections({ fresh: true });
  const config = loadConfig({ cwd: home });
  const login = gatewayLogin(config.gatewayUrl);
  const shown = (info) => {
    const c = info.connection;
    return {
      id: info.id, name: info.name, protocol: info.protocol, baseUrl: info.baseUrl, keyPage: info.keyPage || null, keyless: Boolean(info.keyless), custom: Boolean(info.custom), preset: info.preset || null,
      // (the provider's own name, whatever the user called this connection: what 添加供应商 lists)
      providerName: PRESETS.find((p) => p.id === (info.preset || info.id))?.name || (info.preset === GATEWAY_PROVIDER ? '7bit.fun' : info.name),
      connected: Boolean(c && (c.apiKey || info.keyless || info.custom)),
      key: c ? mask(c.apiKey) : '', model: c?.model || null, savedAt: c?.savedAt || null,
      models: (c?.models || []).map((m) => ({ id: m.id, name: m.name || null, window: m.window || null, price: m.price || null })),
    };
  };
  const custom = Object.keys(connections).filter((id) => !PRESETS.some((p) => p.id === id)).map((id) => providerInfo(id, connections)).filter(Boolean);
  return {
    gateway: { id: GATEWAY_PROVIDER, name: gatewayName(connections), url: config.gatewayUrl, connected: Boolean(login), key: login ? mask(login.apiKey) : '', account: login?.account || null, keyPage: `${config.gatewayUrl.replace(/\/+$/, '')}/user#keys` },
    presets: PRESETS.map((p) => shown(providerInfo(p.id, connections))),
    custom: custom.map(shown),
    model: config.setting('model'),
    effort: config.setting('effort'),
    remembered: rememberedChoice(),
  };
}

// The provider a request names: a built-in one (or one already connected, by its id), another account of a built-in
// one or of 7bit.fun ({instanceOf}), or one of the user's own ({custom: {name, protocol, baseUrl}}). A new connection's
// id is chosen when it is saved (see connectProvider): `id` here is what it will likely be.
function requestedProvider(body) {
  const connections = readConnections({ fresh: true });
  if (body?.custom) {
    const name = displayName(body.custom.name);
    if (!name) throw httpError(400, '请填写名称');
    const protocol = body.custom.protocol === 'openai' ? 'openai' : 'anthropic';
    const baseUrl = normalizeBaseUrl(body.custom.baseUrl, protocol);
    if (!validBaseUrl(baseUrl)) throw httpError(400, '地址要以 http:// 或 https:// 开头');
    // (an English name is the models' prefix, myrelay/gpt-5; another one, or one taken, gets a free id)
    return { id: nextInstanceId(cleanProviderId(name) || 'custom', connections), name, protocol, baseUrl, custom: true, connection: null, isNew: true };
  }
  if (body?.instanceOf) {
    const base = String(body.instanceOf);
    const gatewayUrl = loadConfig({ cwd: home }).gatewayUrl.replace(/\/+$/, '');
    const template = base === GATEWAY_PROVIDER
      ? { name: '7bit.fun', protocol: 'anthropic', baseUrl: gatewayUrl, keyPage: `${gatewayUrl}/user#keys` }
      : PRESETS.find((p) => p.id === base);
    if (!template) throw httpError(404, '没有这个供应商');
    return { ...template, id: nextInstanceId(base, connections), preset: base, connection: null, isNew: true };
  }
  const info = providerInfo(String(body?.id || ''), connections);
  if (!info) throw httpError(404, '没有这个供应商');
  return info;
}

async function checkProvider(body) {
  const info = requestedProvider(body);
  const apiKey = String(body.apiKey || '').trim() || info.connection?.apiKey || '';
  if (!apiKey && !info.keyless) throw httpError(400, '请填写 API Key');
  let listed;
  try {
    listed = await listProviderModels({ ...info, apiKey }, { signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw httpError(e.refused ? 400 : 502, e.refused ? `${info.name} 拒绝了这个 Key：${e.message}` : `连不上 ${info.name}：${e.message}`);
  }
  const catalogue = info.modelsDev ? await modelsDevCatalogue().catch(() => null) : null;
  const models = enrichModels(listed.models, catalogue, info.modelsDev);
  return { id: info.id, name: info.name, authHeader: listed.authHeader, models, current: info.connection?.model || null };
}

// As /connect does: one request to the model chosen, then the connection is saved (nothing before it answers).
async function connectProvider(body) {
  const info = requestedProvider(body);
  const existing = info.connection;
  const apiKey = String(body.apiKey || '').trim() || existing?.apiKey || '';
  if (!apiKey && !info.keyless) throw httpError(400, '请填写 API Key');
  const model = String(body.model || '').trim();
  if (!model) throw httpError(400, '请选择一个模型');
  let authHeader = body.authHeader || existing?.authHeader || null;
  let quirks = {};
  try {
    ({ authHeader, quirks } = await testProviderModel({ ...info, apiKey, authHeader, model }, { signal: AbortSignal.timeout(60_000) }));
  } catch (e) {
    throw httpError(400, `${model} 没有通过测试：${e.message}`);
  }
  const models = Array.isArray(body.models) && body.models.length ? body.models.filter((m) => m && typeof m.id === 'string').slice(0, 2000) : [{ id: model }];
  // a new one's id taken now (the file as it is after the test, not before it)
  const fresh = readConnections({ fresh: true });
  const id = info.isNew ? nextInstanceId(info.custom ? (cleanProviderId(info.name) || 'custom') : info.preset, fresh) : info.id;
  const name = displayName(body.name) || info.name;
  const builtIn = PRESETS.find((p) => p.id === id);
  saveConnection(id, {
    ...(info.custom ? { custom: true, protocol: info.protocol, baseUrl: info.baseUrl } : {}),
    ...(info.preset ? { preset: info.preset, ...(info.preset === GATEWAY_PROVIDER ? { protocol: 'anthropic', baseUrl: info.baseUrl } : {}) } : {}),
    // (a built-in provider under its own name keeps none: it follows the provider's)
    ...(info.custom || !builtIn || name !== builtIn.name ? { name } : {}),
    apiKey,
    authHeader: info.protocol === 'openai' ? 'bearer' : authHeader || 'x-api-key',
    ...(Object.keys(quirks || {}).length ? { quirks } : {}),
    model,
    models,
  });
  if (body.useNow) rememberChoice({ model: `${id}/${model}` });
  return { ...providersView(), connected: id };
}

// The model lists kept for the console's 模型列表 (what the pickers offer), nothing asked: the gateway's (as fetched
// last, see keptGatewayList) and each connected provider's (as /connect or 刷新模型列表 kept it), with what is known
// of each model: window, output limit, effort levels, price per million tokens.
function keptModelLists() {
  const config = loadConfig({ cwd: home });
  const groups = [];
  const login = gatewayLogin(config.gatewayUrl);
  if (login) {
    const kept = keptGatewayList(login);
    groups.push({
      id: GATEWAY_PROVIDER, name: gatewayName(), at: kept?.at || null,
      models: (kept?.list || []).map((m) => {
        const eff = parseEffortInfo(withKnownEffort(m.id, m));
        return {
          ref: `${GATEWAY_PROVIDER}/${m.id}`, id: m.id, name: m.display_name || null, vendor: m.vendor || m.owned_by || null,
          contextWindow: m.context_window || null, window: m.max_input_tokens || null, maxOutput: m.max_tokens || null,
          efforts: modelEffortLevels({ id: m.id, provider: GATEWAY_PROVIDER }, null, m).filter((e) => e !== 'persistent'), effortSupported: eff.supported,
          price: m.pricing && Number.isFinite(m.pricing.input_per_million_usd) ? { input: m.pricing.input_per_million_usd, output: m.pricing.output_per_million_usd } : null,
        };
      }),
    });
  }
  for (const p of connectedProviders(readConnections({ fresh: true }))) {
    const at = Date.parse(p.connection.savedAt || '');
    groups.push({
      id: p.id, name: p.name, at: Number.isFinite(at) ? at : null,
      models: (p.connection.models || []).map((m) => {
        const eff = parseEffortInfo(withKnownEffort(m.id, m));
        return {
          ref: `${p.id}/${m.id}`, id: m.id, name: m.name || null, vendor: null, window: m.window || null, maxOutput: m.maxOutput || null, efforts: eff.levels, effortSupported: eff.supported,
          price: m.price ? { input: m.price.input, output: m.price.output } : null,
        };
      }),
    });
  }
  // (also as provider/model, which the lists use: the setting may be an alias, opus)
  const refOf = (spec) => { if (!spec) return null; try { const m = config.resolveModel(spec); return `${m.provider}/${m.id}`; } catch { return spec; } };
  const remembered = rememberedChoice();
  return { groups, picked: pickedModels(), current: config.setting('model'), remembered, currentRef: refOf(remembered.model || config.setting('model')) };
}

// The models the console offers for the default model: those of the connected providers and of the gateway.
async function modelChoices() {
  const config = loadConfig({ cwd: home });
  const out = [];
  for (const p of connectedProviders()) {
    for (const m of p.connection.models || []) out.push({ ref: `${p.id}/${m.id}`, provider: p.name, window: m.window || null });
  }
  const login = gatewayLogin(config.gatewayUrl);
  if (login) {
    try {
      const list = keptGatewayList(login)?.list || await fetchGatewayModels(login, { signal: AbortSignal.timeout(8000) });
      for (const m of list || []) out.push({ ref: `7bit/${m.id}`, provider: '7bit.fun', window: m.max_input_tokens || null, efforts: modelEffortLevels({ id: m.id, provider: GATEWAY_PROVIDER }, null, m).filter((e) => e !== 'persistent') });
    } catch { /* the gateway's models are left out */ }
  }
  return { models: out, current: config.setting('model'), remembered: rememberedChoice() };
}

// ---------------------------------------------------------------- routes

export const providerRoutes = [
  ['GET', /^\/api\/settings$/, (req, m, b, url) => settingsView(url.searchParams.get('project'))],
  ['POST', /^\/api\/settings$/, (req, m, body) => {
    const file = scopeFile(body?.scope || 'user', body?.project);
    if (body?.unset) unsetConfigSetting(file, String(body.key));
    else {
      try { writeConfigSetting(file, String(body?.key), body?.value); } catch (e) { throw httpError(400, e.message); }
    }
    return settingsView(body?.project);
  }],
  ['POST', /^\/api\/remembered$/, (req, m, body) => {
    if (body?.effort === 'persistent') throw httpError(400, '持续推理只能在当前会话中开启，不能设为默认值');
    rememberChoice({ ...(body && 'model' in body ? { model: body.model || null } : {}), ...(body && 'effort' in body ? { effort: body.effort || null } : {}) });
    return { remembered: rememberedChoice() };
  }],

  ['GET', /^\/api\/providers$/, () => providersView()],
  ['GET', /^\/api\/models$/, () => modelChoices()],
  ['GET', /^\/api\/models\/kept$/, () => keptModelLists()],
  ['POST', /^\/api\/models\/picked$/, (req, m, body) => ({ picked: savePickedModels(body?.models) })],
  ['POST', /^\/api\/models\/refresh$/, async () => ({ ...(await refreshModelLists(loadConfig({ cwd: home }))), view: providersView() })],
  ['POST', /^\/api\/providers\/check$/, (req, m, body) => checkProvider(body)],
  ['POST', /^\/api\/providers\/connect$/, (req, m, body) => connectProvider(body)],
  ['DELETE', /^\/api\/providers\/([a-z0-9-]+)$/, (req, [id]) => {
    if (!removeConnection(id)) throw httpError(404, '这个供应商没有连接');
    return providersView();
  }],
  ['POST', /^\/api\/gateway$/, async (req, m, body) => {
    const config = loadConfig({ cwd: home });
    if (body?.apiKey) {
      try { await loginWithKey({ url: config.gatewayUrl, apiKey: body.apiKey, signal: AbortSignal.timeout(15_000) }); } catch (e) { throw httpError(e.status === 401 || e.status === 403 ? 400 : 502, e.message); }
    } else if (!gatewayLogin(config.gatewayUrl)) throw httpError(400, '请先粘贴 Key');
    // its name in the console (名称): 7bit.fun unless the user gave another
    if (body && 'name' in body) {
      const name = displayName(body.name);
      if (name && name !== '7bit.fun') saveConnection(GATEWAY_PROVIDER, { name }); else removeConnection(GATEWAY_PROVIDER);
    }
    // its model list at once (as /connect keeps a provider's): its tab in 模型列表 is not empty
    const login = gatewayLogin(config.gatewayUrl);
    if (login) await fetchGatewayModels(login, { fresh: true, timeoutMs: 10_000 }).catch(() => {});
    return providersView();
  }],
  // the account behind the gateway key: its balance, for the 7bit.fun tab
  ['GET', /^\/api\/gateway\/account$/, async () => {
    const login = gatewayLogin(loadConfig({ cwd: home }).gatewayUrl);
    if (!login) throw httpError(404, '没有连接 7bit.fun');
    try {
      const account = await fetchGatewayAccount(login, { signal: AbortSignal.timeout(6000) });
      return { balance: account?.available_usd ?? account?.balance_usd ?? null, email: account?.email || login.account?.email || null, name: account?.name || null };
    } catch (e) { return { balance: null, email: login.account?.email || null, error: e.message }; }
  }],
  ['DELETE', /^\/api\/gateway$/, () => { clearGatewayLogin(); return providersView(); }],
];

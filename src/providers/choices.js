// Model and reasoning-effort choice lists shared by the REPL commands, hosted sessions, and the web console.

import { newConversationModel, pickedModels } from '../config.js';
import { responsesRoute } from './model-routing.js';
import { gatewayLogin, fetchGatewayModels, keptGatewayModels } from './gateway.js';
import {
  GATEWAY_PROVIDER, connectedProviders, readConnections, saveConnection,
  listProviderModels, modelsDevCatalogue, enrichModels,
} from './providers.js';
import { defaultEffort, effortSupported, effortToSend, modelEffortLevels } from './api.js';

const isGpt = (modelId) => /^gpt-/i.test(modelId);
const formatTokens = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

// The effort the page shows for a session: the level its requests carry (the one chosen, as the model takes it),
// else the model's default, else auto (none is sent); null for a model that takes no effort.
export function shownEffort(cfg) {
  const model = cfg.model;
  const supported = effortSupported(model, cfg);
  const sent = effortToSend(cfg, model, cfg.effort);
  const effort = sent && supported ? sent : null;
  return effort || defaultEffort(model, cfg) || (supported ? 'auto' : null);
}

// The models of the providers connected with /connect, for /model: each provider's list asked for anew (4 seconds at
// most), with what was kept at /connect about them (windows, prices); without an answer, the list kept then.
// `cached` (the web console's pickers): the kept lists only, nothing asked (its 刷新模型列表 button renews them).
async function providerModelChoices({ cached = false } = {}) {
  const groups = await Promise.all(connectedProviders().map(async (info) => {
    let listed = null;
    if (!cached) try {
      listed = (await listProviderModels({ ...info, ...info.connection, baseUrl: info.connection.baseUrl || info.baseUrl }, { timeoutMs: 4000, kinds: [info.connection.authHeader || 'x-api-key'] })).models;
    } catch { /* the kept list */ }
    const kept = info.connection.models || [];
    const models = listed?.length ? listed.map((m) => ({ ...kept.find((k) => k.id === m.id), ...m })) : kept;
    return models.map((m) => ({
      value: `${info.id}/${m.id}`,
      label: `${info.id}/${m.id}`,
      description: [info.name, m.name && m.name !== m.id ? m.name : '', m.window ? `${formatTokens(m.window)} context` : ''].filter(Boolean).join(' · '),
      // (for the web console's menus: the model's own name, its provider, the window)
      name: m.name && m.name !== m.id ? m.name : null, provider: info.name, window: m.window || null,
    }));
  }));
  return groups.flat();
}

// What /model offers: [{value, label, description}] in plain text, the default first. `value` is what /model <value>
// takes. Every connected provider's models, provider/model, 7bit.fun's among them; the Claude aliases where a provider
// of Claude is connected. A provider that is not connected offers nothing.
// `cached`: the lists kept from before (see providerModelChoices); the gateway is asked only when none is kept yet.
// `picked` (the web console's menus, see pickedModels): a set of provider/model; when it has any, only those are
// offered by their full names (not the aliases), with the default and the model in use.
export async function modelChoices(cfg, { cached = false, picked = null } = {}) {
  const preferred = newConversationModel(cfg.cwd);
  const opts = [{ value: 'default', label: 'Default', target: preferred, description: `${preferred} → ${cfg.resolveModel(preferred).label}` }];
  const tag = (m) => `${m.provider}/${m.id}`;
  const aliased = new Set();
  if (cfg.claudeProvider()) {
    for (const a of ['opus', 'sonnet', 'haiku']) {
      const target = cfg.resolveModel(cfg.aliasTarget(a));
      aliased.add(tag(target));
      opts.push({ value: a, label: a, description: `→ ${target.label}`, name: a, provider: cfg.providerName(target.provider), target: `${target.provider}/${target.id}` });
    }
  }
  const others = providerModelChoices({ cached });
  const gateway = [];
  const login = gatewayLogin(cfg.gatewayUrl);
  if (login) {
    let served = cached ? keptGatewayModels(login) : null;
    if (!served) try { served = await fetchGatewayModels(login, { signal: AbortSignal.timeout(4000), fresh: !cached }); } catch { /* offline: the fallback below */ }
    for (const m of served?.length ? served : [{ id: 'gpt-6.1-sol' }]) {
      gateway.push({
        value: `${GATEWAY_PROVIDER}/${m.id}`, label: `${GATEWAY_PROVIDER}/${m.id}`, description: ['7bit.fun', isGpt(m.id) ? 'OpenAI, through the gateway\'s Codex login' : m.display_name || ''].filter(Boolean).join(' · '),
        name: m.display_name && m.display_name !== m.id ? m.display_name : null, provider: '7bit.fun', vendor: m.vendor || m.owned_by || null, window: m.max_input_tokens || null,
      });
    }
  }
  const providers = await others;
  opts.push(...gateway.filter((o) => !aliased.has(o.value)), ...providers.filter((o) => !aliased.has(o.value)));
  if (!picked?.size) return opts;
  const kept = [opts[0], ...[...gateway, ...providers].filter((o) => picked.has(o.value))];
  // the model in use stays listed (it is shown as the current one), unless a ticked entry is that model already
  const chosen = cfg.modelOverride;
  const sameModel = (o) => { try { const m = cfg.resolveModel(o.value); return m.id === cfg.model.id && m.provider === cfg.model.provider; } catch { return false; } };
  if (chosen && !kept.some((o) => o.value === chosen || (o.value !== 'default' && sameModel(o)))) {
    const current = opts.find((o) => o.value === chosen) || { value: chosen, label: chosen, description: '' };
    kept.splice(1, 0, current);
  }
  return kept;
}

// The web menu marks the default on its model's row instead of offering a separate Default entry.
export async function webModelChoices(cfg) {
  const [defaultOption, ...models] = await modelChoices(cfg, { cached: true, picked: new Set(pickedModels()) });
  const find = (list, spec) => {
    const exact = list.find((o) => o.value === spec);
    if (exact) return exact;
    const { provider, id } = cfg.resolveModel(spec);
    return list.find((o) => o.value === `${provider}/${id}`) || list.find((o) => {
      // Full refs have already been matched; only aliases or the retained override can resolve to a different ref.
      if (o.value.includes('/') && o.value !== cfg.modelOverride) return false;
      const m = cfg.resolveModel(o.value);
      return m.provider === provider && m.id === id;
    });
  };
  let preferred = find(models, defaultOption.target);
  if (!preferred) {
    // The default is not among the ticked models: listed anyway, first, by its full name as the ticked ones are, so
    // that the menu can go back to it.
    let ref = defaultOption.target;
    try { const m = cfg.resolveModel(ref); ref = `${m.provider}/${m.id}`; } catch { /* as written */ }
    const entry = (await modelChoices(cfg, { cached: true, picked: new Set([ref]) })).find((o) => o.value === ref);
    preferred = entry || { value: ref, label: ref, description: '' };
    models.unshift(preferred);
  }
  const current = find(models, cfg.modelSpec);
  return models.map((o) => ({ ...o, isDefault: o === preferred, current: o === current }));
}

// Ask the gateway and every connected provider for their models now, and keep what they say (the gateway's list on
// disk, each provider's in its connection): what `cached` choices offer from then on. Resolves with what each said.
export async function refreshModelLists(cfg) {
  const out = { gateway: null, providers: [] };
  const jobs = [];
  const login = gatewayLogin(cfg.gatewayUrl);
  if (login) {
    jobs.push(fetchGatewayModels(login, { fresh: true, timeoutMs: 15_000 })
      .then((list) => { out.gateway = { count: list.length }; }, (e) => { out.gateway = { error: e.message }; }));
  }
  let catalogue = null;
  for (const info of connectedProviders(readConnections({ fresh: true }))) {
    jobs.push((async () => {
      try {
        const listed = await listProviderModels({ ...info, ...info.connection, baseUrl: info.connection.baseUrl || info.baseUrl }, { timeoutMs: 20_000, kinds: [info.connection.authHeader || 'x-api-key'] });
        if (!listed.models?.length) throw new Error('no models listed');
        if (info.modelsDev) catalogue ??= modelsDevCatalogue().catch(() => null);
        const kept = info.connection.models || [];
        const models = enrichModels(listed.models, info.modelsDev ? await catalogue : null, info.modelsDev)
          .map((m) => ({ ...kept.find((k) => k.id === m.id), ...m })).slice(0, 2000);
        saveConnection(info.id, { ...readConnections({ fresh: true })[info.id], models });
        out.providers.push({ id: info.id, name: info.name, count: models.length });
      } catch (e) {
        out.providers.push({ id: info.id, name: info.name, error: e.message });
      }
    })());
  }
  await Promise.all(jobs);
  return out;
}

// What /effort offers for the current model: {levels, options: [{value, label, description}]} in plain text (the
// levels, auto, default), or empty when the model does not support reasoning effort.
export async function effortChoices(cfg, { cached = false } = {}) {
  const model = cfg.model;
  const id = model.id;
  let info = null;
  if (model.provider === GATEWAY_PROVIDER) {
    const login = gatewayLogin(cfg.gatewayUrl);
    const kept = cached ? keptGatewayModels(login) : null;
    if (kept) info = kept.find((m) => m.id === id) || null;
    else if (login) {
      try { info = (await fetchGatewayModels(login, { signal: AbortSignal.timeout(4000), fresh: !cached })).find((m) => m.id === id) || null; } catch { /* use local cache or generic levels */ }
    }
  }
  const levels = modelEffortLevels(model, cfg, info);
  if (!levels.length) return { levels: [], options: [] };
  const configured = cfg.configuredEffort;
  const fallback = defaultEffort(model, cfg, info);
  const budget = cfg.persistentBudgetUsd === 0 ? 'no spending limit' : `~$${cfg.persistentBudgetUsd} soft budget per turn`;
  return {
    levels,
    options: [
      ...levels.map((e) => ({ value: e, label: e, description: e === 'persistent' ? `${responsesRoute(model) === 'openai' ? 'OpenAI hosted' : 'Sev local deadline + highest fixed effort'} · up to 24h · ${budget}` : '' })),
      { value: 'auto', label: 'auto', description: fallback ? `model default: ${fallback}` : 'use API default' },
      { value: 'default', label: 'default', description: `configured: ${configured}` },
    ],
  };
}

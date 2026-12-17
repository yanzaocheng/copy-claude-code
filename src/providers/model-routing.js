import { createHash } from 'node:crypto';
import { gatewayLogin, cachedGatewayModel, nearestEffort } from './gateway.js';
import { GATEWAY_PROVIDER, providerEndpoint, providerInfo, providerModel, parseEffortInfo, withKnownEffort } from './providers.js';
import { APIError } from './api-error.js';

export const isAstra63 = (id) => /^gpt-6\.3-astra(?:-\d{4}-?\d{2}-?\d{2})?$/i.test(id);

// A compatible third-party Chat Completions provider is not necessarily a Responses provider.
export function responsesRoute(model) {
  const id = typeof model === 'string' ? model : model?.id;
  if (!/^gpt-(?:[5-9]|\d{2,})(?:[.-]|$)/i.test(id) || /[:@]/.test(id)) return null;
  const provider = model?.provider || GATEWAY_PROVIDER;
  if (provider === GATEWAY_PROVIDER || provider === 'openai') return provider;
  const preset = providerInfo(provider)?.preset;
  return preset === GATEWAY_PROVIDER || preset === 'openai' ? preset : null;
}

// The provider a model is served by: the gateway's for a model without one (and for a bare id).
export const providerOf = (model) => (model && typeof model === 'object' && model.provider) || GATEWAY_PROVIDER;

// Where a model's requests go and with what key: the gateway (its key from /connect, as a bearer token), or a provider
// connected with /connect (see providers.js). Without one the request fails the way a refused key does.
export function endpointFor(config, model) {
  const provider = providerOf(model);
  if (provider === GATEWAY_PROVIDER) {
    const key = gatewayLogin(config.gatewayUrl)?.apiKey;
    if (!key) throw new APIError(`7bit.fun is not connected (its models: 7bit/…). Run /connect 7bit.fun, or /model for another provider's model.`, { status: 401, retryable: false });
    return { provider, name: '7bit.fun', protocol: 'anthropic', baseURL: config.gatewayUrl, key, bearer: true };
  }
  try {
    return providerEndpoint(provider);
  } catch (e) {
    throw new APIError(e.message, { status: 401, retryable: false });
  }
}

// Learned limits and downgrades belong to just this connection, including when an account is replaced.
// The credential itself is not a key in any of these tables.
export function modelKey(config, model, ep = null) {
  if (!ep && config) {
    try { ep = endpointFor(config, model); } catch { /* offline metadata lookup */ }
  }
  return createHash('sha256').update(JSON.stringify([providerOf(model), modelIdOf(model), ep?.baseURL, ep?.protocol, ep?.key])).digest('hex');
}

const legacyOnly = new Set();
const functionPatchOnly = new Set();
export const refuseResponses = (key) => legacyOnly.add(key);
export const refuseFreeform = (key) => functionPatchOnly.add(key);

export function resolveRoute(config, model) {
  const ep = endpointFor(config, model);
  const key = modelKey(config, model, ep);
  const candidate = responsesRoute(model);
  const native = legacyOnly.has(key) ? null : candidate;
  return { ep, key, native, fallbackReason: candidate && !native ? 'responses_unavailable' : null };
}

export function modelRoute(config, model) {
  try {
    const { ep, native } = resolveRoute(config, model);
    return { gateway: ep.provider === GATEWAY_PROVIDER, protocol: native ? 'responses' : ep.protocol };
  } catch { return null; }
}

const officialBase = (url) => url === 'https://api.openai.com/v1';
function officialConnection(model) {
  try { return officialBase(providerEndpoint(providerOf(model)).baseURL); } catch { return false; }
}

// With a config use the same connected route as streamMessage, not merely the spelling of the model.
export function modelCapabilities(model, config = null, route = null) {
  if (!route && config) {
    try { route = resolveRoute(config, model); } catch { route = { native: null }; }
  }
  const nativeResponses = !!(route ? route.native : responsesRoute(model));
  const id = modelIdOf(model);
  const astra = nativeResponses && isAstra63(id);
  // A model name or OpenAI-compatible preset does not authorize uploading media,
  // premium inference or hosted tools. Check the actual connected endpoint.
  const direct = route?.native === 'openai' && officialBase(route.ep?.baseURL);
  const persistent = astra && modelEffortLevels(model, config).includes('persistent');
  return {
    nativeResponses, originalImages: astra, freeformPatch: astra && !functionPatchOnly.has(route?.key),
    persistent, persistentMode: !persistent ? null : direct ? 'hosted' : 'client',
    audioInput: direct && astra, videoInput: direct && astra,
    fast: direct && (astra || /^gpt-6(?:\.2-astra|\.[12]-sol|-luna|-astra|-sol|\.1-terra)$/.test(id)),
    hostedSearch: direct && /^gpt-(?:5\.(?:[4-9]|\d{2,})|[6-9]|\d{2,})(?:[.-]|$)/i.test(id),
  };
}

// Output ceilings the API has told us about (learned from "max_tokens too large" errors).
const outputCaps = new Map();
export const learnOutputLimit = (key, limit) => outputCaps.set(key, limit);
// Models that refused the effort parameter (Haiku does): it is left out for them from then on.
const noEffort = new Set();
export const refuseEffort = (key) => noEffort.add(key);
const modelIdOf = (model) => (typeof model === 'string' ? model : String(model?.id || ''));
// What is known of a model's effort: its entry in its provider's list (the gateway's, or the one /connect kept; `meta`
// when the caller has it already), with Sev's own table under it (DeepSeek's levels, which its list leaves out).
const modelMeta = (config, model, meta = null) => {
  const id = modelIdOf(model);
  if (!id) return null;
  if (meta) return withKnownEffort(id, meta);
  const provider = (model && typeof model === 'object' && model.provider) || (config?.model?.id === id ? config.model.provider : GATEWAY_PROVIDER);
  const listed = provider === GATEWAY_PROVIDER ? (config ? cachedGatewayModel(gatewayLogin(config.gatewayUrl), id) : null) : providerModel(provider, id);
  return withKnownEffort(id, listed);
};
export function effortSupported(model, config = null, meta = null) {
  if (noEffort.size && noEffort.has(modelKey(config, model))) return false;
  return parseEffortInfo(modelMeta(config, model, meta)).supported;
}

// The effort levels Claude takes, as Claude Code's /effort offers them, and the generic fallback when an upstream
// model list gives none.
export const FIXED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_EFFORTS = FIXED_EFFORTS;
export const GENERIC_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// The effort levels this model offers: what the upstream model list advertised when present, [] when the model does
// not take effort, else Claude's levels or the generic list.
export function modelEffortLevels(model, config = null, meta = null) {
  const id = modelIdOf(model);
  const info = modelMeta(config, model, meta);
  if (!effortSupported(model, config, info)) return [];
  const remote = parseEffortInfo(info).levels;
  const route = responsesRoute(model);
  if (isAstra63(id) && route && !(legacyOnly.size && legacyOnly.has(modelKey(config, model)))) {
    const fixed = remote.length ? FIXED_EFFORTS.filter((level) => remote.includes(level)) : [...FIXED_EFFORTS];
    if ((route === 'openai' && officialConnection(model)) ||
        (route === GATEWAY_PROVIDER && remote.includes('persistent') && fixed.length)) fixed.push('persistent');
    return fixed;
  }
  if (remote.length) return remote.filter((v) => v !== 'persistent' && v !== 'ultra');
  if (/^claude-/i.test(id)) return CLAUDE_EFFORTS;
  return GENERIC_EFFORTS;
}

// The effort a model uses when none is sent: what the upstream model list advertised, else Claude's documented
// defaults (docs.claude.com, "Effort": medium on Opus 5.5 and Haiku 5.5, high on the other models that take one);
// null for a model that takes none or is not known.
export function defaultEffort(model, config = null, meta = null) {
  const id = modelIdOf(model);
  const info = modelMeta(config, model, meta);
  if (!effortSupported(model, config, info)) return null;
  const remote = parseEffortInfo(info).defaultLevel;
  // Orchestration modes must never be activated by a provider's default.
  if (remote && !['persistent', 'ultra'].includes(remote)) return remote;
  if (/^claude-(?:opus|haiku)-5-5(?:-|$)/i.test(id)) return 'medium';
  if (/^claude-(?:fable|mythos|opus-(?:5|4-[5-8])|sonnet-(?:5|4-6))(?:-|$)/i.test(id)) return 'high';
  return null;
}

// The level a request for this model carries when `effort` is chosen: the one the provider uses for it where its map
// is known (DeepSeek's), else the nearest one the model takes; null when the model does not support effort.
export function effortToSend(config, model, effort) {
  if (!effort) return effort;
  const info = modelMeta(config, model);
  const modes = modelEffortLevels(model, config, info);
  if (effort === 'persistent') return modes.includes('persistent') ? 'persistent' : null;
  const levels = modes.filter((v) => v !== 'persistent');
  if (!levels.length) return null;
  if (effort === 'ultra') effort = 'max';
  const mapped = parseEffortInfo(info).map?.[effort];
  return mapped && levels.includes(mapped) ? mapped : nearestEffort(effort, levels);
}

// Pull the allowed maximum out of an error such as
//   "max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-..."
//   "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]"
export function parseMaxTokensLimit(message) {
  const text = String(message || '');
  if (!/max_(?:output_)?tokens|output tokens/i.test(text)) return null;
  const m = /max_(?:output_)?tokens:\s*\d+\s*>\s*(\d+)/i.exec(text)
    || /range of max_(?:output_)?tokens is \[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(text)
    || /(?:maximum|at most|limit(?:ed)? (?:of|to)|<=|less than or equal to)[^\d]{0,40}(\d{3,7})/i.exec(text);
  const n = m ? parseInt(m[1], 10) : 0;
  return n >= 256 ? n : null;
}

export function outputLimit(config, model, native = !!responsesRoute(model) && !legacyOnly.has(modelKey(config, model))) {
  const wanted = native && responsesRoute(model) === 'openai' && isAstra63(model.id) && !config.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS
    ? 128_000 : config.maxOutputTokens;
  const learned = outputCaps.size && outputCaps.get(modelKey(config, model));
  return Math.min(wanted, model.maxOutput || Infinity, learned || Infinity);
}

// Common request policy, before either protocol chooses its own wire fields.
export function requestSettings(config, { model, maxTokens, effort }, native) {
  const toCodex = providerOf(model) === GATEWAY_PROVIDER && /^gpt-/i.test(model.id);
  const selected = (effort === undefined ? config.effort : effort) || (toCodex ? defaultEffort(model, config) : null);
  let level = effortToSend(config, model, selected);
  if (selected === 'persistent' && (!native || level !== 'persistent')) {
    throw new APIError('Persistent reasoning requires a supported OpenAI Responses model. Select a fixed /effort for this route.', { status: 400, retryable: false });
  }
  // A gateway's client-managed deadline isn't OpenAI hosted persistent reasoning.
  // Keep fixed reasoning enabled there; never send a fictional 'disabled' effort.
  if (level === 'persistent' && responsesRoute(model) === GATEWAY_PROVIDER) level = effortToSend(config, model, 'max');
  const limit = maxTokens ? Math.min(maxTokens, outputCaps.get(modelKey(config, model)) || Infinity) : outputLimit(config, model, native);
  return { maxTokens: limit, effort: level, toCodex };
}

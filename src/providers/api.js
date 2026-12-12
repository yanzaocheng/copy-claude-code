// Shared request runner. Native Responses and the Messages SDK (also used for Chat Completions)
// share retry, cost, cancellation and progress handling.

// The SDK is loaded with the first request: importing it took about 70 ms of every start, restarts included.
let Anthropic = null;
import { parseRateLimit, parseRetryAfter, planRetry, sleepUntil, timing } from './ratelimit.js';
import { cacheControl, cachePlanOf, fingerprint } from '../core/cache.js';
import { gatewayLogin, loadGatewayModels, cachedGatewayModel, nearestEffort } from './gateway.js';
import { GATEWAY_PROVIDER, providerEndpoint, providerModel, parseEffortInfo, withKnownEffort, priceCost } from './providers.js';
import { chatFetch } from './openai-chat.js';
import { isAstra63, openResponses, responsesRoute } from './openai-responses.js';
import { fitImagesIn } from '../utils/images.js';
import { wellFormed } from '../utils/text.js';
import { costOf, costAt, listedPrice } from './pricing.js';

const SIGNATURE_PREFIX = 'cgw1:';

// The provider a model is served by: the gateway's for a model without one (and for a bare id).
const providerOf = (model) => (model && typeof model === 'object' && model.provider) || GATEWAY_PROVIDER;
// A model as the per-model memories below know it: the same id at two providers is two models.
const keyOf = (model) => `${providerOf(model)}|${typeof model === 'string' ? model : model?.id}`;

// Where a model's requests go and with what key: the gateway (its key from /connect, as a bearer token), or a provider
// connected with /connect (see providers.js). Without one the request fails the way a refused key does.
function endpointFor(config, model) {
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

// How a model is reached: Messages and Responses have server-side search; Chat Completions does not.
export function modelRoute(config, model) {
  try {
    const ep = endpointFor(config, model);
    return { gateway: providerOf(model) === GATEWAY_PROVIDER, protocol: responsesRoute(model) && !legacyOnly.has(`${ep.baseURL}|${keyOf(model)}`) ? 'responses' : ep.protocol };
  } catch { return null; }
}

// One client per endpoint and key, kept while they stay the same. A Chat Completions provider gets a fetch that
// translates (see openai-chat.js); the SDK above it does not know.
const clients = new Map();
export async function getClient(config, model = config.model) {
  Anthropic ??= (await import('@anthropic-ai/sdk')).default;
  const ep = endpointFor(config, model);
  const key = `${ep.provider}|${ep.protocol}|${ep.baseURL}|${ep.bearer}|${ep.key}|${config.apiTimeout}`;
  const kept = clients.get(ep.provider);
  if (kept?.key === key && kept.fetch === globalThis.fetch) return kept.client;
  // (null, not left out: the SDK would take the other one from ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN)
  const client = new Anthropic({
    baseURL: ep.baseURL,
    ...(ep.bearer ? { authToken: ep.key, apiKey: null } : { apiKey: ep.key, authToken: null }),
    ...(ep.protocol === 'openai' ? { fetch: chatFetch(ep) } : {}),
    timeout: config.apiTimeout,
    maxRetries: 0,
  });
  clients.set(ep.provider, { key, client, fetch: globalThis.fetch });
  return client;
}

// Mark the last block of the latest user message as cacheable (`mark` is the cache_control to put there; null
// leaves the messages alone). With the markers on the system prompt and the last tool this makes three of the
// four breakpoints a request may have. Endpoints that don't support prompt caching (e.g. DeepSeek, which caches
// automatically) ignore them.
function withCacheControl(messages, mark) {
  if (!mark || !messages.length) return messages;
  const out = messages.slice();
  const idx = out.length - 1;
  const last = out[idx];
  if (last.role !== 'user') return out;
  const content = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content.slice();
  if (!content.length) return out;
  const tail = content.length - 1;
  content[tail] = { ...content[tail], cache_control: mark };
  out[idx] = { ...last, content };
  return out;
}

// What an endpoint refused (a gateway that does not know cache_control, say), by endpoint and model: the
// places (system, tools, messages) it was refused on, and "ttl" when the 1-hour TTL was. Learned from its 400
// errors. Claude Code carries on without the marker instead of failing the request, and so does this: the
// marker is left off from then on, so the endpoint is not asked the same thing again.
const cacheRefused = new Map();
const cacheKey = (config, model) => `${providerOf(model) === GATEWAY_PROVIDER ? config.gatewayUrl : providerOf(model)}|${keyOf(model)}`;

const PLACES = ['system', 'tools', 'messages'];
const blocksAt = (params, place) => {
  if (place === 'system') return params.system || [];
  if (place === 'tools') return params.tools || [];
  return (params.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
};
const hasMark = (params, place) => blocksAt(params, place).some((b) => b.cache_control);

// What an endpoint has refused so far, for /status: the places (system, tools, messages) and "ttl".
export function cacheRefusals(config, model) {
  return [...(cacheRefused.get(cacheKey(config, model)) || [])];
}

// Take cache_control (or only its ttl) off a request after the endpoint refused it. Returns what was taken off
// (a set of places, or "ttl"), empty when there was nothing left to take off: then the caller must give up on
// the request. The refusal is only remembered once a request has got through without it (see streamMessage):
// an error that merely mentions cache_control must not switch caching off for good.
function refuseCache(params, message) {
  const text = String(message || '').toLowerCase();
  const taken = new Set();
  if (/\bttl\b/.test(text) && cachePlanOf(params).ttl === '1h') {
    // "a ttl='1h' cache_control block must occur before ...", "ttl: Extra inputs are not permitted": the 5-minute default
    for (const place of PLACES) for (const b of blocksAt(params, place)) if (b.cache_control?.ttl) b.cache_control = { type: 'ephemeral' };
    taken.add('ttl');
    return taken;
  }
  const marked = PLACES.filter((p) => hasMark(params, p));
  const named = marked.filter((p) => new RegExp(`\\b${p}\\b`).test(text));
  // An error that says where is believed. One that does not ("a maximum of 4 blocks ... may be provided") loses
  // one place at a time, the newest first, so that as much of the caching as possible is kept.
  const places = named.length ? named : ['messages', 'tools', 'system'].filter((p) => marked.includes(p)).slice(0, 1);
  for (const place of places) {
    for (const b of blocksAt(params, place)) delete b.cache_control;
    taken.add(place);
  }
  return taken;
}

// Output ceilings the API has told us about, by model id (learned from "max_tokens too large" errors).
const outputCaps = new Map();
// Models that refused the effort parameter (Haiku does): it is left out for them from then on.
const noEffort = new Set();
const modelIdOf = (model) => (typeof model === 'string' ? model : String(model?.id || ''));
// What is known of a model's effort: its entry in its provider's list (the gateway's, or the one /connect kept; `meta`
// when the caller has it already), with claude-pro's own table under it (DeepSeek's levels, which its list leaves out).
const modelMeta = (config, model, meta = null) => {
  const id = modelIdOf(model);
  if (!id) return null;
  if (meta) return withKnownEffort(id, meta);
  const provider = (model && typeof model === 'object' && model.provider) || (config?.model?.id === id ? config.model.provider : GATEWAY_PROVIDER);
  const listed = provider === GATEWAY_PROVIDER ? (config ? cachedGatewayModel(gatewayLogin(config.gatewayUrl), id) : null) : providerModel(provider, id);
  return withKnownEffort(id, listed);
};
export function effortSupported(model, config = null, meta = null) {
  if (noEffort.has(keyOf(model))) return false;
  return parseEffortInfo(modelMeta(config, model, meta)).supported;
}
// Models that refused thinking "disabled" (MAX_THINKING_TOKENS=0): Opus 5.5, Fable, Sonnet 5.5, and Opus 5 at a
// high effort. Their requests leave `thinking` out from then on, which is adaptive thinking.
const thinkingStaysOn = new Set();

// The effort levels Claude takes, as Claude Code's /effort offers them, and the generic fallback when an upstream
// model list gives none.
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const GENERIC_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// The effort levels this model offers: what the upstream model list advertised when present, [] when the model does
// not take effort, else Claude's levels or the generic list.
export function modelEffortLevels(model, config = null, meta = null) {
  const id = modelIdOf(model);
  const info = modelMeta(config, model, meta);
  if (!effortSupported(model, config, info)) return [];
  const remote = parseEffortInfo(info).levels;
  const route = responsesRoute(model);
  if (isAstra63(id) && route) {
    // These UI modes are not values of reasoning.effort. Opt in to the Codex variant only when listed.
    const fixed = remote.length ? remote.filter((level) => CLAUDE_EFFORTS.includes(level)) : [...CLAUDE_EFFORTS];
    if (fixed.includes('xhigh')) fixed.push('ultra');
    if (route === 'openai' || remote.includes('persistent')) fixed.push('persistent');
    return fixed;
  }
  if (remote.length) return remote.filter((v) => v !== 'persistent');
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
  if (remote) return remote;
  if (/^claude-(?:opus|haiku)-5-5(?:-|$)/i.test(id)) return 'medium';
  if (/^claude-(?:fable|mythos|opus-(?:5|4-[5-8])|sonnet-(?:5|4-6))(?:-|$)/i.test(id)) return 'high';
  return null;
}

// The level a request for this model carries when `effort` is chosen: the one the provider uses for it where its map
// is known (DeepSeek's), else the nearest one the model takes; null when the model does not support effort.
export function effortToSend(config, model, effort) {
  if (!effort) return effort;
  const info = modelMeta(config, model);
  const levels = modelEffortLevels(model, config, info);
  if (!levels.length) return null;
  const mapped = parseEffortInfo(info).map?.[effort];
  return mapped && levels.includes(mapped) ? mapped : nearestEffort(effort, levels);
}

// Pull the allowed maximum out of an error such as
//   "max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-..."
//   "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]"
export function parseMaxTokensLimit(message) {
  const text = String(message || '');
  if (!/max_tokens|output tokens/i.test(text)) return null;
  const m = /max_tokens:\s*\d+\s*>\s*(\d+)/i.exec(text)
    || /range of max_tokens is \[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(text)
    || /(?:maximum|at most|limit(?:ed)? (?:of|to)|<=|less than or equal to)[^\d]{0,40}(\d{3,7})/i.exec(text);
  const n = m ? parseInt(m[1], 10) : 0;
  return n >= 256 ? n : null;
}

// Thinking blocks made from Codex reasoning (a GPT model's turns, signed "cgw1:...") replay that reasoning on the
// Codex backend only: Anthropic refuses their signatures ("Invalid `signature` in `thinking` block"), so a
// conversation that moves from a GPT model to Claude, or to another provider, sends them without those blocks.
// The session keeps them, for a later switch back. `inTurn`: blocks were taken out of the turn in progress (the
// tool loop since the last prompt), whose assistant messages Anthropic wants to start with thinking when a thinking
// budget is set; such a turn's requests leave `thinking` out until the next prompt. That is no thinking on older
// models and adaptive thinking on those that cannot turn it off (Opus 5.5, Fable, Sonnet 5.5 refuse "disabled"),
// which takes assistant messages without thinking.
//
// The same holds between providers: a provider cannot verify another's thinking, so each thinking block keeps the
// provider it came from (`origin`, set in streamMessage; none on a block from before 2026-11-19: the gateway's), and goes
// back to that provider alone. `origin` itself is never sent.
const isCodexThinking = (b) => b?.type === 'thinking' && typeof b.signature === 'string' && b.signature.startsWith(SIGNATURE_PREFIX);
const isThinking = (b) => b?.type === 'thinking' || b?.type === 'redacted_thinking';
const isPrompt = (m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
const withoutOrigin = (b) => { const { origin, ...rest } = b; return rest; };
function withoutForeignThinking(messages, provider, toCodex, native) {
  const foreign = (b) => isThinking(b) && ((b.origin || GATEWAY_PROVIDER) !== provider || (!toCodex && isCodexThinking(b)));
  const prompt = messages.findLastIndex(isPrompt);
  let inTurn = false;
  const out = messages.flatMap((m, i) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return [m];
    // Replay envelopes are local metadata, never fields in a Messages or Chat Completions request.
    if (m.responses && !native) m = { role: m.role, content: m.content };
    if (!m.content.some((b) => foreign(b) || (b && 'origin' in b))) return [m];
    if (i > prompt && m.content.some(foreign)) inTurn = true;
    const content = m.content.filter((b) => !foreign(b)).map(withoutOrigin);
    return content.length || m.responses ? [{ ...m, content }] : [];
  });
  return { messages: out, inTurn };
}

export function outputLimit(config, model, native = !!responsesRoute(model)) {
  const wanted = native && responsesRoute(model) === 'openai' && isAstra63(model.id) && !config.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS
    ? 128_000 : config.maxOutputTokens;
  return Math.min(wanted, model.maxOutput || Infinity, outputCaps.get(keyOf(model)) || Infinity);
}

// `cacheBucket` says which prompt cache TTL applies: "main" for the conversation itself (the default), "other"
// for sub-agents, compaction and side queries (see Config.cacheTtl). `cacheMessages: false` leaves the messages
// unmarked: for a request whose messages are never sent twice, writing them to the cache only costs more.
export function buildParams(config, { model, system, messages, tools, maxTokens, effort, cacheBucket = 'main', cacheMessages = true }, native = false) {
  // (a provider model's own limit, from models.dev, when it is lower than the default)
  const wanted = maxTokens || outputLimit(config, model, native);
  const refused = cacheRefused.get(cacheKey(config, model));
  const caching = !config.promptCachingDisabled();
  const ttl = refused?.has('ttl') ? '5m' : config.cacheTtl(cacheBucket);
  const mark = (place) => (caching && !refused?.has(place) ? { ...cacheControl(ttl) } : null);
  const systemMark = mark('system');
  // GPT models are handled by the gateway's Codex backend.
  const provider = providerOf(model);
  const toCodex = provider === GATEWAY_PROVIDER && /^gpt-/i.test(model.id);
  let turnLostThinking = false;
  ({ messages, inTurn: turnLostThinking } = withoutForeignThinking(messages, provider, toCodex, native));
  // (no half of an emoji, which the API's JSON parser refuses for the whole request: see utils/text.js)
  messages = wellFormed(messages);
  system = wellFormed(system);
  tools = wellFormed(tools);
  const params = {
    model: model.id,
    max_tokens: outputCaps.has(keyOf(model)) ? Math.min(wanted, outputCaps.get(keyOf(model))) : wanted,
    // An empty system prompt (an empty profile chosen with /prompts) is left out: Anthropic refuses an empty text
    // block ("cache_control cannot be set for empty text blocks"), and DeepSeek and the others take none as well.
    ...(typeof system === 'string' && system.trim() ? { system: [{ type: 'text', text: system, ...(systemMark ? { cache_control: systemMark } : {}) }] } : {}),
    messages: withCacheControl(messages, cacheMessages ? mark('messages') : null),
    stream: true,
  };
  if (tools?.length) {
    const toolMark = mark('tools');
    params.tools = tools.map((t, i) => (i === tools.length - 1 && toolMark ? { ...t, cache_control: toolMark } : t));
  }
  // A GPT model with no effort set gets its default from the gateway's model metadata.
  const selected = (effort === undefined ? config.effort : effort) || (toCodex ? defaultEffort(model, config) : null);
  const eff = effortToSend(config, model, selected);
  if (selected === 'persistent' && (!native || eff !== 'persistent')) throw new APIError('Persistent reasoning requires a supported OpenAI Responses model. Select a fixed /effort for this route.', { status: 400, retryable: false });
  if (eff && effortSupported(model, config)) params.output_config = { effort: eff === 'ultra' && isAstra63(model.id) && responsesRoute(model) ? 'xhigh' : eff };
  const budget = config.thinkingBudget;
  if (budget === 0 && !thinkingStaysOn.has(model.id)) params.thinking = { type: 'disabled' };
  else if (budget > 0) params.thinking = { type: 'enabled', budget_tokens: Math.min(budget, params.max_tokens - 1) };
  if (turnLostThinking) delete params.thinking;
  return params;
}

export class APIError extends Error {
  constructor(message, { status, retryable, promptTooLong, promptTokens = 0, promptLimit = 0, retryAfterMs = null, rateLimit = null, overloaded = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.promptTooLong = promptTooLong;
    // Anthropic says how long it was and what fits ("prompt is too long: 1003873 tokens > 1000000 maximum"); 0: not said
    this.promptTokens = promptTokens;
    this.promptLimit = promptLimit;
    this.overloaded = overloaded; // 529 / overloaded_error: waited out with its own backoff (see planRetry)
    this.retryAfterMs = retryAfterMs; // what the server's Retry-After header asked for
    this.rateLimit = rateLimit; // what the rate limit headers say (see ratelimit.js)
  }
}

function describeError(err, config, ep = null) {
  if (err?.name === 'AbortError' || (Anthropic && err instanceof Anthropic.APIUserAbortError)) return err;
  const status = err?.status;
  let msg = err?.error?.error?.message || err?.error?.message || err?.message || String(err);
  const promptTooLong = /prompt is too long|context length|maximum context|too many tokens|context_length_exceeded|exceeds the context window/i.test(msg);
  if (err instanceof APIError) return err;
  const gateway = !ep || ep.provider === GATEWAY_PROVIDER;
  if (status === 401) msg = gateway ? `The gateway refused the key (401). Run /connect 7bit.fun to enter another. ${msg}` : `${ep.name} refused the key (401). Run /connect ${ep.provider} to enter it again. ${msg}`;
  if (status === 402 && gateway) msg = `The gateway account's balance is too low for this request. Top up at ${config.gatewayUrl}/user (/cost shows the balance). ${msg}`;
  // A prompt over the window fails the same way every time, so it is not retried: the agent compacts at once. Through
  // the gateway a GPT overflow comes in the stream, without a 4xx: "Your input exceeds the context window of this
  // model. ... (context_length_exceeded)", and was sent 6 more times, with the waits in between, before compacting.
  const retryable = !promptTooLong && (!status || status === 408 || status === 409 || status === 429 || status >= 500);
  const header = typeof err?.headers?.get === 'function' ? err.headers.get('retry-after') : err?.headers?.['retry-after'];
  const overloaded = status === 529 || (err?.error?.error?.type || err?.error?.type) === 'overloaded_error';
  const sizes = promptTooLong ? /(\d+) tokens > (\d+) maximum/.exec(msg) : null;
  return new APIError(msg, { status, retryable, promptTooLong, promptTokens: Number(sizes?.[1]) || 0, promptLimit: Number(sizes?.[2]) || 0, retryAfterMs: parseRetryAfter(header), rateLimit: parseRateLimit(err?.headers, timing.now()), overloaded });
}

// Our own aborts are named AbortError and the SDK's is an APIUserAbortError. The message test only
// accepts the bare "aborted" wording: a server error that merely mentions "aborted" is not the user.
export function isAbort(err) {
  return err?.name === 'AbortError' || (Anthropic !== null && err instanceof Anthropic.APIUserAbortError) || /^(?:request was )?aborted\.?$/i.test(err?.message || '');
}

// USD for a request at the list prices (see pricing.js), by the model that answered, else the one asked for;
// null when neither has a price. A cost goes to config.onCost.
function charge(config, requested, served, usage, model = null) {
  // A provider's model at the price models.dev gives it; the gateway's (and a Claude model anywhere) at pricing.js's.
  // The gateway's own models at the price its model list gives them (what it charges), once that list has come.
  const listed = providerOf(model) === GATEWAY_PROVIDER ? listedPrice((cachedGatewayModel(gatewayLogin(config.gatewayUrl), served) || cachedGatewayModel(gatewayLogin(config.gatewayUrl), requested))?.pricing) : null;
  const cost = (model?.price ? priceCost(model.price, usage) : null) ?? costAt(listed, usage) ?? costOf(served, usage) ?? costOf(requested, usage);
  if (cost > 0) {
    config.meteredUsd = (config.meteredUsd || 0) + cost;
    config.onCost?.(cost);
  }
  return cost;
}

// Stream a message. `onEvent` receives:
//   {type:'block_start', index, block}
//   {type:'text', index, text}          text delta
//   {type:'thinking', index, text}      thinking delta
//   {type:'tool_input', index, partial} partial JSON of a tool call
//   {type:'block_stop', index, block}   finished block (tool_use input parsed)
//   {type:'retry', attempt, error, delayMs, maxRetries}   a quick retry is about to wait delayMs
//   {type:'rate_limit_wait', error, delayMs, resumeAt, resetAt, label, polling, waitedMs, maxWaitMs}
//                                       a rate limit was hit: paused until resumeAt, then the request is repeated
//   {type:'rate_limit_resume', waitedMs}   the repeated request was accepted: the pause is over
//   {type:'reset'}                      partial output from a failed attempt must be discarded
// `waitForRateLimit: false` reports a rate limit as an error instead of waiting for it (side queries
// where nobody wants to sit through a pause). `afterPause({woken})` is called when a pause for a rate limit (or an
// overloaded API) is over, before the request is repeated: it may return the request to go on with instead (the
// conversation made smaller once its prompt cache has run out, or another model), or null for the same one.
// `pauseControl`: an object that gets a wake() function while such a pause lasts; calling it ends the pause at
// once (the user chose another model to go on with), and afterPause is told so.
// Returns {message, usage, stopReason, model, cost, cache}.
// What each request costs (an interrupted one too) goes to config.onCost, the conversation's running total.
const legacyOnly = new Set();
const functionPatchOnly = new Set();
export async function streamMessage(config, request, { signal, onEvent = () => {}, waitForRateLimit = true, afterPause = null, pauseControl = null } = {}) {
  if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', partial: [] });
  // Load gateway model metadata before the synchronous parameter builder; the cache is keyed by gateway and key,
  // so changing accounts or gateway URLs cannot leak a model's effort levels into another context. A gateway that
  // does not answer costs at most a few seconds once (see fetchGatewayModels), not the request.
  if (providerOf(request.model) === GATEWAY_PROVIDER) await loadGatewayModels(config, signal);
  if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', partial: [] });
  // A resume after a long pause may change the model, provider and protocol.
  let ep = endpointFor(config, request.model);
  const routeKey = () => `${ep.baseURL}|${keyOf(request.model)}`;
  const nativeRoute = () => !legacyOnly.has(routeKey()) && responsesRoute(request.model);
  let native = nativeRoute();
  let omitReasoning = false;
  let fallbackReason = !native && responsesRoute(request.model) ? 'responses_unavailable' : null;
  let params = buildParams(config, request, !!native);
  // The gateway keeps a conversation on the upstream account that served it, where its prompt cache is; the
  // session id names the conversation, in the header Claude Code sends it in. (The gateway's business alone.)
  const optionsFor = (e) => ({ signal, ...(config.sessionId && e.provider === GATEWAY_PROVIDER ? { headers: { 'X-Claude-Code-Session-Id': config.sessionId } } : {}) });
  let options = optionsFor(ep);
  let imagesFitted = false;
  const refused = new Set(); // what the endpoint refused for this request: remembered once a request got through
  const retryState = { attempt: 0, rateLimitHits: 0, waitedMs: 0, overloaded: 0, overloadedWaitMs: 0 };
  let paused = null; // the plan of the pause in progress (see planRetry)
  let woken = false; // the pause was ended by pauseControl.wake()
  for (;;) {
    let emitted = false;
    const startedAt = Date.now(); // the cache TTL counts from the start of the request, not from the end of the reply
    const blocks = [];
    const jsonBufs = [];
    let usage = {};
    let model = params.model;
    try {
      // A previous turn may have explicitly read an original-resolution image. A provider switch or
      // legacy fallback must neither forward that local marker nor exceed the other protocol's limits.
      if (!native || !isAstra63(params.model)) await fitImagesIn(params.messages, { onlyOriginal: true });
      const stream = native ? await openResponses(ep, params, {
        signal, timeout: params.output_config?.effort === 'persistent' && !config.env?.API_TIMEOUT_MS ? 86_400_000 : config.apiTimeout,
        sessionId: config.sessionId, omitReasoning, gateway: native === GATEWAY_PROVIDER, functionPatch: functionPatchOnly.has(routeKey()),
        onEvent: (ev) => { emitted = true; onEvent(ev); },
      }) : await (await getClient(config, request.model)).messages.create(params, options);
      if (paused) {
        const overloaded = paused.overloaded;
        paused = null;
        onEvent({ type: 'rate_limit_resume', waitedMs: overloaded ? retryState.overloadedWaitMs : retryState.waitedMs, ...(overloaded ? { overloaded } : {}), ...(woken ? { woken } : {}) });
      }
      if (native) {
        const result = await stream();
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        model = result.model || model;
        const cost = charge(config, params.model, model, result.usage, request.model);
        const selected = params.output_config?.effort;
        const sentEffort = selected === 'persistent' ? (native === GATEWAY_PROVIDER ? 'disabled' : null) : selected || null;
        if (sentEffort && result.effectiveEffort && sentEffort !== result.effectiveEffort) fallbackReason = 'upstream_effort';
        return { ...result, model, cost, sentEffort, protocol: 'responses', fallbackReason,
          cache: { ...cachePlanOf(params), fingerprint: fingerprint(params), at: startedAt } };
      }
      let stopReason = null;
      let stopped = false;
      for await (const ev of stream) {
        switch (ev.type) {
          case 'message_stop':
            stopped = true;
            break;
          case 'message_start':
            usage = { ...ev.message.usage };
            model = ev.message.model || model;
            break;
          case 'content_block_start': {
            const b = { ...ev.content_block };
            // (server_tool_use: a search the model ran on the server, in WebSearch's request; its input is the query)
            if (b.type === 'tool_use' || b.type === 'server_tool_use') { b.input = {}; jsonBufs[ev.index] = ''; }
            if (b.type === 'text') b.text = b.text || '';
            if (b.type === 'thinking') { b.thinking = b.thinking || ''; b.signature = b.signature || ''; }
            if (isThinking(b)) b.origin = ep.provider; // it goes back to this provider alone (see withoutForeignThinking)
            blocks[ev.index] = b;
            emitted = true;
            onEvent({ type: 'block_start', index: ev.index, block: b });
            break;
          }
          case 'content_block_delta': {
            const b = blocks[ev.index];
            const d = ev.delta;
            if (!b) break;
            if (d.type === 'text_delta') { b.text += d.text; onEvent({ type: 'text', index: ev.index, text: d.text }); }
            else if (d.type === 'thinking_delta') { b.thinking += d.thinking; onEvent({ type: 'thinking', index: ev.index, text: d.thinking }); }
            else if (d.type === 'signature_delta') b.signature = (b.signature || '') + d.signature;
            // where a text block's statement comes from, in a web search answer: kept (see WebSearch)
            else if (d.type === 'citations_delta') (b.citations ||= []).push(d.citation);
            else if (d.type === 'input_json_delta') {
              jsonBufs[ev.index] += d.partial_json;
              onEvent({ type: 'tool_input', index: ev.index, partial: jsonBufs[ev.index], block: b });
            }
            break;
          }
          case 'content_block_stop': {
            const b = blocks[ev.index];
            if (b?.type === 'tool_use' || b?.type === 'server_tool_use') {
              const raw = jsonBufs[ev.index];
              try { b.input = raw ? JSON.parse(raw) : {}; } catch { b.input = { __invalid_json: raw }; }
            }
            if (b) onEvent({ type: 'block_stop', index: ev.index, block: b });
            break;
          }
          case 'message_delta':
            if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
            if (ev.usage) usage = { ...usage, ...Object.fromEntries(Object.entries(ev.usage).filter(([, v]) => v != null)) };
            break;
          case 'error':
            throw Object.assign(new Error(ev.error?.message || 'stream error'), { status: { rate_limit_error: 429, overloaded_error: 529 }[ev.error?.type] || 500 });
          default:
            break;
        }
      }
      // The SDK ends the iterator quietly when aborted; a stream without message_stop was cut off.
      if (signal?.aborted) {
        const partial = blocks.filter((b) => b?.type === 'text' && b.text.trim()).map((b) => ({ type: 'text', text: b.text }));
        throw Object.assign(new Error('aborted'), { name: 'AbortError', partial });
      }
      if (!stopped && !stopReason) throw Object.assign(new Error('The response stream ended unexpectedly'), { status: 503 });
      const content = blocks.filter(Boolean).filter((b) => !(b.type === 'text' && !b.text));
      if (refused.size) { // it got through without what the endpoint refused: leave that off from now on
        const key = cacheKey(config, request.model);
        cacheRefused.set(key, new Set([...(cacheRefused.get(key) || []), ...refused]));
      }
      const cost = charge(config, params.model, model, usage, request.model);
      return { message: { role: 'assistant', content }, usage, stopReason, model, cost, protocol: ep.protocol, fallbackReason, sentEffort: ep.protocol === 'anthropic' ? params.output_config?.effort || null : null, cache: { ...cachePlanOf(params), fingerprint: fingerprint(params), at: startedAt } };
    } catch (raw) {
      // A reply cut off (interrupted, or failed on the way: a stream error, a stream that ended early) is billed for
      // what it had read and written once it started: the output so far is estimated. A failure before it started
      // (an error status) costs nothing.
      const chargeCut = () => {
        if (usage.input_tokens == null) return;
        const written = blocks.reduce((n, b) => n + (b?.text?.length || 0) + (b?.thinking?.length || 0), 0) + jsonBufs.join('').length;
        charge(config, params.model, model, { ...usage, output_tokens: Math.max(usage.output_tokens || 0, Math.ceil(written / 4)) }, request.model);
      };
      if (signal?.aborted || isAbort(raw)) {
        chargeCut();
        throw Object.assign(new Error('aborted'), { name: 'AbortError', partial: raw?.partial || [] });
      }
      chargeCut();
      const err = describeError(raw, config, ep);
      // Only an explicit missing endpoint, before any output, permits a protocol fallback. Never
      // downgrade on a refusal, timeout, unsupported effort, or after tools may have been generated.
      if (native && !emitted && [404, 405, 501].includes(err.status) && !/model.*(?:not found|does not exist)/i.test(err.message) && params.output_config?.effort !== 'persistent') {
        legacyOnly.add(routeKey());
        native = null;
        fallbackReason = 'responses_unavailable';
        params = buildParams(config, request);
        continue;
      }
      if (native && !emitted && err.status === 400 && !functionPatchOnly.has(routeKey()) && isAstra63(params.model) && params.tools?.some((t) => t.name === 'ApplyPatch') && /custom tool|['"]custom['"]|tools\[\d+\]\.format/i.test(err.message)) {
        functionPatchOnly.add(routeKey());
        fallbackReason = 'patch_as_function';
        continue;
      }
      if (native && !emitted && !omitReasoning && err.status === 400 && /invalid_encrypted_content|encrypted.*(?:verified|invalid|decrypt)|reasoning item.*invalid/i.test(err.message) && params.output_config?.effort !== 'persistent') {
        omitReasoning = true;
        fallbackReason = 'replay_rejected';
        continue;
      }
      // Not every model takes an effort level. Leave it out for this one, and for the rest of the session.
      if (!native && err.status === 400 && params.output_config && /does not support the effort parameter/i.test(err.message)) {
        noEffort.add(keyOf(request.model));
        fallbackReason = 'unsupported_effort';
        delete params.output_config;
        continue;
      }
      // A model whose thinking cannot be turned off: carry on with its adaptive thinking.
      if (!native && err.status === 400 && params.thinking?.type === 'disabled' && /thinking\.type\.disabled|"disabled"/i.test(err.message) && /not supported/i.test(err.message)) {
        thinkingStaysOn.add(params.model);
        delete params.thinking;
        continue;
      }
      // The endpoint does not take cache_control (or the 1-hour ttl) where it was sent: carry on without it
      // instead of failing the request, and do not send it there again (see refuseCache).
      if (!native && err.status === 400 && /cache_control|\bttl\b/i.test(err.message)) {
        const taken = refuseCache(params, err.message);
        if (taken.size) {
          for (const item of taken) refused.add(item);
          continue;
        }
      }
      // An image in the conversation is larger than the API takes (a screenshot read before images were scaled,
      // or a session that only now has enough images for the stricter limit): scale the images in place, which
      // fixes the conversation itself, and try again. Without this every later request of the session fails.
      if (err.status === 400 && !imagesFitted && /image|original/i.test(err.message) && /dimension|pixels|exceed|too large|too big|original/i.test(err.message)) {
        imagesFitted = true;
        if (await fitImagesIn(params.messages)) {
          if (emitted) onEvent({ type: 'reset' });
          continue;
        }
      }
      // The default max_tokens is generous: if this API allows less, learn its limit and retry at once.
      const limit = err.status === 400 ? parseMaxTokensLimit(err.message) : null;
      if (limit && limit < params.max_tokens) {
        outputCaps.set(keyOf(request.model), limit);
        params.max_tokens = limit;
        if (params.thinking?.budget_tokens) params.thinking.budget_tokens = Math.min(params.thinking.budget_tokens, limit - 1);
        continue;
      }
      const plan = planRetry(err, retryState, config, { now: timing.now(), allowWait: waitForRateLimit });
      if (plan.action === 'throw') {
        if (plan.message) err.message = plan.message;
        throw err;
      }
      if (emitted) onEvent({ type: 'reset' });
      if (plan.kind === 'rate_limit') {
        paused = plan;
        onEvent({
          type: 'rate_limit_wait', error: err, delayMs: plan.delayMs, resumeAt: plan.resumeAt, resetAt: plan.resetAt,
          label: plan.label, polling: plan.polling,
          ...(plan.overloaded
            ? { overloaded: true, waitedMs: retryState.overloadedWaitMs, maxWaitMs: config.overloadedMaxWait }
            : { waitedMs: retryState.waitedMs, maxWaitMs: config.rateLimitMaxWait }),
        });
        woken = await sleepThroughPause(plan.resumeAt, signal, pauseControl);
        if (woken) { // what was not waited does not count against the time the session may wait
          const left = Math.max(0, plan.resumeAt - timing.now());
          if (plan.overloaded) retryState.overloadedWaitMs = Math.max(0, retryState.overloadedWaitMs - left);
          else retryState.waitedMs = Math.max(0, retryState.waitedMs - left);
        }
        retryState.attempt = 0; // the pause is a fresh start: quick retries made before it do not count after it
        const next = afterPause?.({ woken });
        if (next) {
          request = next;
          ep = endpointFor(config, request.model);
          native = nativeRoute();
          omitReasoning = false;
          fallbackReason = null;
          options = optionsFor(ep);
          params = buildParams(config, next, !!native);
        }
      } else {
        onEvent({ type: 'retry', attempt: plan.attempt, error: err, delayMs: plan.delayMs, maxRetries: plan.maxRetries });
        await sleepUntil(plan.resumeAt, signal);
      }
    }
  }
}

// Sleep until `deadline`, or until control.wake() is called (true then). The user's interrupt still throws.
async function sleepThroughPause(deadline, signal, control) {
  if (!control) { await sleepUntil(deadline, signal); return false; }
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let woken = false;
  control.wake = () => { woken = true; ac.abort(); };
  try {
    await sleepUntil(deadline, ac.signal);
  } catch (err) {
    if (!woken || signal?.aborted) throw err;
  } finally {
    control.wake = null;
    signal?.removeEventListener('abort', onAbort);
  }
  return woken;
}

// One-shot, non-streaming helper for small side queries (summaries, titles, web page extraction).
// Nothing here can tell the user that it is paused, so a rate limit is reported as an error by default
// instead of being waited for out of sight; waitForRateLimit: true is for a caller that accepts that.
export async function quickQuery(config, { model, system, prompt, maxTokens = 4096, signal, waitForRateLimit = false }) {
  const res = await streamMessage(config, {
    model,
    system,
    messages: [{ role: 'user', content: prompt }],
    maxTokens,
    effort: null,
    cacheBucket: 'other',
    cacheMessages: false, // one-off content (a whole web page, say): caching it would only cost the write premium
  }, { signal, waitForRateLimit });
  return res.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

export function contextTokens(usage) {
  if (!usage) return 0;
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0);
}

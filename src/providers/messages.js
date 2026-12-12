// Messages and the Chat Completions compatibility adapter share the SDK's streaming events.
import { cacheControl, cachePlanOf, fingerprint } from '../core/cache.js';
import { GATEWAY_PROVIDER, providerInfo } from './providers.js';
import { chatFetch, CHAT_SIGNATURE_PREFIX } from './openai-chat.js';
import { endpointFor, providerOf, modelKey, requestSettings, refuseEffort } from './model-routing.js';
import { wellFormed } from '../utils/text.js';

// The SDK is loaded with the first request: importing it took about 70 ms of every start, restarts included.
let Anthropic = null;
const SIGNATURE_PREFIX = 'cgw1:';

// One client per endpoint and key, kept while they stay the same. A Chat Completions provider gets a fetch that
// translates (see openai-chat.js); the SDK above it does not know.
const clients = new Map();
export async function getClient(config, model = config.model) {
  return clientFor(config, endpointFor(config, model));
}

async function clientFor(config, ep) {
  Anthropic ??= (await import('@anthropic-ai/sdk')).default;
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

const PLACES = ['system', 'tools', 'messages'];
const blocksAt = (params, place) => {
  if (place === 'system') return params.system || [];
  if (place === 'tools') return params.tools || [];
  return (params.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
};
const hasMark = (params, place) => blocksAt(params, place).some((b) => b.cache_control);

// What an endpoint has refused so far, for /status: the places (system, tools, messages) and "ttl".
export function cacheRefusals(config, model) {
  return [...(cacheRefused.get(modelKey(config, model)) || [])];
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

// Models that refused thinking "disabled" (MAX_THINKING_TOKENS=0): Opus 5.5, Fable, Sonnet 5.5, and Opus 5 at a
// high effort. Their requests leave `thinking` out from then on, which is adaptive thinking.
const thinkingStaysOn = new Set();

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
// provider it came from (`origin`, set in consume; none on a block from before 2026-11-19: the gateway's), and goes
// back to that provider alone. `origin` itself is never sent.
const isCodexThinking = (b) => b?.type === 'thinking' && typeof b.signature === 'string' && b.signature.startsWith(SIGNATURE_PREFIX);
const isThinking = (b) => b?.type === 'thinking' || b?.type === 'redacted_thinking';
const isPrompt = (m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
const withoutOrigin = (b) => { const { origin, ...rest } = b; return rest; };
function withoutForeignThinking(messages, provider, toCodex, native) {
  const chat = provider !== GATEWAY_PROVIDER && providerInfo(provider)?.protocol === 'openai';
  const foreign = (b) => isThinking(b) && ((b.origin || GATEWAY_PROVIDER) !== provider ||
    (!toCodex && isCodexThinking(b)) || (!chat && b.signature?.startsWith(CHAT_SIGNATURE_PREFIX)));
  const prompt = messages.findLastIndex(isPrompt);
  let inTurn = false;
  const out = messages.flatMap((m, i) => {
    // Replay envelopes are local metadata, never fields in a Messages or Chat Completions request.
    if (m.responses && !native) {
      if (m.role === 'assistant' && !m.content?.length) return [];
      m = { role: m.role, content: m.content };
    }
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return [m];
    if (!m.content.some((b) => foreign(b) || (b && 'origin' in b))) return [m];
    if (i > prompt && m.content.some(foreign)) inTurn = true;
    const content = m.content.filter((b) => !foreign(b)).map(withoutOrigin);
    return content.length || m.responses ? [{ ...m, content }] : [];
  });
  return { messages: out, inTurn };
}

// `cacheBucket` says which prompt cache TTL applies: "main" for the conversation itself (the default), "other"
// for sub-agents, compaction and side queries (see Config.cacheTtl). `cacheMessages: false` leaves the messages
// unmarked: for a request whose messages are never sent twice, writing them to the cache only costs more.
export function buildParams(config, request, native = false) {
  let { model, system, messages, tools, cacheBucket = 'main', cacheMessages = true } = request;
  const { maxTokens, effort, toCodex } = requestSettings(config, request, native);
  const key = modelKey(config, model);
  const refused = cacheRefused.get(key);
  const caching = !config.promptCachingDisabled();
  const ttl = refused?.has('ttl') ? '5m' : config.cacheTtl(cacheBucket);
  const mark = (place) => (caching && !refused?.has(place) ? { ...cacheControl(ttl) } : null);
  const systemMark = mark('system');
  // GPT models are handled by the gateway's Codex backend.
  const provider = providerOf(model);
  let turnLostThinking = false;
  ({ messages, inTurn: turnLostThinking } = withoutForeignThinking(messages, provider, toCodex, native));
  // (no half of an emoji, which the API's JSON parser refuses for the whole request: see utils/text.js)
  messages = wellFormed(messages);
  system = wellFormed(system);
  tools = wellFormed(tools);
  const params = {
    model: model.id,
    max_tokens: maxTokens,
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
  if (effort) params.output_config = { effort };
  const budget = config.thinkingBudget;
  if (budget === 0 && !thinkingStaysOn.has(key)) params.thinking = { type: 'disabled' };
  else if (budget > 0) params.thinking = { type: 'enabled', budget_tokens: Math.min(budget, params.max_tokens - 1) };
  if (turnLostThinking) delete params.thinking;
  return params;
}

// Our own aborts are named AbortError and the SDK's is an APIUserAbortError. The message test only
// accepts the bare "aborted" wording: a server error that merely mentions "aborted" is not the user.
export function isAbort(err) {
  return err?.name === 'AbortError' || (Anthropic !== null && err instanceof Anthropic.APIUserAbortError) || /^(?:request was )?aborted\.?$/i.test(err?.message || '');
}

async function consume(stream, { ep, signal, onEvent, onCut }) {
  const blocks = [];
  const jsonBufs = [];
  let usage = {}, model;
  try {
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
    return { message: { role: 'assistant', content }, usage, stopReason, model };
  } catch (err) {
    if (usage.input_tokens != null) {
      const written = blocks.reduce((n, b) => n + (b?.text?.length || 0) + (b?.thinking?.length || 0), 0) + jsonBufs.join('').length;
      onCut(model, { ...usage, output_tokens: Math.max(usage.output_tokens || 0, Math.ceil(written / 4)) });
    }
    throw err;
  }
}

export function messagesTransport(config, request, { ep, key, fallbackReason }) {
  const params = buildParams(config, request);
  const refused = new Set();
  return {
    messages: params.messages,
    get maxTokens() { return params.max_tokens; },
    limit(n) {
      params.max_tokens = n;
      if (params.thinking?.budget_tokens) params.thinking.budget_tokens = Math.min(params.thinking.budget_tokens, n - 1);
    },
    async open({ signal, onEvent, onCut }) {
      const client = await clientFor(config, ep);
      const headers = config.sessionId && ep.provider === GATEWAY_PROVIDER ? { 'X-Claude-Code-Session-Id': config.sessionId } : undefined;
      const stream = await client.messages.create(params, { signal, headers });
      return async () => {
        const result = await consume(stream, { ep, signal, onEvent, onCut });
        // Only a successful request confirms that the removed cache markers were the problem.
        if (refused.size) cacheRefused.set(key, new Set([...(cacheRefused.get(key) || []), ...refused]));
        return { ...result, protocol: ep.protocol, fallbackReason,
          sentEffort: ep.protocol === 'anthropic' ? params.output_config?.effort || null : null,
          cache: { ...cachePlanOf(params), fingerprint: fingerprint(params) } };
      };
    },
    recover({ status, message }) {
      if (status !== 400) return false;
      if (params.output_config && /does not support the effort parameter/i.test(message)) {
        refuseEffort(key);
        fallbackReason = 'unsupported_effort';
        delete params.output_config;
        return true;
      }
      if (params.thinking?.type === 'disabled' && /thinking\.type\.disabled|"disabled"/i.test(message) && /not supported/i.test(message)) {
        thinkingStaysOn.add(key);
        delete params.thinking;
        return true;
      }
      if (/cache_control|\bttl\b/i.test(message)) {
        const taken = refuseCache(params, message);
        for (const item of taken) refused.add(item);
        return taken.size > 0;
      }
      return false;
    },
  };
}

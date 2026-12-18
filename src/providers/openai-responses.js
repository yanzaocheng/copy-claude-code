// Native, stateless Responses transport. The transcript still has ordinary blocks for tools, the UI,
// /rewind and other providers. Only a matching route gets the ordered provider items on the next request.
import { createHash } from 'node:crypto';
import { upstreamToolName } from './openai-chat.js';
import { GATEWAY_PROVIDER } from './providers.js';
import { isAstra63, refuseFreeform, requestSettings } from './model-routing.js';
import { knownEffort, sentLevel } from './effort-report.js';
import { wellFormed } from '../utils/text.js';
import { fingerprint } from '../core/cache.js';
import { deferredNames } from '../core/tool-search.js';
import { applyResponseMedia } from './media.js';
export { isAstra63, responsesRoute } from './model-routing.js';

const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 32);
const blocks = (v) => typeof v === 'string' ? [{ type: 'text', text: v }] : v || [];

function inputPart(b) {
  const s = b.source;
  if (b.type === 'text') return { type: 'input_text', text: b.text };
  if (b.type === 'image' && s) {
    const url = s.type === 'base64' ? `data:${s.media_type};base64,${s.data}` : s.url;
    if (url) return { type: 'input_image', image_url: url, ...(b.original ? { detail: 'original' } : {}) };
  }
  if (b.type === 'document' && s?.type === 'base64') {
    return { type: 'input_file', filename: b.title || 'document.pdf', file_data: `data:${s.media_type};base64,${s.data}` };
  }
  if (b.type === 'document') return { type: 'input_text', text: s?.data || blocks(s?.content).map((p) => p.text).join('\n') };
  return { type: 'input_text', text: `[${b.type} unavailable]` };
}

const isPatch = (item) => item.type === 'custom_tool_call' && item.name === 'apply_patch';
const isCall = (item) => item.type === 'function_call' || isPatch(item);

// Normalized messages keep the same result blocks. Cache only immutable string payloads,
// never image arrays, edited results or provider-specific reasoning items.
const textResults = new WeakMap();
function toolResult(b, custom) {
  if (typeof b.content === 'string') {
    const prior = textResults.get(b);
    if (prior && prior.content === b.content && prior.error === !!b.is_error && prior.id === b.tool_use_id && prior.custom === custom) return prior.item;
    const output = b.is_error ? `ERROR:\n${b.content}` : b.content;
    const item = Object.freeze({ type: custom ? 'custom_tool_call_output' : 'function_call_output', call_id: b.tool_use_id, output });
    textResults.set(b, { content: b.content, error: !!b.is_error, id: b.tool_use_id, custom, item });
    return item;
  }
  const parts = blocks(b.content).map(inputPart);
  if (b.is_error) parts.unshift({ type: 'input_text', text: 'ERROR:' });
  const output = parts.every((p) => p.type === 'input_text') ? parts.map((p) => p.text).join('\n') : parts;
  return { type: custom ? 'custom_tool_call_output' : 'function_call_output', call_id: b.tool_use_id, output };
}

function inputItems(messages, scope, persistent, omitReasoning, provider, hostedSearch) {
  const input = [];
  const customIds = new Set();
  for (const m of messages) {
    const content = blocks(m.content);
    if (m.role === 'user') {
      const parts = [];
      for (const b of content) {
        if (b.type === 'tool_result') input.push(toolResult(b, customIds.has(b.tool_use_id)));
        else parts.push(inputPart(b));
      }
      if (parts.length) input.push({ type: 'message', role: 'user', content: parts });
      continue;
    }
    const saved = m.responses;
    if (saved && saved.scope === scope && Array.isArray(saved.output) && !!saved.persistent === persistent) {
      // A repaired duplicate call ID (or an edited transcript) must take precedence over stale wire data.
      const ids = content.filter((b) => b.type === 'tool_use').map((b) => b.id);
      const calls = saved.output.filter(isCall);
      if (calls.length === ids.length && calls.every((it, i) => it.call_id === ids[i])) {
        for (const it of saved.output) {
          if (omitReasoning && it.type === 'reasoning') continue;
          if (!hostedSearch && (it.type === 'tool_search_call' || it.type === 'tool_search_output')) continue;
          if (isPatch(it)) customIds.add(it.call_id);
          input.push(it);
        }
        continue;
      }
    }
    for (const b of content) {
      if (b.type === 'text' && b.text) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: b.text }] });
      else if (b.type === 'tool_use') input.push({ type: 'function_call', call_id: b.id, name: upstreamToolName(b.name), arguments: JSON.stringify(b.input ?? {}) });
      else if (!omitReasoning && !saved && provider === GATEWAY_PROVIDER && (b.origin || GATEWAY_PROVIDER) === provider &&
        b.type === 'thinking' && b.signature?.startsWith('cgw1:')) {
        // Only the original gateway can read legacy Codex signatures (before scoped replay envelopes).
        input.push({ type: 'reasoning', summary: [], encrypted_content: b.signature.slice(5) });
      }
    }
  }
  return input;
}

// Compatibility for callers of the original exported helpers. The runner never constructs SDK params.
function fromParams(params) {
  return { model: params.model, messages: params.messages, tools: params.tools, maxTokens: params.max_tokens,
    instructions: (params.system || []).map((b) => b.text).join('\n\n'), effort: params.output_config?.effort };
}

export function buildResponsesRequest(params, options) {
  return payloadFor(fromParams(params), options);
}

function payloadFor(request, { scope, gateway, sessionId, omitReasoning = false, functionPatch = false, provider = gateway ? GATEWAY_PROVIDER : 'openai' }) {
  const { model, instructions, effort, maxTokens, messages } = request;
  const persistent = effort === 'persistent';
  const deferred = request.deferred || new Set();
  const tools = (request.tools || []).map((t) => {
    if (t.type?.startsWith('web_search')) return { type: 'web_search' };
    if (!functionPatch && t.name === 'ApplyPatch' && isAstra63(model)) {
      return { type: 'custom', name: 'apply_patch', description: t.description, format: { type: 'text' } };
    }
    const { $schema, ...schema } = t.input_schema || {};
    return { type: 'function', name: upstreamToolName(t.name), description: t.description || '', parameters: { type: 'object', properties: {}, ...schema }, strict: false,
      ...(deferred.has(t.name) ? { defer_loading: true } : {}) };
  });
  if (deferred.size) tools.push({ type: 'tool_search' });
  if (persistent && !gateway) tools.push({ type: 'clock' });
  const payload = {
    model, stream: true, store: false, include: ['reasoning.encrypted_content'],
    ...(instructions ? { instructions } : {}),
    input: inputItems(messages, scope, persistent, omitReasoning, provider, deferred.size > 0),
    ...(request.fast ? { service_tier: 'fast' } : {}),
    ...(tools.length ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    ...(sessionId ? { prompt_cache_key: digest(`${sessionId}|${scope}`) } : {}),
  };
  // Only OpenAI hosts a clock. The gateway gets an ordinary fixed effort; Sev
  // owns the deadline across calls. Never turn off reasoning to simulate it.
  if (persistent && gateway) throw failure('Client-managed persistent mode requires a fixed gateway effort.', 400);
  if (persistent) payload.reasoning = { experimental: { persistent: { deadline: '24h' } } };
  else if (effort) payload.reasoning = { effort, ...(gateway && effort !== 'none' ? { summary: 'auto' } : {}) };
  // The gateway uses this as the reservation estimate, not a Codex generation limit.
  if (maxTokens) payload.max_output_tokens = maxTokens;
  return payload;
}

const failure = (message, status = 502, headers) => Object.assign(new Error(message), { status, headers });

async function* events(response) {
  if (/application\/json/i.test(response.headers.get('content-type') || '')) {
    const r = await response.json();
    yield { type: `response.${r.status}`, response: r };
    return;
  }
  const decoder = new TextDecoder();
  let buf = '';
  const parse = (frame) => {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return null;
    try { return JSON.parse(data); } catch { throw failure('Invalid JSON in Responses event stream'); }
  };
  for await (const chunk of response.body) {
    buf += decoder.decode(chunk, { stream: true });
    let sep;
    while ((sep = /\r?\n\r?\n/.exec(buf))) {
      const ev = parse(buf.slice(0, sep.index));
      buf = buf.slice(sep.index + sep[0].length);
      if (ev) yield ev;
    }
  }
  const last = parse(buf + decoder.decode());
  if (last) yield last;
}

function usageOf(u = {}) {
  const cached = u.input_tokens_details?.cached_tokens || 0;
  return { input_tokens: Math.max(0, (u.input_tokens || 0) - cached), cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0, output_tokens: u.output_tokens || 0, reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? null };
}

// Stream UI deltas immediately, but only commit tool calls once the whole response is complete. An
// output_item.done may be the only copy of an item; some servers send only response.completed.output.
async function consume(response, { onEvent, onReported, names, scope, persistent, signal }) {
  const done = new Map();
  const live = new Map();
  const partial = [];
  let startResponse;
  let effectiveEffort = null;
  function start(i, block) {
    if (!live.has(i)) {
      live.set(i, { block, value: '', closed: false });
      onEvent({ type: 'block_start', index: i, block });
    }
    return live.get(i);
  }
  function delta(i, type, text) {
    if (!text) return;
    const s = live.get(i);
    if (!s || s.closed) return;
    s.value += text;
    if (type === 'tool_input') onEvent({ type, index: i, partial: s.value, block: s.block });
    else onEvent({ type, index: i, text });
  }
  const toolBlock = (item) => ({ type: 'tool_use', id: item.call_id, name: isPatch(item) ? 'ApplyPatch' : names.get(item.name) || item.name, input: {} });
  function finishItem(i, item) {
    if (!item || done.has(i)) return;
    // Keep encrypted state and the public summary, never a raw reasoning text field.
    if (item.type === 'reasoning' && item.content) { const { content, ...rest } = item; item = rest; }
    done.set(i, item);
    if (item.type === 'message') {
      const text = (item.content || []).map((p) => p.text ?? p.refusal ?? '').join('');
      if (text && !start(i, { type: 'text', text: '' }).value) delta(i, 'text', text);
    } else if (isCall(item)) {
      if (!start(i, toolBlock(item)).value) delta(i, 'tool_input', isPatch(item) ? item.input : item.arguments);
    } else if (item.type === 'reasoning') {
      const summary = item.summary?.map((p) => p.text).join('\n\n');
      if (summary && !start(i, { type: 'thinking', thinking: '' }).value) delta(i, 'thinking', summary);
    }
    const s = live.get(i);
    if (s && !s.closed) {
      s.closed = true;
      onEvent({ type: 'block_stop', index: i, block: s.block });
    }
  }
  try {
    for await (const ev of events(response)) {
      const i = ev.output_index ?? 0;
      // Only response metadata counts. Some streams include it before the
      // terminal event; a later explicit value supersedes an earlier one.
      const level = ev.response && knownEffort(ev.response.reasoning?.effort);
      if (level) {
        effectiveEffort = level;
        onReported?.(level);
      }
      if (ev.type === 'response.created') startResponse = ev.response;
      else if (ev.type === 'response.output_item.added' && ev.item && isCall(ev.item)) start(i, toolBlock(ev.item));
      else if (ev.type === 'response.function_call_arguments.delta' || ev.type === 'response.custom_tool_call_input.delta') delta(i, 'tool_input', ev.delta);
      else if (ev.type === 'response.output_text.delta' || ev.type === 'response.refusal.delta') {
        start(i, { type: 'text', text: '' });
        delta(i, 'text', ev.delta);
      } else if (ev.type === 'response.reasoning_summary_text.delta') {
        start(i, { type: 'thinking', thinking: '' });
        delta(i, 'thinking', ev.delta);
      } else if (ev.type === 'response.output_item.done') finishItem(i, ev.item);
      else if (ev.type === 'response.failed' || ev.type === 'error') {
        const e = ev.response?.error || ev.error || ev;
        const code = e.code || e.type || '';
        throw failure(`${e.message || 'Responses request failed'} (${code})`, /rate_limit/.test(code) ? 429 : /invalid|context_length|unsupported/.test(code) ? 400 : 502);
      } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') {
        const r = ev.response || {};
        r.output?.forEach((item, j) => finishItem(j, item));
        const output = [...done].sort(([a], [b]) => a - b).map(([, item]) => item);
        const incomplete = ev.type === 'response.incomplete' || r.status === 'incomplete';
        if (!incomplete && output.some((item) => item.status === 'incomplete')) throw failure('Responses completed with incomplete output items', 400);
        const reason = incomplete ? r.incomplete_details?.reason || 'unknown' : null;
        if (!incomplete && [...live.values()].some((s) => !s.closed)) throw failure('Responses stream ended with an unfinished item');
        const content = [];
        let phase, refusal = false;
        for (const item of output) {
          if (item.type === 'message') {
            phase = item.phase;
            for (const p of item.content || []) {
              if (p.type === 'refusal') refusal = true;
              const text = p.text || p.refusal;
              const citations = p.annotations?.filter((a) => a.type === 'url_citation');
              if (text) content.push({ type: 'text', text, ...(citations?.length ? { citations } : {}) });
            }
          } else if (item.type === 'reasoning') {
            // Show summaries, never hidden reasoning. Encrypted state lives only in the private replay envelope.
            const summary = item.summary?.map((p) => p.text).join('\n\n');
            if (summary) content.push({ type: 'thinking', thinking: summary, origin: 'responses' });
          } else if (isCall(item) && !incomplete) {
            if (!item.call_id || !item.name || (item.status && item.status !== 'completed')) throw failure('Incomplete tool call', 400);
            const b = toolBlock(item);
            if (isPatch(item)) b.input = { patch: item.input };
            else try { b.input = JSON.parse(item.arguments); } catch { b.input = { __invalid_json: item.arguments || '' }; }
            content.push(b);
          } else if (item.type === 'custom_tool_call' && !incomplete) {
            throw failure('Unsupported custom tool in Responses output', 400);
          } else if (item.type === 'web_search_call') {
            content.push({ type: 'server_tool_use', name: 'web_search', id: item.id, input: { query: item.action?.query || '' } });
          }
        }
        const hasTools = content.some((b) => b.type === 'tool_use');
        const stopReason = refusal || reason === 'content_filter' ? 'refusal' : reason === 'max_output_tokens' ? 'max_tokens'
          : incomplete ? 'incomplete' : hasTools ? 'tool_use' : phase === 'commentary' ? 'commentary' : 'end_turn';
        const message = { role: 'assistant', content };
        // Do not replay an unexecuted tool call, or accept one from an incomplete/declined response.
        if (incomplete || refusal) message.content = content.filter((b) => b.type !== 'tool_use');
        if (output.length && !(hasTools && refusal) && !incomplete) message.responses = { scope, persistent, output };
        return { message, stopReason, incompleteReason: reason, usage: usageOf(r.usage || {}), model: r.model || startResponse?.model,
          effectiveTier: r.service_tier ?? startResponse?.service_tier ?? null, effectiveEffort };
      }
    }
    throw failure('Responses stream ended without a terminal event');
  } catch (e) {
    if (signal?.aborted) {
      for (const s of live.values()) if (s.block.type === 'text' && s.value) partial.push({ type: 'text', text: s.value });
      throw Object.assign(new Error('aborted'), { name: 'AbortError', partial });
    }
    throw e;
  }
}

export async function openResponses(ep, params, options) {
  return openNative(ep, fromParams(params), options);
}

async function openNative(ep, request, { signal, sessionId, timeout, onEvent, gateway, omitReasoning, functionPatch, onSend, onReported }) {
  const scope = digest(`${ep.provider}|${ep.baseURL}|${request.model}|${ep.key}`);
  const payload = payloadFor(request, { scope, gateway, sessionId, omitReasoning, functionPatch, provider: ep.provider });
  const media = applyResponseMedia(payload, request.messages, ep);
  const url = `${ep.baseURL.replace(/\/+$/, '')}${gateway ? '/v1' : ''}/responses`;
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${ep.key}` };
  if (gateway && sessionId) headers['X-Claude-Code-Session-Id'] = sessionId;
  const timer = AbortSignal.timeout(timeout || 600_000);
  // Observe the final payload on each attempt, not the setting used to build it.
  const body = JSON.stringify(payload);
  const sentEffort = sentLevel(payload.reasoning?.effort);
  onSend?.(sentEffort, !!payload.reasoning?.experimental?.persistent);
  const res = await fetch(url, { method: 'POST', headers, ...(media ? { redirect: 'error' } : {}), body, signal: signal ? AbortSignal.any([timer, signal]) : timer });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message;
    try { message = JSON.parse(text).error?.message; } catch { /* plain error */ }
    throw failure(message || text.slice(0, 500) || `HTTP ${res.status}`, res.status, res.headers);
  }
  const names = new Map((request.tools || []).map((t) => [upstreamToolName(t.name), t.name]));
  return async () => {
    const result = await consume(res, { names, scope, persistent: request.effort === 'persistent', signal, onEvent, onReported });
    // A hosted video response can include file IDs and raw tool outputs. Never
    // retain its replay envelope; only the answer is part of the transcript.
    if (media) delete result.message.responses;
    result.sentEffort = sentEffort;
    return result;
  };
}

// Logical cache metadata for CacheStats and trace only. No breakpoints or thinking budget on this wire.
function cacheInfo(config, request, { model, instructions, effort, tools, messages }) {
  const last = messages.at(-1);
  const marked = request.cacheMessages !== false && last?.role === 'user' && (!Array.isArray(last.content) || last.content.length);
  const caching = !config.promptCachingDisabled() && !!(instructions || tools?.length || marked);
  return { caching, ttl: caching ? config.cacheTtl(request.cacheBucket ?? 'main') : '5m',
    fingerprint: fingerprint({ model, system: [{ text: instructions }], tools, output_config: { effort } }) };
}

export function responsesTransport(config, request, { ep, key, native }, capabilities) {
  const { maxTokens, effort, selectedEffort } = requestSettings(config, request, true);
  const input = { model: request.model.id, effort, maxTokens,
    instructions: typeof request.system === 'string' && request.system.trim() ? wellFormed(request.system) : '',
    messages: wellFormed(request.messages), tools: wellFormed(request.tools) };
  const gateway = native === GATEWAY_PROVIDER;
  const persistent = selectedEffort === 'persistent';
  input.fast = capabilities.fast && config.serviceTier === 'fast' && !persistent && request.cacheBucket !== 'other';
  if (capabilities.hostedSearch) input.deferred = deferredNames(input.tools || [], config.toolSearch);
  let functionPatch = !capabilities.freeformPatch;
  let omitReasoning = false;
  let fallbackReason = null;
  return {
    messages: input.messages,
    get maxTokens() { return input.maxTokens; },
    limit(n) { input.maxTokens = n; },
    async open({ signal, onEvent, effortReport }) {
      const read = await openNative(ep, input, { signal, onEvent, gateway, functionPatch, omitReasoning,
        onSend: (sent, hosted) => effortReport?.sent(key, selectedEffort, sent, hosted, fallbackReason),
        onReported: effortReport?.reported,
        sessionId: config.sessionId, timeout: persistent && !config.env?.API_TIMEOUT_MS ? 86_400_000 : config.apiTimeout });
      return async () => {
        const result = await read();
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const { sentEffort } = result;
        if (knownEffort(sentEffort) && result.effectiveEffort && sentEffort !== result.effectiveEffort) fallbackReason = 'upstream_effort';
        if (input.fast && result.effectiveTier && !['fast', 'priority'].includes(result.effectiveTier)) fallbackReason ||= 'tier_downgrade';
        return { ...result, sentTier: input.fast ? 'fast' : null, protocol: 'responses', fallbackReason, cache: cacheInfo(config, request, input) };
      };
    },
    recover({ status, message }, emitted) {
      if (emitted) return false;
      // Only a missing endpoint permits switching protocols. Never downgrade persistent reasoning.
      if (!persistent && [404, 405, 501].includes(status) && !/model.*(?:not found|does not exist)/i.test(message)) return 'legacy';
      if (status !== 400) return false;
      if (input.deferred?.size && /tool_search|defer_loading/i.test(message)) {
        input.deferred = null;
        fallbackReason = 'search_unavailable';
        return true;
      }
      if (!functionPatch && input.tools?.some((t) => t.name === 'ApplyPatch') && /custom tool|['"]custom['"]|tools\[\d+\]\.format/i.test(message)) {
        refuseFreeform(key);
        functionPatch = true;
        fallbackReason = 'patch_as_function';
        return true;
      }
      if (!persistent && !omitReasoning && /invalid_encrypted_content|encrypted.*(?:verified|invalid|decrypt)|reasoning item.*invalid/i.test(message)) {
        omitReasoning = true;
        fallbackReason = 'replay_rejected';
        return true;
      }
      return false;
    },
  };
}

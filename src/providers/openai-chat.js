// Native Chat Completions. Build the wire request from Sev's transcript and report Sev events
// directly. The runner owns retries and billing; no SDK or intermediate event stream.
import crypto from 'node:crypto';
import { fingerprint } from '../core/cache.js';
import { wellFormed } from '../utils/text.js';
import { requestSettings } from './model-routing.js';
import { providerModel, parseEffortInfo, withKnownEffort } from './providers.js';

// A local tag, also used by older sessions. Neither it nor any other signature goes on this wire.
export const CHAT_SIGNATURE_PREFIX = 'cgwcb:';

const asBlocks = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 8);

// OpenAI takes function names of letters, digits, _ and -, up to 64.
export function upstreamToolName(name) {
  let n = String(name).replace(/[^a-zA-Z0-9_-]/g, '_');
  if (n.length > 64) n = `${n.slice(0, 55)}_${hash(name)}`;
  return n || 'tool';
}

function sanitizeSchema(schema) {
  const s = schema && typeof schema === 'object' ? { ...schema } : {};
  delete s.$schema;
  if (s.type !== 'object') s.type = 'object';
  if (!s.properties || typeof s.properties !== 'object') s.properties = {};
  return s;
}

function imageUrl(block) {
  const s = block?.source || {};
  if (s.type === 'base64' && s.data) return `data:${s.media_type || 'image/png'};base64,${s.data}`;
  if (s.type === 'url' && s.url) return s.url;
  return null;
}

function documentText(block) {
  const s = block?.source || {};
  if (s.type === 'text') return s.data || '';
  if (s.type === 'content') return asBlocks(s.content).map((b) => b?.text || '').join('\n');
  return `[document${block?.title ? `: ${block.title}` : ''} (${s.media_type || 'file'}) omitted: this model reads text and images only]`;
}

// A tool_result as the text of a tool message; its images go to `images` (a user message after the tool results:
// tool messages take text only).
function toolResultText(block, images) {
  const texts = [];
  for (const part of asBlocks(block.content)) {
    if (part?.type === 'text') texts.push(part.text || '');
    else if (part?.type === 'image') {
      const url = imageUrl(part);
      if (url) {
        images.push({ type: 'text', text: `[image returned by tool call ${block.tool_use_id}]` }, { type: 'image_url', image_url: { url } });
        texts.push('[image: see the next message]');
      } else texts.push('[image omitted]');
    } else if (part?.type === 'document') texts.push(documentText(part));
  }
  const text = texts.join('\n');
  const shown = block.is_error && !/^\s*<tool_use_error>/.test(text) ? `ERROR: ${text}` : text;
  return shown || '(no output)';
}

// A prompt, not tool results: the current turn (whose reasoning is sent back) starts after the last one.
const isPrompt = (message) => message?.role === 'user' && !asBlocks(message.content).some((block) => block?.type === 'tool_result');

function convertTools(tools, names) {
  const out = [];
  for (const t of tools || []) {
    if (!t?.name || (t.type && t.type !== 'custom' && !t.input_schema)) continue; // server tools (web search, ...)
    const name = upstreamToolName(t.name);
    names.set(name, t.name);
    out.push({ type: 'function', function: { name, description: t.description || '', parameters: sanitizeSchema(t.input_schema) } });
  }
  return out;
}

function chatMessages(source, system, provider) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  const turnStart = source.findLastIndex(isPrompt);
  source.forEach((message, index) => {
    if (!message || typeof message !== 'object') return;
    const blocks = asBlocks(message.content);
    if (message.role === 'assistant') {
      // Whitelist visible blocks; never spread transcript metadata or Responses replay envelopes.
      const text = blocks.filter((b) => b?.type === 'text' && b.text).map((b) => b.text).join('');
      const reasoning = index > turnStart && !message.responses
        ? blocks.filter((b) => b?.type === 'thinking' && b.origin === provider && typeof b.signature === 'string' && b.signature.startsWith(CHAT_SIGNATURE_PREFIX)).map((b) => b.thinking).join('')
        : '';
      const calls = blocks.filter((b) => b?.type === 'tool_use').map((b) => ({ id: b.id, type: 'function', function: { name: upstreamToolName(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
      if (!text && !calls.length) return;
      const out = { role: 'assistant', content: text };
      if (reasoning) out.reasoning_content = reasoning;
      if (calls.length) out.tool_calls = calls;
      messages.push(out);
      return;
    }
    // Tool results answer the assistant message before them, so they come first; the rest is one user message.
    const parts = [];
    const toolImages = [];
    for (const b of blocks) {
      if (b?.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: toolResultText(b, toolImages) });
      else if (b?.type === 'text') { if (b.text) parts.push({ type: 'text', text: b.text }); }
      else if (b?.type === 'image') {
        const url = imageUrl(b);
        parts.push(url ? { type: 'image_url', image_url: { url } } : { type: 'text', text: '[image omitted]' });
      } else if (b?.type === 'document') parts.push({ type: 'text', text: documentText(b) });
    }
    const all = [...toolImages, ...parts];
    if (!all.length) return;
    messages.push({ role: 'user', content: all.every((p) => p.type === 'text') ? all.map((p) => p.text).join('\n\n') : all });
  });
  return messages;
}

// prompt_tokens includes cache reads; completion_tokens already includes reasoning tokens.
export function chatUsage(u = {}) {
  const prompt = Number(u?.prompt_tokens) || 0;
  const cached = Math.min(prompt, Number(u?.prompt_tokens_details?.cached_tokens || u?.prompt_cache_hit_tokens || u?.cache_read_input_tokens || u?.cached_tokens) || 0);
  return { input_tokens: Math.max(0, prompt - cached), output_tokens: Number(u?.completion_tokens) || 0,
    cache_read_input_tokens: cached, cache_creation_input_tokens: 0, reasoning_tokens: u?.completion_tokens_details?.reasoning_tokens ?? null };
}

const failure = (message, status = 502, headers) => Object.assign(new Error(message), { status, headers });

async function upstreamMessage(res) {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text);
    const first = Array.isArray(body) ? body[0] : body;
    return first?.error?.message || first?.message || (typeof first?.error === 'string' ? first.error : '') || text.slice(0, 500);
  } catch {
    return text.slice(0, 500) || `HTTP ${res.status}`;
  }
}

function streamError(error, headers) {
  const message = typeof error === 'string' ? error : error.message || error.msg || 'Chat Completions request failed';
  const code = error.code || error.type || '';
  const text = `${message} ${code}`;
  const status = Number(error.status || code);
  return failure(code ? `${message} (${code})` : message, status >= 400 && status < 600 ? status
    : /rate[ _-]?limit|quota/i.test(text) ? 429 : /overload|capacity/i.test(text) ? 529
    : /invalid|context_length|unsupported/i.test(code) ? 400 : 502, headers);
}

// A finish_reason may precede the final usage-only chunk. Read up to [DONE] or EOF, not just
// the end of the first choice. Never skip a corrupt data frame: it may contain tool arguments.
const DONE = Symbol('done');
async function* chunks(res, signal) {
  if (!res.body) throw failure('Empty Chat Completions response');
  const json = /application\/json/i.test(res.headers.get('content-type') || '');
  let buf = '', pending = '';
  const invalid = () => failure('Invalid JSON in Chat Completions response');
  function* line(raw) {
    if (!raw.trim() && pending) throw invalid();
    if (!raw.startsWith('data:')) return;
    const data = raw.slice(5).trim();
    if (!data) return;
    if (!pending && data === '[DONE]') { yield DONE; return; }
    // Support both multi-line SSE data and providers omitting the blank line between chunks.
    pending += pending ? `\n${data}` : data;
    let value;
    try { value = JSON.parse(pending); } catch { return; } // wait for the rest of this event
    pending = '';
    yield value;
  }
  for await (const text of res.body.pipeThrough(new TextDecoderStream(), { signal })) {
    buf += text;
    if (json) continue;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      yield* line(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (json) {
    let value;
    try { value = JSON.parse(buf); } catch { throw invalid(); }
    yield value;
    yield DONE;
  } else {
    yield* line(buf);
    if (pending) throw invalid();
  }
}

const aborted = (blocks = []) => Object.assign(new Error('aborted'), { name: 'AbortError',
  partial: blocks.filter((b) => b.type === 'text' && b.text.trim()).map((b) => ({ type: 'text', text: b.text })) });
const timedOut = () => failure('Chat Completions request timed out', 408);

async function consume(res, { model, names, provider, signal, timeout, onEvent, onCut }) {
  const blocks = [];
  const calls = new Map();
  let active = null, finish = null, done = false, refused = false, usage;
  function start(block) {
    const index = blocks.push(block) - 1;
    onEvent({ type: 'block_start', index, block });
    return index;
  }
  function closeText() {
    if (active !== null) onEvent({ type: 'block_stop', index: active, block: blocks[active] });
    active = null;
  }
  function append(type, text) {
    if (!text || typeof text !== 'string') return;
    if (blocks[active]?.type !== type) {
      closeText();
      active = start(type === 'text' ? { type, text: '' } : { type, thinking: '', origin: provider,
        signature: CHAT_SIGNATURE_PREFIX + crypto.randomBytes(8).toString('hex') });
    }
    blocks[active][type] += text;
    onEvent({ type, index: active, text });
  }
  // Chat can interleave any number of calls. Their wire indexes are independent of Sev's
  // block indexes; each stays open until the response finishes, not until another call starts.
  function toolDelta(tc, position) {
    closeText();
    const at = Number.isInteger(tc.index) ? tc.index : position;
    let call = calls.get(at);
    if (!call) {
      call = { id: tc.id, name: '', args: '' };
      calls.set(at, call);
    }
    if (tc.id) call.id = tc.id;
    const fn = tc.function || {};
    if (fn.name && fn.name !== call.name) call.name += fn.name;
    const args = typeof fn.arguments === 'string' ? fn.arguments : fn.arguments ? JSON.stringify(fn.arguments) : '';
    call.args += args;
    if (!call.name) return; // arguments sometimes arrive before the name
    const opening = !call.block;
    if (opening) {
      call.id ||= `call_${crypto.randomBytes(12).toString('hex')}`;
      call.block = { type: 'tool_use', input: {} };
    }
    call.block.id = call.id;
    call.block.name = names.get(call.name) || call.name;
    if (opening) call.index = start(call.block);
    if (args || (opening && call.args)) onEvent({ type: 'tool_input', index: call.index, partial: call.args, block: call.block });
  }
  try {
    for await (const chunk of chunks(res, signal)) {
      signal.throwIfAborted();
      if (chunk === DONE) { done = true; break; }
      if (!chunk || typeof chunk !== 'object') throw failure('Invalid Chat Completions response');
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = { ...usage, ...chunk.usage };
      if (chunk.error) throw streamError(chunk.error, res.headers);
      const choice = chunk.choices?.[0];
      if (choice?.error) throw streamError(choice.error, res.headers);
      const delta = choice?.delta || choice?.message || {};
      append('thinking', delta.reasoning_content || delta.reasoning);
      append('text', delta.content);
      if (delta.refusal) { refused = true; append('text', delta.refusal); }
      if (finish && delta.tool_calls?.length) throw failure('Tool call after Chat Completions finish');
      if (Array.isArray(delta.tool_calls)) delta.tool_calls.forEach(toolDelta);
      finish ||= choice?.finish_reason;
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    if (!finish && (!done || !blocks.length || calls.size)) throw failure('Chat Completions stream ended before the response completed');
    closeText();
    const stopReason = refused || finish === 'content_filter' ? 'refusal' : finish === 'length' ? 'max_tokens'
      : finish && !['tool_calls', 'function_call', 'stop'].includes(finish) ? 'incomplete' : calls.size ? 'tool_use' : 'end_turn';
    for (const { block, index, args } of calls.values()) {
      if (!block) {
        if (stopReason === 'tool_use') throw failure('Incomplete Chat Completions tool call');
        continue;
      }
      if (stopReason === 'tool_use') {
        let input;
        try { input = JSON.parse(args); } catch { /* handled below */ }
        block.input = input && typeof input === 'object' && !Array.isArray(input) ? input : { __invalid_json: args };
      }
      onEvent({ type: 'block_stop', index, block });
    }
    signal.throwIfAborted();
    // The agent runs tool_use blocks even on a length stop. Discard the entire batch, including
    // any syntactically complete prefix, on a truncated or refused reply.
    const content = stopReason === 'tool_use' ? blocks : blocks.filter((b) => b.type !== 'tool_use');
    return { message: { role: 'assistant', content }, model, usage: chatUsage(usage), stopReason,
      ...(stopReason === 'incomplete' ? { incompleteReason: finish } : {}) };
  } catch (err) {
    const written = blocks.reduce((n, b) => n + (b.text || b.thinking || '').length, 0)
      + [...calls.values()].reduce((n, call) => n + call.args.length, 0);
    if (usage || written) {
      const partial = chatUsage(usage);
      onCut?.(model, { ...partial, output_tokens: Math.max(partial.output_tokens, Math.ceil(written / 4)) });
    }
    if (signal.aborted) throw timeout.aborted ? timedOut() : aborted(blocks);
    throw err;
  }
}

// /connect's quirks plus 400s learned for this endpoint, account and model only.
const quirksOf = new Map();

export function chatTransport(config, request, { ep, key, fallbackReason }) {
  const { maxTokens, effort } = requestSettings(config, request, false);
  const model = request.model.id;
  const system = wellFormed(asBlocks(request.system).filter((b) => b?.type === 'text' && b.text?.trim()).map((b) => b.text).join('\n\n'));
  const messages = wellFormed(request.messages);
  const names = new Map();
  const tools = convertTools(wellFormed(request.tools), names);
  const quirks = { ...ep.quirks, ...quirksOf.get(key) };
  const gpt = /^gpt-/i.test(model);
  // Some Chat providers really do offer max. Only use the generic xhigh
  // fallback for unlisted non-GPT models, not for explicit native levels.
  const maxSupported = gpt || parseEffortInfo(withKnownEffort(model, providerModel(ep.provider, model))).levels.includes('max');
  let limit = maxTokens;
  return {
    messages,
    get maxTokens() { return limit; },
    limit(n) { limit = n; },
    async open({ signal, onEvent = () => {}, onCut }) {
      if (signal?.aborted) throw aborted();
      // Image fitting and token-limit recovery can change the request between attempts.
      const payload = { model, messages: chatMessages(messages, system, ep.provider), stream: true };
      if (!quirks.noStreamOptions) payload.stream_options = { include_usage: true };
      if (limit > 0) payload[quirks.maxCompletionTokens ? 'max_completion_tokens' : 'max_tokens'] = limit;
      if (effort && !quirks.noEffort) payload.reasoning_effort = effort === 'max' && !maxSupported ? 'xhigh' : effort;
      if (tools.length) payload.tools = tools;
      const sentEffort = payload.reasoning_effort || null;
      const timeout = AbortSignal.timeout(config.apiTimeout || 600_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res;
      try {
        res = await fetch(`${ep.baseURL.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${ep.key}` },
          body: JSON.stringify(payload), signal: combined,
        });
        if (!res.ok) throw failure(await upstreamMessage(res), res.status, res.headers);
        combined.throwIfAborted();
      } catch (err) {
        if (combined.aborted) throw timeout.aborted ? timedOut() : aborted();
        throw err;
      }
      return async () => {
        const result = await consume(res, { model, provider: ep.provider, names, signal: combined, timeout, onEvent, onCut });
        // Logical cache metadata for CacheStats; Chat providers do their own caching, no markers.
        const last = messages.at(-1);
        const marked = request.cacheMessages !== false && last?.role === 'user' && last.content?.length;
        const caching = !config.promptCachingDisabled() && !!(system || tools.length || marked);
        const cache = { caching, ttl: caching ? config.cacheTtl(request.cacheBucket ?? 'main') : '5m',
          fingerprint: fingerprint({ model, system: [{ text: system }], tools, output_config: { effort: sentEffort } }) };
        return { ...result, cache, protocol: ep.protocol, sentEffort,
          fallbackReason: fallbackReason || (effort && quirks.noEffort ? 'unsupported_effort' : null) };
      };
    },
    recover({ status, message }, emitted) {
      if (status !== 400 || emitted) return false;
      if (!quirks.maxCompletionTokens && limit > 0 && /max_completion_tokens/i.test(message)) quirks.maxCompletionTokens = true;
      else if (!quirks.noStreamOptions && /stream_options/i.test(message)) quirks.noStreamOptions = true;
      else if (!quirks.noEffort && !gpt && effort && /reasoning[_ ]effort|unrecognized.*reasoning|reasoning.*not supported/i.test(message)) quirks.noEffort = true;
      else return false;
      quirksOf.set(key, { ...quirksOf.get(key), ...quirks });
      return true;
    },
  };
}

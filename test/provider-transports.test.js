import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-provider-'));
const gatewayUrl = 'https://gateway.invalid';
process.env.SEV_CONFIG_DIR = dir;
process.env.SEV_GATEWAY_URL = gatewayUrl;
process.env.SEV_ONLINE = '0';
const realFetch = globalThis.fetch;
const astra = { provider: '7bit', id: 'gpt-6.3-astra' };
const openai = { ...astra, provider: 'openai' };
const tool = { name: 'ApplyPatch', description: 'edit', input_schema: { type: 'object' } };
const calls = [];
let replies = [];
const mock = (...responses) => { calls.length = 0; replies = responses; };
const json = (data, status = 200, headers) => Response.json(data, { status, headers });
const error = (status, message, headers) => json({ error: { message, type: 'invalid_request_error' } }, status, headers);
const completed = (output = [], extra = {}) => json({ status: 'completed', output, ...extra });
const sse = (...events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const start = { type: 'message_start', message: { usage: { input_tokens: 100 } } };
const text = { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
const delta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } };
const messagesOK = () => sse(start, text, delta, { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, { type: 'message_stop' });
const chatOK = () => json({ choices: [{ message: { content: 'chat' }, finish_reason: 'stop' }] });
const cfg = { gatewayUrl, maxOutputTokens: 8192, maxRetries: 0, apiTimeout: 5000, sessionId: 'test-session',
  promptCachingDisabled: () => false, cacheTtl: (bucket) => bucket === 'main' ? '1h' : '5m' };
const request = (model, extra = {}) => ({ model, messages: [{ role: 'user', content: 'hello' }], ...extra });

globalThis.fetch = async (url, init) => {
  if (String(url) === `${gatewayUrl}/v1/models`) return json({ data: [{ id: astra.id, supported_reasoning_levels: ['high', 'xhigh', 'persistent'] }] });
  calls.push({ url: String(url), body: JSON.parse(init.body), headers: new Headers(init.headers) });
  assert.ok(replies.length, `unexpected fetch ${url}`);
  return replies.shift();
};
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});
const { saveGatewayLogin, loadGatewayModels } = await import('../src/providers/gateway.js');
const { saveConnection } = await import('../src/providers/providers.js');
const { timing } = await import('../src/providers/ratelimit.js');
const { streamMessage, modelRoute, modelCapabilities, cacheRefusals, buildParams, APIError, modelEffortLevels } = await import('../src/providers/api.js');
saveGatewayLogin({ url: gatewayUrl, apiKey: 'test' });
await loadGatewayModels(cfg);
const connect = (id, options = {}) => saveConnection(id, { baseUrl: 'https://provider.invalid/v1', apiKey: 'test', ...options });
connect('openai', { baseUrl: 'https://api.openai.com/v1' }); // fetch is mocked above
connect('compat', { custom: true, protocol: 'openai' });
connect('other', { preset: 'openai' });
const none = { nativeResponses: false, originalImages: false, freeformPatch: false, persistent: false, persistentMode: null,
  audioInput: false, videoInput: false, fast: false, hostedSearch: false };

test('capabilities follow the actual provider, preset, model and advertised modes', () => {
  const compatible = { ...none, nativeResponses: true, originalImages: true, freeformPatch: true };
  assert.deepEqual(modelCapabilities(openai, cfg), { ...compatible, persistent: true, persistentMode: 'hosted', audioInput: true, videoInput: true, fast: true, hostedSearch: true });
  assert.deepEqual(modelCapabilities(astra, cfg), { ...compatible, persistent: true, persistentMode: 'client' });
  assert.deepEqual(modelCapabilities({ ...astra, provider: 'other' }, cfg), compatible);
  assert.deepEqual(modelCapabilities({ id: 'gpt-5' }, cfg), { ...none, nativeResponses: true });
  assert.deepEqual(modelCapabilities({ id: 'gpt-6.3-astra-20261201' }, cfg), compatible);
  for (const model of [{ ...astra, provider: 'compat' }, { id: 'claude-opus-5' }, { id: 'gpt-5:alias' }, { ...astra, provider: 'unknown' }]) {
    assert.deepEqual(modelCapabilities(model, cfg), none);
  }
});

test('native request skips SDK params, preserves trace, usage, cache, events and scoped raw replay', async () => {
  const output = [{ type: 'reasoning', encrypted_content: 'sealed', content: [{ text: 'private' }], summary: [] },
    { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c', input: 'patch' }];
  const bill = [], events = [];
  const config = { ...cfg, onCost: (n) => bill.push(n), get thinkingBudget() { throw Error('Messages-only setting'); } };
  mock(completed(output, { reasoning: { effort: 'high' }, usage: { input_tokens: 80, input_tokens_details: { cached_tokens: 30 }, output_tokens: 10 } }));
  const res = await streamMessage(config, request(astra, { system: 'sys', effort: 'ultra', tools: [tool] }), { onEvent: (e) => events.push(e.type) });
  const { body, url, headers } = calls[0];
  assert.equal(url, `${gatewayUrl}/v1/responses`);
  assert.equal(headers.get('X-Claude-Code-Session-Id'), cfg.sessionId);
  assert.equal(body.instructions, 'sys');
  assert.equal(body.tools[0].type, 'custom');
  assert.equal(body.max_output_tokens, 8192);
  assert.deepEqual(body.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.doesNotMatch(JSON.stringify(body), /cache_control|output_config|max_tokens|thinking/);
  assert.deepEqual([res.protocol, res.sentEffort, res.effectiveEffort, res.fallbackReason], ['responses', 'xhigh', 'high', 'upstream_effort']);
  assert.deepEqual([res.usage.input_tokens, res.usage.cache_read_input_tokens, res.cache.ttl, res.cache.fingerprint.effort], [50, 30, '1h', 'xhigh']);
  assert.ok(res.cache.at && res.cost > 0);
  assert.deepEqual(bill, [res.cost]);
  assert.deepEqual(events, ['block_start', 'tool_input', 'block_stop']);
  assert.doesNotMatch(JSON.stringify(res), /private/);
  const messages = [res.message, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'ok' }] }];
  mock(error(400, 'invalid_encrypted_content'), completed(), completed(), completed(), messagesOK());
  const next = await streamMessage(cfg, { model: astra, messages });
  assert.equal(next.fallbackReason, 'replay_rejected');
  assert.deepEqual(calls[0].body.input.map((i) => i.type), ['reasoning', 'custom_tool_call', 'custom_tool_call_output']);
  assert.equal(calls[0].body.prompt_cache_key, body.prompt_cache_key);
  assert.doesNotMatch(JSON.stringify(calls[1].body), /sealed/);
  await streamMessage(cfg, { model: astra, messages });
  assert.match(JSON.stringify(calls[2].body), /sealed/);
  await streamMessage(cfg, { model: openai, messages });
  assert.deepEqual(calls[3].body.input.map((i) => i.type), ['function_call', 'function_call_output']);
  await streamMessage(cfg, { model: { id: 'claude-opus-5' }, messages });
  assert.doesNotMatch(JSON.stringify(calls.slice(3).map((c) => c.body)), /sealed|responses|custom_tool_call/);
});

test('provider-scoped legacy reasoning and mutable history are rechecked, including original images', async () => {
  const image = { type: 'image', original: true, source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const messages = [{ role: 'assistant', content: [ { type: 'thinking', signature: 'cgw1:local' },
    { type: 'thinking', signature: 'cgw1:foreign', origin: 'other' }, { type: 'text', text: 'one' }] }, { role: 'user', content: [image] }];
  mock(completed(), completed(), completed());
  await streamMessage(cfg, { model: astra, messages });
  assert.match(JSON.stringify(calls[0].body), /local/);
  assert.doesNotMatch(JSON.stringify(calls[0].body), /foreign/);
  assert.equal(calls[0].body.input.at(-1).content[0].detail, 'original');
  messages[0].content[2].text = 'two\ud800';
  await streamMessage(cfg, { model: openai, messages });
  assert.doesNotMatch(JSON.stringify(calls[1].body), /local|foreign/);
  assert.equal(calls[1].body.input[0].content[0].text, 'two�');
  await streamMessage(cfg, { model: { id: 'gpt-5' }, messages });
  assert.doesNotMatch(JSON.stringify(calls[2].body), /original/);
  assert.equal(image.original, true);
});

test('Responses SSE respects terminal items, refuses late replay downgrade and learns native token caps', async () => {
  const model = { id: 'gpt-5.2' };
  const item = { type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'ok' }] };
  const partial = { type: 'response.output_text.delta', output_index: 0, delta: 'ok' };
  mock(error(400, 'max_output_tokens: 8192 > 2048'),
    sse(partial, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { output: [item] } }),
    sse(partial, { type: 'error', code: 'invalid_encrypted_content' }));
  const events = [];
  const result = await streamMessage(cfg, request(model), { onEvent: (ev) => events.push(ev.type) });
  assert.deepEqual(events, ['block_start', 'text', 'block_stop']);
  assert.equal(result.stopReason, 'commentary');
  assert.equal(calls[1].body.max_output_tokens, 2048);
  await assert.rejects(streamMessage(cfg, request(model)), { status: 400 });
  assert.equal(calls[2].body.max_output_tokens, 2048);
  assert.equal(calls.length, 3);
});

test('persistent uses the right wire format and cannot fall back to legacy', async () => {
  mock(completed(), error(404, 'missing endpoint'));
  const result = await streamMessage(cfg, request(astra, { effort: 'persistent' }));
  assert.equal(result.sentEffort, 'xhigh'); // highest advertised fixed level on this gateway
  assert.deepEqual(calls[0].body.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.equal(calls[0].body.tools, undefined);
  await assert.rejects(streamMessage(cfg, request(openai, { effort: 'persistent' })), { status: 404 });
  assert.equal(calls[1].body.reasoning.experimental.persistent.deadline, '24h');
  assert.equal(calls[1].body.tools.at(-1).type, 'clock');
  assert.equal(modelCapabilities(openai, cfg).nativeResponses, true);
  await assert.rejects(streamMessage(cfg, request({ ...astra, provider: 'compat' }, { effort: 'persistent' })), APIError);
  assert.equal(calls.length, 2);
});

test('freeform and protocol downgrades are independent and scoped to the connection', async () => {
  const model = { ...astra, provider: 'other' };
  mock(error(400, 'unsupported custom tool'), completed(), error(404, 'model not found'), error(405, 'missing route'), chatOK(), chatOK());
  const first = await streamMessage(cfg, request(model, { tools: [tool] }));
  assert.equal(first.fallbackReason, 'patch_as_function');
  assert.equal(calls[1].body.tools[0].type, 'function');
  assert.equal(modelCapabilities(model, cfg).freeformPatch, false);
  assert.equal(modelCapabilities(openai, cfg).freeformPatch, true);
  await assert.rejects(streamMessage(cfg, request(model)), { status: 404 });
  const fallback = await streamMessage(cfg, request(model));
  assert.deepEqual([fallback.protocol, fallback.fallbackReason], ['openai', 'responses_unavailable']);
  assert.equal(calls[4].url, 'https://provider.invalid/v1/chat/completions');
  assert.deepEqual(modelCapabilities(model, cfg), none);
  assert.equal(modelEffortLevels(model, cfg).includes('persistent'), false);
  assert.equal(modelRoute(cfg, model).protocol, 'openai');
  await streamMessage(cfg, request(model));
  assert.equal(calls.length, 6);
  connect('other', { preset: 'openai', apiKey: 'test-2' });
  assert.equal(modelCapabilities(model, cfg).freeformPatch, true);
});

test('Messages adapts effort, thinking, cache TTL and output limits without affecting other providers', async () => {
  const model = { id: 'claude-test' };
  const config = { ...cfg, thinkingBudget: 0 };
  mock(error(400, 'does not support the effort parameter'), error(400, 'thinking.type.disabled not supported'),
    error(400, 'cache_control ttl unsupported'), error(400, 'max_tokens: 8192 > 4096'), messagesOK());
  const result = await streamMessage(config, request(model, { system: 'sys', tools: [tool], effort: 'high' }));
  assert.deepEqual([result.protocol, result.fallbackReason, result.cache.ttl], ['anthropic', 'unsupported_effort', '5m']);
  assert.equal(calls[4].body.max_tokens, 4096);
  assert.equal(calls[4].body.thinking, undefined);
  assert.deepEqual(cacheRefusals(cfg, model), ['ttl']);
  const other = buildParams(config, request({ ...model, provider: 'compat' }, { effort: 'high' }));
  assert.deepEqual([other.output_config.effort, other.thinking.type, other.max_tokens], ['high', 'disabled', 8192]);
});

test('a pause can switch protocols without carrying unconfirmed refusals or session headers across', async (t) => {
  let now = Date.now();
  t.mock.method(timing, 'now', () => now);
  t.mock.method(timing, 'sleep', async (ms) => { now += ms; });
  const model = { id: 'claude-paused' };
  mock(error(400, 'messages cache_control'), error(429, 'wait', { 'retry-after': '60' }), completed());
  const events = [];
  const res = await streamMessage({ ...cfg, maxRetries: 1, rateLimitMaxWait: 120000 }, request(model), {
    afterPause: () => request(openai), onEvent: (ev) => events.push(ev.type),
  });
  assert.deepEqual(events, ['rate_limit_wait', 'rate_limit_resume']);
  assert.equal(res.protocol, 'responses');
  assert.equal(calls[2].headers.has('X-Claude-Code-Session-Id'), false);
  assert.deepEqual(cacheRefusals(cfg, model), []);
  assert.deepEqual(cacheRefusals(cfg, openai), []);
});

test('interrupted Messages stream charges partial usage, resets and bills a successful retry once', async (t) => {
  let now = Date.now();
  t.mock.method(timing, 'now', () => now);
  t.mock.method(timing, 'sleep', async (ms) => { now += ms; });
  const bills = [], events = [];
  mock(sse(start, text, delta), messagesOK());
  const res = await streamMessage({ ...cfg, maxRetries: 1, onCost: (cost) => bills.push(cost) }, request({ id: 'claude-opus-5' }), { onEvent: (ev) => events.push(ev.type) });
  assert.equal(res.message.content[0].text, 'hello');
  assert.deepEqual(events, ['block_start', 'text', 'reset', 'retry', 'block_start', 'text', 'block_stop']);
  assert.deepEqual(bills, [res.cost, res.cost]);
});

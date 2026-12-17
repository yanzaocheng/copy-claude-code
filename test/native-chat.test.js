import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-native-chat-'));
Object.assign(process.env, { SEV_CONFIG_DIR: dir, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0' });
const original = globalThis.fetch;
let replies, calls;
function mock(...responses) { replies = responses; calls = []; }
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://chat.invalid/v1/chat/completions');
  assert.equal(init.method, 'POST');
  calls.push({ body: JSON.parse(init.body), headers: new Headers(init.headers), signal: init.signal });
  assert.ok(replies.length, 'unexpected fetch');
  return replies.shift();
};
after(() => { globalThis.fetch = original; fs.rmSync(dir, { recursive: true, force: true }); });
const { chatTransport, upstreamToolName, CHAT_SIGNATURE_PREFIX } = await import('../src/providers/openai-chat.js');

const config = { maxOutputTokens: 8192, apiTimeout: 5000, sessionId: 'local-only',
  get thinkingBudget() { throw Error('Messages-only setting'); },
  promptCachingDisabled: () => false, cacheTtl: (bucket) => bucket === 'main' ? '1h' : '5m' };
const ep = { provider: 'compat', baseURL: 'https://chat.invalid/v1/', key: 'test', protocol: 'openai', quirks: {} };
const route = { ep, key: 'compat/model' };
const model = { id: 'model', provider: ep.provider, maxOutput: 4096 };
const prompt = { role: 'user', content: 'hello' };
const transport = (extra = {}, via = route) => chatTransport(config, { model, messages: [prompt], ...extra }, via);
const run = async (adapter, options = {}) => (await adapter.open(options))();
const json = (message = { content: 'ok' }, finish_reason = 'stop', extra = {}) => Response.json({ choices: [{ message, finish_reason }], ...extra });
const delta = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] });
const sse = (...items) => {
  const data = ': keepalive\r\n\r\n' + items.map((it) => `data: ${typeof it === 'string' ? it : JSON.stringify(it)}`).join('\r\n\r\n');
  // Split even UTF-8 sequences, and omit the terminating newline on the last event.
  const bytes = new TextEncoder().encode(data);
  return new Response(new ReadableStream({ start(c) {
    for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
    c.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
};
const name = `mcp.service/${'long'.repeat(16)}`;
const tool = { name, description: 'lookup', input_schema: { $schema: 'local', type: 'object', properties: { q: { type: 'string' } } } };
const call = (index, args, name, id) => ({ index, id, type: 'function', function: { name, arguments: args } });

test('native request filters local history, preserves Chat reasoning only in its own turn and converts media and tools', async () => {
  const thought = { type: 'thinking', origin: ep.provider, thinking: 'same turn', signature: 'cgwcb:saved' };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'old' } };
  const messages = [{ role: 'assistant', content: [{ ...thought, thinking: 'previous' }, { type: 'text', text: 'before' }] }, prompt,
    { role: 'assistant', responses: { output: [{ encrypted_content: 'private' }] }, content: [
      { ...thought, thinking: 'not chat' }, { type: 'text', text: 'visible', citations: ['private'] }] },
    { role: 'assistant', content: [thought, { ...thought, origin: 'other', thinking: 'foreign' },
      { ...thought, origin: undefined, thinking: 'unknown' }, { ...thought, signature: 'cgw1:sealed', thinking: 'codex' },
      { ...thought, signature: 'signed', thinking: 'claude' }, { type: 'redacted_thinking', data: 'hidden' },
      { type: 'tool_use', name, id: 'one', input: { q: 'x' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'one', is_error: true, content: [image, { type: 'text', text: 'error' }] },
      { type: 'document', source: { type: 'text', data: 'doc' } }] }];
  mock(json(), json());
  const request = { messages, effort: 'max', system: 'sys\ud800', tools: [tool, { type: 'web_search_20250305', name: 'web_search' }] };
  const adapter = transport(request, { ...route, fallbackReason: 'responses_unavailable' });
  assert.equal(adapter.maxTokens, 4096);
  adapter.limit(2048);
  adapter.messages.at(-1).content[0].content[0].source.data = 'fit'; // fitted after preparation
  const result = await run(adapter);
  const { body, headers } = calls[0];
  assert.equal(headers.get('authorization'), 'Bearer test');
  assert.equal(headers.has('X-Claude-Code-Session-Id'), false);
  assert.deepEqual([body.model, body.max_tokens, body.reasoning_effort, body.stream, body.stream_options], ['model', 2048, 'xhigh', true, { include_usage: true }]);
  assert.deepEqual(body.messages.slice(0, 4).map((m) => m.content), ['sys�', 'before', 'hello', 'visible']);
  assert.deepEqual(body.messages[4], { role: 'assistant', content: '', reasoning_content: 'same turn', tool_calls: [
    { type: 'function', id: 'one', function: { name: upstreamToolName(name), arguments: '{"q":"x"}' } }] });
  assert.equal(body.messages[5].role, 'tool');
  assert.match(body.messages[5].content, /^ERROR: /);
  assert.equal(body.messages[6].content[1].image_url.url, 'data:image/png;base64,fit');
  assert.equal(body.messages[6].content[2].text, 'doc');
  assert.equal(body.tools.length, 1);
  assert.match(body.tools[0].function.name, /^[\w-]{64}$/);
  assert.doesNotMatch(JSON.stringify(body), /private|not chat|sealed|signed|previous|responses|origin|signature|thinking|output_config|cache_control|\$schema/);
  assert.deepEqual([result.protocol, result.fallbackReason, result.sentEffort, result.cache.ttl, result.cache.fingerprint.effort],
    ['openai', 'responses_unavailable', 'xhigh', '1h', 'xhigh']);
  await run(transport(request, { ep: { ...ep, provider: 'other' }, key: 'other/model' }));
  assert.equal(calls[1].body.messages[4].reasoning_content, 'foreign');
  assert.doesNotMatch(JSON.stringify(calls[1].body), /same turn/);
});

test('SSE emits stable cumulative tool deltas across interleaved calls, then collects final usage', async () => {
  mock(sse({ model: 'served', ...delta({ reasoning_content: '分析' }) }, delta({ reasoning: '中', content: 'wait' }),
    delta({ tool_calls: [call(0, '{"q":', upstreamToolName(name), 'a'), call(1, '{', 'Other', 'b')] }),
    delta({ tool_calls: [call(1, '"n":'), call(0, '"文"')] }), delta({ tool_calls: [call(0, '}'), call(1, '2}')] }, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 25 }, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 4 } } }, '[DONE]'));
  const events = [];
  const read = await transport({ tools: [tool] }).open({ onEvent: (e) => events.push(structuredClone(e)), onCut: () => assert.fail('double billing') });
  assert.equal(events.length, 0);
  const result = await read();
  const [thinking, text, a, b] = result.message.content;
  assert.equal(result.model, 'served');
  assert.equal(result.stopReason, 'tool_use');
  assert.deepEqual(result.usage, { input_tokens: 55, output_tokens: 12, cache_read_input_tokens: 25, cache_creation_input_tokens: 0, reasoning_tokens: 4 });
  assert.ok(thinking.signature.startsWith(CHAT_SIGNATURE_PREFIX));
  assert.deepEqual([thinking.thinking, thinking.origin, text.text], ['分析中', ep.provider, 'wait']);
  assert.deepEqual(a, { type: 'tool_use', id: 'a', name, input: { q: '文' } });
  assert.deepEqual(b, { type: 'tool_use', id: 'b', name: 'Other', input: { n: 2 } });
  assert.deepEqual(events.filter((e) => e.type === 'tool_input').map((e) => [e.index, e.partial]),
    [[2, '{"q":'], [3, '{'], [3, '{"n":'], [2, '{"q":"文"'], [2, '{"q":"文"}'], [3, '{"n":2}']]);
  assert.deepEqual(events.filter((e) => e.type === 'block_stop').map((e) => e.block), result.message.content);
});

test('multi-line SSE keeps early arguments and a delayed tool name, even without a DONE marker', async () => {
  const first = JSON.stringify(delta({ tool_calls: [call(0, '{"q":', undefined, 'id')] })).replace('[{', '[\ndata: {');
  const last = JSON.stringify(delta({ tool_calls: [call(0, '123}', upstreamToolName(name))] }, 'tool_calls'));
  mock(new Response(`data: ${first}\n\ndata: ${last}\n`));
  const events = [];
  const result = await run(transport({ tools: [tool] }), { onEvent: (e) => events.push(e.type) });
  assert.deepEqual(result.message.content, [{ type: 'tool_use', name, id: 'id', input: { q: 123 } }]);
  assert.deepEqual(events, ['block_start', 'tool_input', 'block_stop']);
});

test('JSON reply, cached tokens, malformed arguments and cache policy use Sev conventions', async () => {
  mock(json({ tool_calls: [call(undefined, { x: 1 }, 'A', 'a'), call(undefined, '{', 'B', 'b')] }, 'tool_calls',
    { usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 30, completion_tokens: 5 } }));
  const result = await run(transport({ cacheMessages: false }));
  assert.deepEqual(result.message.content.map((b) => b.input), [{ x: 1 }, { __invalid_json: '{' }]);
  assert.deepEqual([result.usage.input_tokens, result.usage.cache_read_input_tokens, result.cache.caching, result.cache.ttl], [0, 10, false, '5m']);
});

test('length, refusal, missing terminal and corrupt frames never yield executable partial calls', async () => {
  const part = { content: 'prefix', tool_calls: [call(0, '{}', 'A', 'a'), call(1, '{', 'B', 'b')] };
  mock(sse(delta(part, 'length'), '[DONE]'), json(part, 'content_filter'), json({ ...part, refusal: 'no' }),
    sse(delta(part)), sse(delta(part), '[DONE]'), sse(delta(part), '{bad', delta({}, 'tool_calls')));
  for (const why of ['max_tokens', 'refusal', 'refusal']) {
    const result = await run(transport());
    assert.equal(result.stopReason, why);
    assert.deepEqual(result.message.content.map((b) => b.type), ['text']);
  }
  const cuts = [];
  for (let i = 0; i < 3; i++) await assert.rejects(run(transport(), { onCut: (...args) => cuts.push(args) }), { status: 502 });
  assert.equal(cuts.length, 3);
  assert.equal(cuts[0][1].output_tokens, 3);
});

test('bounded 400 recovery learns only for this route and never silently drops fixed GPT effort', async () => {
  const via = { ...route, key: 'quirks' };
  const adapter = transport({ effort: 'high' }, via);
  const errors = ['Use max_completion_tokens', 'unsupported stream_options', 'unknown reasoning_effort'];
  mock(...errors.map((message) => Response.json({ error: { message } }, { status: 400 })), json(), json(), json());
  for (const message of errors) {
    await assert.rejects(adapter.open({}), (e) => {
      assert.equal(e.message, message);
      assert.equal(adapter.recover(e, true), false);
      assert.equal(adapter.recover(e, false), true);
      assert.equal(adapter.recover(e, false), false);
      return true;
    });
  }
  const result = await run(adapter);
  assert.deepEqual([result.sentEffort, result.cache.fingerprint.effort, result.fallbackReason], [null, null, 'unsupported_effort']);
  assert.equal(calls[0].body.max_tokens, 4096);
  assert.equal(calls[1].body.max_completion_tokens, 4096);
  assert.equal(calls[2].body.stream_options, undefined);
  assert.equal(calls[3].body.reasoning_effort, undefined);
  await run(transport({ effort: 'high' }, via));
  assert.deepEqual(calls[4].body, calls[3].body);
  const gpt = transport({ model: { ...model, id: 'gpt-5' }, effort: 'max' }, { key: 'gpt', ep: { ...ep, quirks: { maxCompletionTokens: true } } });
  assert.equal(gpt.recover({ status: 400, message: errors[2] }), false);
  await run(gpt);
  assert.equal(calls[5].body.reasoning_effort, 'max');
  assert.equal(calls[5].body.max_completion_tokens, 4096);
  assert.throws(() => transport({ effort: 'persistent' }), { status: 400 });
});

test('HTTP and streamed errors expose status and retry headers to the runner', async () => {
  mock(Response.json([{ error: { message: 'slow down' } }], { status: 429, headers: { 'retry-after': '7' } }),
    sse({ error: { code: 'rate_limit_exceeded', message: 'later' } }), sse({ error: 'overloaded' }));
  await assert.rejects(run(transport()), (e) => e.status === 429 && e.message === 'slow down' && e.headers.get('retry-after') === '7');
  await assert.rejects(run(transport()), { status: 429 });
  await assert.rejects(run(transport()), { status: 529 });
});

test('user abort keeps visible text only and charges reported partial usage once; timeout is retryable', async (t) => {
  const controller = new AbortController(), cuts = [];
  mock(sse({ model: 'served', usage: { prompt_tokens: 20, completion_tokens: 15 }, ...delta({ reasoning: 'private', content: 'shown' }) },
    delta({ tool_calls: [call(0, '{', 'A', 'a')] }), '[DONE]'), new Response(new ReadableStream()));
  await assert.rejects(run(transport(), { signal: controller.signal, onCut: (...args) => cuts.push(args),
    onEvent: (e) => { if (e.type === 'tool_input') controller.abort(); } }), { name: 'AbortError', partial: [{ type: 'text', text: 'shown' }] });
  assert.ok(calls[0].signal.aborted);
  assert.deepEqual(cuts.map(([model, usage]) => [model, usage.input_tokens, usage.output_tokens]), [['served', 20, 15]]);
  await assert.rejects(run(transport(), { signal: controller.signal }), { name: 'AbortError' });
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => { assert.equal(ms, config.apiTimeout); return timeout.signal; });
  const read = await transport().open({});
  const pending = read();
  timeout.abort();
  await assert.rejects(pending, { name: 'Error', status: 408 });
});

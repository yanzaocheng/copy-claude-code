import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-effort-'));
const gatewayUrl = 'https://gateway.invalid';
Object.assign(process.env, { SEV_CONFIG_DIR: dir, SEV_GATEWAY_URL: gatewayUrl, SEV_ONLINE: '0' });
const originalFetch = globalThis.fetch;
const calls = [], replies = [];
const astra = 'gpt-6.3-astra';
const key = 'mock-credential-never-print';
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), body: init.body && JSON.parse(init.body) });
  assert.ok(replies.length, `unexpected fetch ${url}`);
  const next = replies.shift();
  return typeof next === 'function' ? next() : next;
};
after(() => { globalThis.fetch = originalFetch; fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { calls.length = replies.length = 0; });
const { saveConnection } = await import('../src/providers/providers.js');
const { saveGatewayLogin, loadGatewayModels } = await import('../src/providers/gateway.js');
const { streamMessage, quickQuery, lastEffortReport } = await import('../src/providers/api.js');
const { timing } = await import('../src/providers/ratelimit.js');
const { withRun, TaskRun } = await import('../src/core/task-run.js');
const { buildCommands } = await import('../src/ui/commands.js');
saveConnection('openai', { baseUrl: 'https://api.openai.com/v1', apiKey: key });
saveConnection('proxy', { preset: 'openai', baseUrl: 'https://proxy.invalid/v1', apiKey: key,
  models: [{ id: astra, efforts: ['low', 'high', 'xhigh'] }] });
saveGatewayLogin({ url: gatewayUrl, apiKey: key });
replies.push(Response.json({ data: [{ id: astra, supported_reasoning_levels: ['high', 'xhigh', 'persistent'], default_reasoning_level: 'high' }] }));
await loadGatewayModels({ gatewayUrl });
assert.equal(calls[0].url, `${gatewayUrl}/v1/models`);
const config = (provider = 'openai', effort = 'max', id = astra) => ({
  model: { provider, id }, effort, sessionId: 'same-id', gatewayUrl, maxOutputTokens: 4096, maxRetries: 0, apiTimeout: 5000,
  promptCachingDisabled: () => false, cacheTtl: () => '5m',
});
const request = (cfg, extra) => ({ model: cfg.model, messages: [{ role: 'user', content: 'private-input' }], ...extra });
const send = (cfg, extra, options) => streamMessage(cfg, request(cfg, extra), options);
const ok = (effort, fields) => Response.json({ status: 'completed', output: [], reasoning: { effort }, ...fields });
const error = (status, message, headers) => Response.json({ error: { message } }, { status, headers });
const sse = (...events) => new Response(events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const event = (type, effort) => ({ type: `response.${type}`, response: { reasoning: { effort }, output: [] } });
async function status(cfg) {
  const lines = [], before = calls.length;
  const commands = buildCommands({ runtime: { config: cfg, skills: new Map() }, print: (output) => lines.push(...output) });
  await commands.get('effort').run('status');
  assert.equal(calls.length, before, 'status must not refresh models or probe the endpoint');
  return lines.join('\n');
}

test('selection is captured before mapping; only the response can report a level', async () => {
  const cfg = config('proxy');
  assert.match(await status(cfg), /No main Responses request/);
  const bills = [];
  cfg.onCost = (usd) => bills.push(usd);
  replies.push(ok('high', { usage: { input_tokens: 1000, output_tokens: 100 } }));
  const result = await send(cfg);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://proxy.invalid/v1/responses');
  assert.equal(calls[0].body.reasoning.effort, 'xhigh');
  assert.deepEqual([result.sentEffort, result.effectiveEffort, result.fallbackReason], ['xhigh', 'high', 'upstream_effort']);
  cfg.effort = 'low';
  const display = await status(cfg);
  assert.match(display, /Current selection: low/);
  assert.match(display, /Responses · selected max/);
  assert.match(display, /HTTP reasoning\.effort: xhigh/);
  assert.match(display, /response\.reasoning\.effort: high .*not verified upstream/);
  assert.deepEqual(bills, [result.cost]);
  assert.ok(result.cost > 0);
});

test('no echo stays unknown; omitted, none, and reported are distinct; never print response content', async () => {
  const cfg = config();
  const hidden = { type: 'reasoning', summary: [{ text: 'private-summary' }], encrypted_content: 'private-cipher', content: [{ text: 'private-raw' }] };
  replies.push(ok(undefined, { output: [hidden], usage: { output_tokens_details: { reasoning_tokens: 28 } } }),
    ok(key), ok('medium'));
  await send(cfg, { effort: null });
  assert.equal(calls[0].body.reasoning, undefined);
  const view = await status(cfg);
  assert.match(view, /selected auto/);
  assert.match(view, /HTTP reasoning\.effort: omitted/);
  assert.match(view, /response\.reasoning\.effort: unknown/);
  assert.doesNotMatch(view + JSON.stringify(lastEffortReport(cfg)), /mock-credential|private-|encrypted_content|Bearer|https:/);
  const unsafe = await send(cfg, { effort: 'none', model: { ...cfg.model, id: 'gpt-5' } });
  assert.equal(calls[1].body.reasoning.effort, 'none');
  assert.equal(unsafe.effectiveEffort, null);
  assert.equal(lastEffortReport(cfg), null, 'a different model has no report');
  cfg.model.id = 'gpt-5';
  assert.match(await status(cfg), /HTTP reasoning\.effort: none[\s\S]*response\.reasoning\.effort: unknown/);
  assert.doesNotMatch(JSON.stringify(lastEffortReport(cfg)), /mock-credential/);
  await send(cfg, { effort: null });
  assert.equal(calls[2].body.reasoning, undefined);
  assert.equal(lastEffortReport(cfg).responses.reported, 'medium');
});

test('SSE prefers terminal metadata, accepts created metadata and resets it across retries', async (t) => {
  let now = Date.now();
  t.mock.method(timing, 'now', () => now);
  t.mock.method(timing, 'sleep', async (ms) => { now += ms; });
  const cfg = config();
  cfg.maxRetries = 1;
  replies.push(sse(event('created', 'medium'), event('completed', 'high')),
    sse(event('created', 'low'), event('incomplete')),
    error(400, 'invalid_encrypted_content'), sse(event('created', 'high')), sse(event('completed')));
  assert.equal((await send(cfg)).effectiveEffort, 'high');
  assert.equal((await send(cfg)).effectiveEffort, 'low');
  const result = await send(cfg);
  assert.equal(result.effectiveEffort, null);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.slice(2).map((r) => r.body.reasoning.effort), ['max', 'max', 'max']);
  const r = lastEffortReport(cfg).responses;
  assert.deepEqual([r.attempts, r.fallback, r.sent, r.reported], [3, 'replay_rejected', 'max', 'unknown']);
  assert.match(await status(cfg), /3 attempts · replay_rejected/);
});

test('a pause with a different request records only the new model and selection', async (t) => {
  let now = Date.now();
  t.mock.method(timing, 'now', () => now);
  t.mock.method(timing, 'sleep', async (ms) => { now += ms; });
  const cfg = { ...config(), maxRetries: 1, rateLimitMaxWait: 120000 };
  replies.push(error(429, 'wait', { 'retry-after': '60' }), sse(event('in_progress', 'low'), event('completed')));
  await send(cfg, {}, { afterPause() {
    cfg.model = { provider: 'proxy', id: astra };
    return request(cfg, { effort: 'high' });
  } });
  assert.deepEqual(calls.map((c) => c.body.reasoning.effort), ['max', 'high']);
  const r = lastEffortReport(cfg).responses;
  assert.deepEqual([r.attempts, r.selected, r.sent, r.reported], [1, 'high', 'high', 'low']);
  assert.equal(lastEffortReport(cfg, { provider: 'openai', id: astra }), null);
});

test('hosted persistent omits effort; local persistent sends highest fixed; gateway auto uses its default', async () => {
  const direct = config('openai', 'persistent'), gateway = config('7bit', 'persistent');
  replies.push(ok(), ok(), ok());
  const hosted = await send(direct);
  assert.deepEqual(calls[0].body.reasoning, { experimental: { persistent: { deadline: '24h' } } });
  assert.equal(hosted.sentEffort, null);
  assert.match(await status(direct), /selected persistent \(hosted\)[\s\S]*effort: omitted · reasoning\.experimental\.persistent/);
  await send(gateway);
  assert.deepEqual(calls[1].body.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.match(await status(gateway), /selected persistent \(Sev deadline\)[\s\S]*effort: xhigh/);
  await send(gateway, { effort: null });
  assert.equal(calls[2].body.reasoning.effort, 'high');
  assert.match(await status(gateway), /selected auto[\s\S]*HTTP reasoning\.effort: high[\s\S]*response\.reasoning\.effort: unknown/);
  assert.equal(calls.length, 3);
});

test('protocol fallback keeps rejected Responses and successful Chat fields separate, even on a learned route', async () => {
  const cfg = config('proxy', 'high', 'gpt-5.3');
  const chat = () => Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  replies.push(error(405, 'missing route'), chat(), chat());
  await send(cfg);
  assert.equal(calls[0].body.reasoning.effort, 'high');
  assert.equal(calls[1].body.reasoning_effort, 'high');
  assert.equal(calls[1].body.reasoning, undefined);
  const first = await status(cfg);
  assert.match(first, /selected high · failed/);
  assert.match(first, /response\.reasoning\.effort: unknown/);
  assert.match(first, /Chat Completions[\s\S]*HTTP reasoning_effort: high/);
  await send(cfg, { effort: 'low' });
  assert.equal(calls[2].body.reasoning_effort, 'low');
  assert.equal(lastEffortReport(cfg).responses, null);
  assert.doesNotMatch(await status(cfg), /reasoning\.effort/);
  assert.equal(calls.length, 3);
});

test('gateway Messages compatibility can itself retry without an effort field', async () => {
  const cfg = config('7bit', 'high', 'gpt-5.2');
  replies.push(error(404, 'missing endpoint'), error(400, 'does not support the effort parameter'),
    sse({ type: 'message_start', message: { usage: {} } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }));
  await send(cfg);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].body.reasoning.effort, 'high');
  assert.equal(calls[1].body.output_config.effort, 'high');
  assert.equal(calls[2].body.output_config, undefined);
  const r = lastEffortReport(cfg);
  assert.deepEqual([r.responses.sent, r.responses.reported, r.compatibility.attempts, r.compatibility.sent], ['high', 'unknown', 2, null]);
  assert.match(await status(cfg), /Messages · selected high · 2 attempts · unsupported_effort[\s\S]*HTTP output_config\.effort: omitted/);
});

test('shared accounts, subagents, summaries, late completion and session changes cannot replace a main report', async () => {
  const a = config(), b = config('openai', 'low');
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  replies.push(() => { started.resolve(); return pending.promise; }, ok('low'), ok('medium'), ok('high'), ok(), ok('high'));
  const old = send(a);
  await started.promise;
  await send(b);
  await send(a, { effort: 'medium' });
  const main = lastEffortReport(a);
  assert.equal(main.responses.sent, 'medium');
  assert.equal(lastEffortReport(b).responses.sent, 'low');
  await withRun(TaskRun.start(a), 1, () => send(a, { effort: 'high' }));
  await send(a, { cacheBucket: 'other', effort: 'low' });
  await quickQuery(a, { model: a.model, prompt: 'title' });
  pending.resolve(ok('max'));
  await old;
  assert.deepEqual(lastEffortReport(a), main);
  a.sessionId = 'after-clear';
  assert.equal(lastEffortReport(a), null);
  assert.match(await status(a), /No main Responses request/);
  assert.equal(calls.length, 6);
});

test('failed sends replace old echoes, without a diagnostic retry or raw error text', async () => {
  const cfg = config();
  replies.push(ok('max'), error(400, 'unsupported reasoning.effort private-error'));
  await send(cfg);
  await assert.rejects(send(cfg, { effort: 'medium' }), { status: 400 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.reasoning.effort, 'medium');
  const text = await status(cfg);
  assert.match(text, /selected medium · failed[\s\S]*response\.reasoning\.effort: unknown/);
  assert.doesNotMatch(text, /private-error/);
});

test('/status uses the scoped report, not an agent snapshot left behind by /clear', async (t) => {
  const cfg = { ...config(), env: { SEV_RIPGREP_PATH: 'off' }, providerName: () => 'test', providerConnected: () => true, compactWindow: () => 10000 };
  replies.push(ok('medium'));
  await send(cfg);
  // /status also lists memory files. Keep even its parent-directory checks inside the sandbox.
  for (const method of ['existsSync', 'readFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (p, ...args) => path.resolve(p).startsWith(dir + path.sep) ? original(p, ...args) : method === 'existsSync' ? false : '');
  }
  const lastTransport = { provider: cfg.model.provider, model: cfg.model.id, protocol: 'responses', sent: 'max', effective: 'medium', reasoning: 12 };
  const runtime = { config: cfg, agent: { lastTransport }, skills: new Map(), mcp: { status: () => [] }, checkpoints: { list: () => [] }, shell: {} };
  const store = { id: cfg.sessionId };
  let output;
  const cmd = buildCommands({ runtime, store, cwd: dir, flags: {}, print: (lines) => { output = lines.join('\n'); },
    peerLabel: () => 'test', remoteState: () => ({ text: 'offline' }) }).get('status');
  cmd.run();
  assert.match(output, /selected max · effort mismatch · 12 reasoning tokens[\s\S]*HTTP reasoning\.effort: max[\s\S]*response\.reasoning\.effort: medium/);
  cfg.sessionId = store.id = 'fresh';
  cmd.run();
  assert.doesNotMatch(output, /Last request|reasoning\.effort|12 reasoning tokens/);
  assert.equal(calls.length, 1);
});

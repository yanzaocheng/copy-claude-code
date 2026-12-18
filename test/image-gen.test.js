import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-art-'));
const cwd = path.join(root, 'work');
fs.mkdirSync(path.join(cwd, '.sev'), { recursive: true });
Object.assign(process.env, { SEV_CONFIG_DIR: root, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0', SEV_TRACE: '0' });
const original = globalThis.fetch;
const calls = [];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let reply = () => Response.json({ data: [{ b64_json: png }], usage: { input_tokens: 100, output_tokens: 1000 } });
globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body), redirect: init.redirect }); return reply(); };
after(() => { globalThis.fetch = original; fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
const { saveConnection } = await import('../src/providers/providers.js');
const { saveGatewayLogin, fetchGatewayModels } = await import('../src/providers/gateway.js');
const { GATEWAY_DEFAULT_URL, loadConfig, writeConfigSetting } = await import('../src/config.js');
const { TaskRun } = await import('../src/core/task-run.js');
const { ImageGenTool: tool } = await import('../src/tools/image-gen.js');
const { Agent } = await import('../src/core/agent.js');
const { toolsForSubagent, buildTools } = await import('../src/tools/index.js');
saveConnection('openai', { baseUrl: 'https://api.openai.com/v1', apiKey: 'test' });
saveConnection('proxy', { preset: 'openai', baseUrl: 'https://unknown.invalid/v1', apiKey: 'test' });
const approve = async (q) => q.options[1].label;
function context(askQuestion = approve) {
  const config = loadConfig({ cwd, flags: { model: 'openai/gpt-6.3-astra' } });
  return { cwd, config, task: new TaskRun({ limit: 1 }), io: { askQuestion }, agent: { model: config.model } };
}
const input = { file_path: 'art.png', prompt: 'A mountain with a red sun' };

test('only supported main-agent connections get ImageGen; project settings cannot authorize charges', () => {
  const c = context().config;
  assert.throws(() => writeConfigSetting(path.join(cwd, '.sev', 'settings.json'), 'imageGeneration', 'ask'));
  const tools = buildTools(c, { agents: new Map() });
  const agent = new Agent({ cwd, config: c, io: {}, tools, model: () => c.model, systemPrompt: 'test' });
  assert.ok(agent.toolMap.has('VisualCheck'));
  assert.ok(agent.toolMap.has('ImageGen'));
  assert.equal(toolsForSubagent(tools, { tools: '*' }).includes(tool), false);
  c.settings.imageGeneration = 'off';
  assert.equal(agent.toolMap.has('ImageGen'), false);
  c.settings.imageGeneration = 'ask';
  c.modelOverride = 'proxy/gpt-6.3-astra';
  assert.equal(agent.toolMap.has('ImageGen'), false);
  c.env.SEV_BROWSER = 'off';
  assert.equal(buildTools(c, { agents: new Map() }).some((t) => t.name === 'VisualCheck'), false);
});

test('reject before sending: decline, unattended, insufficient budget, subagent, unsafe path and changed route', async () => {
  const before = calls.length;
  for (const answer of [null, 'yes', '不生成']) {
    const ctx = context(async () => answer);
    assert.match((await tool.call(input, ctx)).content, /Not approved/);
    ctx.io.askQuestion = approve;
    assert.ok((await tool.call(input, ctx)).isError);
  }
  const ctx = context();
  ctx.task.limit = 0.001;
  assert.match((await tool.call(input, ctx)).content, /budget/);
  ctx.task.limit = 1;
  ctx.agent.isSubagent = true;
  assert.ok((await tool.call(input, ctx)).isError);
  ctx.agent.isSubagent = false;
  for (const file_path of ['../outside.png', 'test.html', 'aux.png', '/tmp/out.png']) await assert.rejects(tool.call({ ...input, file_path }, ctx));
  ctx.io.askQuestion = async (q) => { ctx.config.settings.imageGeneration = 'off'; return approve(q); };
  assert.ok((await tool.call(input, ctx)).isError);
  assert.equal(calls.length, before);
});

test('one interactive approval sends one bounded request and writes a new PNG, never overwriting', async () => {
  const before = calls.length;
  const tracked = [];
  const ctx = context(async (q) => {
    assert.match(q.question, /api.openai.com.*1 张.*art.png/);
    assert.match(q.question, /预估.*非费用上限/);
    assert.match(q.question, /mountain/);
    assert.equal(calls.length, before);
    return approve(q);
  });
  ctx.checkpoints = { track: (p) => tracked.push(p) };
  const charges = [];
  ctx.config.onCost = (usd) => charges.push(usd);
  const res = await tool.call({ ...input, n: 5, url: 'https://invalid.test' }, ctx);
  assert.match(res.content[0].text, /1×1/);
  assert.equal(res.content[1].source.data, png);
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).body.n, 1);
  assert.equal(calls.at(-1).redirect, 'error');
  assert.equal(calls.at(-1).url, 'https://api.openai.com/v1/images/generations');
  assert.equal(fs.readFileSync(tracked[0], 'base64'), png);
  assert.equal(ctx.task.reserved, 0);
  assert.equal(ctx.task.spent, 0.0305);
  assert.deepEqual(charges, [0.0305]);
  await assert.rejects(tool.call(input, ctx), /already exists/);
  assert.equal(calls.length, before + 1);
});

test('7bit uses its separate cached image price and never adds image models to chat choices', async () => {
  const login = { url: GATEWAY_DEFAULT_URL, apiKey: 'test' };
  saveGatewayLogin(login);
  const images = [{ id: 'gpt-image-2.6', capabilities: { image_output: { supported: true } }, pricing: { input_per_million_usd: 10, output_per_million_usd: 60 } }];
  const models = await fetchGatewayModels(login, { fresh: true, fetchImpl: async () => Response.json({ data: images }) });
  assert.deepEqual(models, []);
  const ctx = context();
  ctx.agent.model = { provider: '7bit', id: 'gpt-6.3-astra' };
  ctx.config = { gatewayUrl: login.url, setting: () => 'ask' };
  const res = await tool.call({ ...input, file_path: 'gateway.png' }, ctx);
  assert.match(res.content[0].text, /Saved gateway.png/);
  assert.equal(calls.at(-1).url, 'https://7bit.fun/v1/images/generations');
  assert.equal(calls.at(-1).body.model, 'gpt-image-2.6');
  assert.equal(calls.at(-1).body.response_format, 'b64_json');
  assert.equal(ctx.task.spent, 0.061);
});

test('unknown and malformed outcomes retain a cost estimate but cannot trigger retries, leaked data or overwrites', async () => {
  for (const bad of [() => { throw Error('private network details'); }, () => Response.json({ data: [{ b64_json: 'private' }] }),
    () => Response.json({ data: [{ b64_json: png }, { b64_json: png }] }), () => new Response('private details', { status: 500 })]) {
    reply = bad;
    const ctx = context();
    const before = calls.length;
    const request = { ...input, file_path: 'not-created.png' };
    const res = await tool.call(request, ctx);
    assert.ok(res.isError);
    assert.doesNotMatch(res.content, /private/);
    assert.equal(ctx.task.reserved, 0);
    assert.ok(ctx.task.spent > 0);
    await tool.call(request, ctx);
    assert.equal(calls.length, before + 1);
    assert.equal(fs.existsSync(path.join(cwd, request.file_path)), false);
  }
});

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-policies-'));
const cwd = path.join(root, 'work');
fs.mkdirSync(path.join(cwd, '.sev'), { recursive: true });
Object.assign(process.env, { SEV_CONFIG_DIR: root, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0' });
const original = globalThis.fetch;
const calls = [];
let replies = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://api.openai.com/v1/responses');
  calls.push(JSON.parse(init.body));
  assert.ok(replies.length, 'unexpected network call');
  return replies.shift();
};
after(() => { globalThis.fetch = original; fs.rmSync(root, { recursive: true, force: true }); });
const { saveConnection } = await import('../src/providers/providers.js');
const { loadConfig, writeConfigSetting } = await import('../src/config.js');
const { Agent } = await import('../src/core/agent.js');
const { streamMessage, modelCapabilities, effortToSend, modelEffortLevels } = await import('../src/providers/api.js');
const { protocolGuidance } = await import('../src/core/prompts.js');
const { buildCommands } = await import('../src/ui/commands.js');
saveConnection('openai', { baseUrl: 'https://api.openai.com/v1', apiKey: 'test' });
saveConnection('proxy', { preset: 'openai', baseUrl: 'https://gateway.invalid/v1', apiKey: 'test' });
const makeCfg = (provider = 'openai', effort = 'max') => loadConfig({ cwd, flags: { model: `${provider}/gpt-6.3-astra`, effort } });
const makeAgent = (config, tools) => new Agent({ config, cwd, model: () => config.model, io: {}, tools, systemPrompt: 'test' });
const mcpTools = Array.from({ length: 9 }, (_, i) => ({ name: `mcp__store__op${i}`, description: `function ${i}`, input_schema: { type: 'object' } }));
const request = (cfg, args) => ({ model: cfg.model, messages: [{ role: 'user', content: 'hello' }], ...args });
const ok = (tier) => Response.json({ status: 'completed', service_tier: tier, output: [], usage: { input_tokens: 1000, output_tokens: 100 } });

test('user-only settings cannot be turned on by a project; delegation is independent of max', async () => {
  const file = path.join(cwd, '.sev', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ delegation: 'parallel', serviceTier: 'fast', toolSearch: 'off' }));
  assert.throws(() => writeConfigSetting(file, 'serviceTier', 'fast'));
  const config = makeCfg();
  assert.deepEqual([config.serviceTier, config.delegation, config.toolSearch], ['auto', 'auto', 'auto']);
  const a = makeAgent(config, [{ name: 'Task' }, { name: 'Read' }]);
  const cmds = buildCommands({ runtime: { config, agent: a, skills: new Map() }, print() {}, cwd });
  cmds.get('delegate').run('off');
  assert.equal(a.toolMap.has('Task'), false);
  cmds.get('delegate').run('parallel');
  assert.equal(a.toolMap.has('Task'), true);
  assert.equal(effortToSend(config, config.model, config.effort), 'max');
  assert.equal(effortToSend(config, config.model, 'ultra'), 'max');
  assert(!modelEffortLevels(config.model, config).includes('ultra'));
  assert.equal(makeCfg('openai', 'ultra').delegation, 'parallel');
  assert.notEqual(protocolGuidance('responses'), protocolGuidance('anthropic'));
  assert.notEqual(protocolGuidance('openai'), protocolGuidance('responses'));
});

test('local search projects only allowed tools; it cannot leak across agents or resets', async () => {
  const config = makeCfg('proxy');
  const a = makeAgent(config, mcpTools), b = makeAgent(config, mcpTools);
  assert.deepEqual(a.toolSchemas().map((t) => t.name), ['ToolSearch']);
  const search = a.toolMap.get('ToolSearch');
  assert.match((await search.call({ query: 'op2' })).content, /op2/);
  assert.equal(a.toolMap.has('mcp__store__op2'), true);
  assert.equal(b.toolMap.has('mcp__store__op2'), false);
  assert.equal(a.toolMap.has('Bash'), false);
  a.resetConversation();
  assert.equal(a.toolMap.has('mcp__store__op2'), false);
  config.settings.toolSearch = 'off';
  assert.equal(a.toolMap.size, 9);
});

test('premium tiers depend on the route and are reported, not assumed', async () => {
  const cfg = makeCfg(); cfg.tierOverride = 'fast';
  const viaProxy = makeCfg('proxy');
  assert.equal(modelCapabilities(viaProxy.model, viaProxy).fast, false);
  replies = [ok('fast'), ok('default'), ok('default'), ok('default')];
  const fast = await streamMessage(cfg, request(cfg));
  assert.equal(calls.at(-1).service_tier, 'fast');
  assert.equal(calls.at(-1).reasoning.effort, 'max');
  const slower = await streamMessage(cfg, request(cfg));
  assert.equal(slower.fallbackReason, 'tier_downgrade');
  assert.equal(fast.cost, 2 * slower.cost);
  await streamMessage(cfg, request(cfg, { cacheBucket: 'other' }));
  assert.equal(calls.at(-1).service_tier, undefined);
  await streamMessage(cfg, request(cfg, { effort: 'persistent' }));
  assert.equal(calls.at(-1).service_tier, undefined);
  assert.equal(calls.at(-1).reasoning.effort, undefined);
  assert.equal(calls.at(-1).tools.at(-1).type, 'clock');
});

test('explicit Fast on a proxy fails before sending, with no implicit premium downgrade', async () => {
  const cfg = loadConfig({ cwd, flags: { model: 'proxy/gpt-6.3-astra', fast: true, delegation: 'off' } });
  assert.equal(cfg.delegation, 'off');
  const before = calls.length;
  await assert.rejects(streamMessage(cfg, request(cfg)), /--fast requires/);
  assert.equal(calls.length, before);
});

test('a Chat model advertising max keeps it and never reads Messages-only options', async (t) => {
  saveConnection('customchat', { custom: true, protocol: 'openai', baseUrl: 'https://chat.invalid/v1', apiKey: 'test',
    models: [{ id: 'example', efforts: ['low', 'high', 'max'] }] });
  const cfg = loadConfig({ cwd, flags: { model: 'customchat/example', effort: 'max' } });
  Object.defineProperty(cfg, 'thinkingBudget', { get: () => assert.fail('Messages-only control') });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://chat.invalid/v1/chat/completions');
    const body = JSON.parse(init.body);
    assert.equal(body.reasoning_effort, 'max');
    assert(!('thinking' in body || 'output_config' in body));
    return Response.json({choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }]});
  });
  assert.equal((await streamMessage(cfg, request(cfg))).sentEffort, 'max');
});

test('hosted search defers large catalogs, with a bounded retry when rejected', async () => {
  const cfg = makeCfg();
  replies = [Response.json({error:{message:'defer_loading unsupported'}},{status:400}), ok('default')];
  const res = await streamMessage(cfg, request(cfg, { tools: mcpTools }));
  assert.equal(calls.at(-2).tools.at(-1).type, 'tool_search');
  assert(calls.at(-2).tools[0].defer_loading);
  assert.equal(calls.at(-1).tools.length, 9);
  assert.equal(calls.at(-1).tools[0].defer_loading, undefined);
  assert.equal(res.fallbackReason, 'search_unavailable');
});

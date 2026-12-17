import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('a model or effort picked in one conversation stays with it and never changes the others', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-choices-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const base = 'http://127.0.0.1:1';
  Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: path.join(root, 'config'), CLAUDE_PRO_GATEWAY_URL: base, CLAUDE_PRO_ONLINE: '0' });
  const { saveGatewayLogin } = await import('../src/providers/gateway.js');
  const { loadConfig, applyRememberedChoices, rememberedChoices } = await import('../src/config.js');
  const { SessionStore, sessionChoices } = await import('../src/core/session.js');
  const { buildCommands } = await import('../src/ui/commands.js');
  const { SessionKernel } = await import('../src/session/kernel.js');
  saveGatewayLogin({ url: base, apiKey: 'test' });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { id: 'model-a', max_input_tokens: 200000, supported_reasoning_levels: ['low', 'high', 'xhigh'] },
    { id: 'model-b', max_input_tokens: 200000, supported_reasoning_levels: ['low', 'high', 'xhigh'] },
  ] }));

  // two conversations open side by side, each with its own runtime config and its own file
  function conversation() {
    const config = loadConfig({ cwd });
    applyRememberedChoices(config);
    const store = new SessionStore(cwd);
    store.choicesOf = () => sessionChoices(config);
    const app = {
      runtime: { config, skills: new Map(), invalidateSystemPrompt() {} },
      agent: { messages: [], cache: { isWarm: () => false }, pausedForLimit: false, wakePause: () => false },
      flags: {}, print() {}, saveChoices: () => store.saveChoices(),
    };
    return { config, store, commands: buildCommands(app) };
  }
  const a = conversation();
  const b = conversation();
  a.store.message({ role: 'user', content: 'hello' });
  b.store.message({ role: 'user', content: 'hello' });
  const before = b.config.modelSpec;

  await a.commands.get('model').run('7bit/model-b');
  await a.commands.get('effort').run('low');
  assert.equal(a.config.modelSpec, '7bit/model-b');
  assert.equal(a.config.effortOverride, 'low');
  // nothing global: the other open conversation, and a new one, keep their own
  assert.deepEqual(rememberedChoices(), {});
  assert.equal(b.config.modelSpec, before);
  assert.notEqual(conversation().config.modelSpec, '7bit/model-b');

  // written to A's file right away (no message needed), and A alone gets it back when opened again
  const savedA = SessionStore.load(a.store.file).choices;
  assert.deepEqual(savedA, { modelChoice: '7bit/model-b', effortChoice: 'low' });
  assert.equal(SessionStore.load(b.store.file).choices.modelChoice, before);

  const reopened = loadConfig({ cwd });
  applyRememberedChoices(reopened);
  SessionKernel.prototype.restoreChoices.call({ config: reopened, flags: {} }, savedA);
  assert.equal(reopened.modelSpec, '7bit/model-b');
  assert.equal(reopened.effortOverride, 'low');

  // --model for this run wins; a persistent window is never carried into a later run
  const flagged = loadConfig({ cwd, flags: { model: '7bit/model-a' } });
  SessionKernel.prototype.restoreChoices.call({ config: flagged, flags: { model: '7bit/model-a' } }, { modelChoice: '7bit/model-b', effortChoice: 'persistent' });
  assert.equal(flagged.modelSpec, '7bit/model-a');
  assert.equal(flagged.effortOverride, null);

  // a conversation saved before choices were kept loads as before
  const old = path.join(root, 'old.jsonl');
  fs.writeFileSync(old, `${JSON.stringify({ type: 'meta', cwd })}\n${JSON.stringify({ type: 'message', message: { role: 'user', content: 'x' } })}\n`);
  assert.equal(SessionStore.load(old).choices, null);
});

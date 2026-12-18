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
  Object.assign(process.env, { SEV_CONFIG_DIR: path.join(root, 'config'), SEV_GATEWAY_URL: base, SEV_ONLINE: '0' });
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

  await t.test('picking a named row never sends default, even with a conflicting legacy choice', async (t) => {
    // The composer initializes its DOM listeners at import time; modelMenu itself is pure.
    globalThis.document = { querySelector() {}, addEventListener() {} };
    globalThis.matchMedia = () => ({ matches: false });
    t.after(() => { delete globalThis.document; delete globalThis.matchMedia; });
    const { modelMenu } = await import('../src/web/js/composer.js');
    const { webModelChoices, modelChoices } = await import('../src/providers/choices.js');
    const { rememberChoice, writeConfigSetting, settingsFiles, savePickedModels } = await import('../src/config.js');
    const file = settingsFiles(cwd).user;
    const configured = '7bit/model-a', remembered = '7bit/model-b';
    writeConfigSetting(file, 'model', configured);
    rememberChoice({ model: remembered });
    savePickedModels([configured, remembered]);
    const live = conversation();
    live.store.message({ role: 'user', content: 'keep this conversation' });
    const rows = async () => modelMenu(await webModelChoices(live.config)).sections.flatMap((s) => s.items);
    const options = await rows();
    assert.equal(options.find((o) => o.title === configured).value, configured);
    assert.equal(options.find((o) => o.isDefault).value, remembered);
    assert.equal(options.find((o) => o.current).value, remembered);
    assert.match((await modelChoices(live.config, { cached: true }))[0].description, /7bit\/model-b/);
    await live.commands.get('model').run(options.find((o) => o.title === configured).value);
    assert.equal(live.config.modelSpec, configured);
    assert.equal(SessionStore.load(live.store.file).choices.modelChoice, configured);
    assert.equal(conversation().config.modelSpec, remembered);
    assert.equal(rememberedChoices().model, remembered);
    await live.commands.get('model').run('default');
    assert.equal(live.config.modelSpec, remembered);
    // A web settings change after the conversation opened should be reflected on the next menu open.
    rememberChoice({ model: null });
    writeConfigSetting(file, 'model', '7bit/model-c');
    assert.equal((await rows()).find((o) => o.isDefault).value, '7bit/model-c');
    await live.commands.get('model').run('default');
    assert.equal(live.config.modelSpec, '7bit/model-c');
    assert.equal(b.config.modelSpec, before);
  });
});

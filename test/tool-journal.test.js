import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-tool-log-'));
Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: cwd, CLAUDE_PRO_GATEWAY_URL: 'http://127.0.0.1:1', CLAUDE_PRO_ONLINE: '0' });
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
const { Agent, repairToolResults, normalizeMessages } = await import('../src/core/agent.js');
const { SessionStore } = await import('../src/core/session.js');
const { printIo } = await import('../src/ui/print.js');
const { loadConfig } = await import('../src/config.js');
const config = loadConfig({ cwd, flags: { model: '7bit/gpt-6.3-astra' } });
const calls = ['First', 'Next', 'Last'].map((name) => ({ type: 'tool_use', id: name, name, input: {} }));
const assistant = { role: 'assistant', content: calls };
const prompt = { role: 'user', content: 'Start' };

test('a snapshot taken inside the second tool recovers the first without executing it again', async () => {
  const store = new SessionStore(cwd);
  const io = printIo({ flags: {}, store: () => store, err() {}, emit() {} });
  let during;
  const executed = [];
  const tools = calls.map(({ name }) => ({ name, input_schema: { type: 'object', properties: {} }, async call() {
    if (name === 'Next') during = SessionStore.load(store.file);
    executed.push(name);
    return { content: `done ${name}` };
  } }));
  const a = new Agent({ cwd, config, io, tools, model: () => config.model, systemPrompt: 'test' });
  a.pushMessage(prompt);
  a.pushMessage(assistant);
  const out = await a.runTools(calls);
  assert.deepEqual(executed, ['First', 'Next', 'Last']);
  assert.equal(during.messages.at(-1).content[0].content, 'done First');
  assert.match(during.messages.at(-1).content[1].content, /unknown/);
  assert.equal(during.messages.at(-1).content[2].is_error, true);
  assert.deepEqual(repairToolResults(normalizeMessages(during.messages)).recovered, []);
  a.pushMessage({ role: 'user', content: out.results });
  assert.deepEqual((await SessionStore.loadAsync(store.file)).messages, a.messages);
});

test('out-of-order receipts, duplicate IDs, a torn tail and a later prompt retain the same recovered result', async () => {
  const store = new SessionStore(cwd);
  store.message(prompt);
  store.message({ role: 'assistant', content: [calls[0], calls[0], calls[1]] });
  store.toolStep(0, 'First');
  store.toolStep(1, 'First', { content: 'done second occurrence' });
  store.toolStep(0, 'First', { content: 'failure', is_error: true });
  store.toolStep(2, 'Next', { content: 'x'.repeat(100000) });
  fs.appendFileSync(store.file, '{"type":"tool_');
  const loaded = await SessionStore.loadAsync(store.file);
  assert.deepEqual(loaded, SessionStore.load(store.file));
  const result = loaded.messages.at(-1).content;
  assert.equal(result[0].is_error, true);
  assert.equal(result[1].content, 'done second occurrence');
  assert.ok(result[2].content.length < 5000);
  assert.equal(loaded.times.at(-1), 0);
  const next = new SessionStore(cwd, store.id);
  next.message(prompt);
  assert.deepEqual(SessionStore.load(store.file).messages, [...loaded.messages, prompt]);
  next.reset([prompt]);
  assert.deepEqual(SessionStore.load(store.file).messages, [prompt]);
});

test('concurrent tool receipts and metadata share an ordered write before a new message', async (t) => {
  const store = new SessionStore(cwd);
  store.message(prompt);
  store.message(assistant);
  const gate = Promise.withResolvers();
  const append = fs.promises.appendFile;
  let inFlight = 0, batches = 0;
  t.mock.method(fs.promises, 'appendFile', async (...args) => {
    batches++;
    assert.equal(++inFlight, 1);
    await gate.promise;
    await append(...args);
    inFlight--;
  });
  const intents = calls.map((c, i) => store.toolStep(i, c.id, null, true));
  await new Promise((r) => setImmediate(r));
  store.setCost(1.4);
  const receipts = calls.map((c, i) => store.toolStep(i, c.id, { content: c.name }, true));
  assert.equal(batches, 1);
  gate.resolve();
  assert.ok((await Promise.all([...intents, ...receipts])).every(Boolean));
  await store.flush();
  assert.equal(batches, 2);
  const loaded = SessionStore.load(store.file);
  assert.equal(loaded.cost, 1.4);
  assert.deepEqual(loaded.messages.at(-1).content.map((r) => r.content), ['First','Next','Last']);
});

test('receipt failure prevents a mutating command', async () => {
  let started = false;
  const a = new Agent({ config, cwd, io: { toolStep: () => false }, model: () => config.model, tools: [
    { name: 'First', input_schema: { type: 'object' }, call() { started = true; } },
  ] });
  const { results } = await a.runTools([calls[0]]);
  assert.equal(started, false);
  assert.match(results[0].content, /Cannot record/);
});

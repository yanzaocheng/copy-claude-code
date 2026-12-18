import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-task-'));
Object.assign(process.env, { SEV_CONFIG_DIR: cwd, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0' });
after(() => fs.rmSync(cwd, { force: true, recursive: true }));
const { TaskRun, TaskLimit, activeRun, withRun } = await import('../src/core/task-run.js');
const { BackgroundTasks } = await import('../src/core/tasks.js');
const { AdmissionQueue, scheduleWorker } = await import('../src/core/scheduler.js');
const { Agent } = await import('../src/core/agent.js');
const { loadConfig, settingsFiles, writeConfigSetting, unsetConfigSetting } = await import('../src/config.js');
const config = loadConfig({ cwd, flags: { model: '7bit/gpt-6.3-astra', effort: 'persistent' } });
const agent = (tools = []) => new Agent({ cwd, config, io: {}, systemPrompt: 'test', tools, model: () => config.model });
const answer = () => ({ message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] }, stopReason: 'end_turn' });

test('explicit zero removes only the persistent spend limit, including after handover', (t) => {
  const key = 'persistentBudgetUsd';
  const files = settingsFiles(cwd);
  const start = () => TaskRun.start(loadConfig({ cwd, flags: { effort: 'persistent' } }));
  assert.equal(start().limit, 10);
  assert.throws(() => writeConfigSetting(files.project, key, 0), /only/);
  for (const v of ['', '  ', false, null, -1, '1e-999', 'Infinity', 'bad']) {
    assert.throws(() => writeConfigSetting(files.user, key, v), /non-negative/);
  }
  t.after(() => unsetConfigSetting(files.user, key));
  for (const zero of [0, '0', '0.00']) {
    writeConfigSetting(files.user, key, zero);
    const task = start();
    assert.equal(task.limit, 0);
    assert.ok(task.deadline > Date.now());
    task.charge(100);
    const resumed = new TaskRun(task.snapshot());
    assert.equal(resumed.spent, 100);
    assert.equal(resumed.deadline, task.deadline);
    assert.doesNotThrow(() => resumed.check());
    assert.equal(resumed.canReserve(500), true);
    assert.throws(() => new TaskRun({ ...task.snapshot(), deadline: Date.now() - 1 }).check(), /deadline/);
  }
  writeConfigSetting(files.user, key, '2.5');
  const limited = start();
  limited.charge(2.5);
  assert.throws(() => limited.check(), /budget/);
});

test('a report uses the original ledger; another goal, report or restart cannot reset it', async () => {
  const a = agent();
  const old = TaskRun.start(config), other = TaskRun.start(config);
  old.charge(9);
  a.notifications.push({ owner: old, text: 'first' }, { owner: other, text: 'second' });
  const { content, task } = a.nextReport();
  assert.equal(task, old);
  a.callModel = async () => { assert.equal(activeRun().task, old); old.charge(1.1); return answer(); };
  await a.run(content, { task });
  assert.equal(a.notifications.length, 1);
  assert.equal(a.nextReport().task, other);
  const restored = new TaskRun(JSON.parse(JSON.stringify(old.snapshot())));
  assert.equal(restored.deadline, old.deadline);
  assert.equal(restored.spent, 10.1);
  await assert.rejects(a.run('report', { task: restored }), TaskLimit);
  assert.equal(other.spent, 0);
  a.callModel = async () => answer();
  await a.run('fresh');
  assert.notEqual(a.lastTask.id, old.id);
  assert.equal(a.lastTask.phase, 'completed');
});

test('admission respects estimates, releases on error, and cancels queued work without running it', async () => {
  const task = new TaskRun({ limit: 1 });
  const q = new AdmissionQueue(3);
  const leave = await q.acquire({ task, reserve: 0.8 });
  const ac = new AbortController();
  const blocked = q.run({ task, reserve: 0.7, signal: ac.signal }, () => assert.fail('ran after cancellation'));
  assert.equal(q.active, 1);
  ac.abort();
  await assert.rejects(blocked, { name: 'AbortError' });
  const second = q.run({ task, reserve: 0.6 }, () => { throw Error('simulated'); });
  leave(); leave();
  await assert.rejects(second, /simulated/);
  assert.equal(q.active, 0);
  assert.equal(task.reserved, 0);
  assert.equal(q.waiting.length, 0);
});

test('independent edits overlap, same-path edits in different sessions serialize and a command waits', async () => {
  const events = [];
  const gate = Promise.withResolvers(), opened = Promise.withResolvers();
  const input_schema = { type: 'object', properties: {} };
  const tools = [{ name: 'Edit', input_schema, editsFiles: true, filePath: (input) => path.resolve(cwd, input.file), async call(input) {
    events.push(input.name);
    if (input.name === 'first') { opened.resolve(); await gate.promise; }
    return { content: 'ok' };
  } }, { name: 'Bash', input_schema, call: async () => { events.push('build'); return { content: 'ok' }; } }];
  const edit = (file, name) => ({ name: 'Edit', id: name, input: { file, name } });
  const one = agent(tools).runTools([edit('a','first'), edit('b','parallel'), { name: 'Bash', id: 'build', input: {} }]);
  await Promise.race([opened.promise, one.then(() => assert.fail('edit never started'))]);
  const two = agent(tools).runTools([edit('a','later')]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['first', 'parallel']);
  gate.resolve();
  const [r] = await Promise.all([one, two]);
  assert.deepEqual(r.results.map((t) => t.tool_use_id), ['first', 'parallel', 'build']);
  assert.deepEqual(events.slice(2).sort(), ['build','later']);
});

test('a real provider attempt charges its own goal and releases the next waiter only after settlement', async (t) => {
  const { saveGatewayLogin } = await import('../src/providers/gateway.js');
  const { streamMessage } = await import('../src/providers/api.js');
  saveGatewayLogin({ url: config.gatewayUrl, apiKey: 'test' });
  const task = new TaskRun({ limit: 0.001 });
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: config.model.id }] });
    sent++;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 500, output_tokens: 10 } });
  });
  const request = { model: config.model, effort: 'high', messages: [{ role: 'user', content: 'test' }] };
  const results = await withRun(task, 1, () => Promise.allSettled([streamMessage(config, request), streamMessage(config, request)]));
  assert.equal(sent, 1);
  assert.equal(results.filter((r) => r.reason instanceof TaskLimit).length, 1);
  assert.ok(task.spent > task.limit);
  assert.equal(task.reserved, 0);
});

test('nested workers progress even with saturated parents; background history is bounded', async () => {
  const task = TaskRun.start(config);
  const jobs = new BackgroundTasks();
  await withRun(task, 0, async () => {
    await Promise.all(Array.from({ length: 8 }, () => scheduleWorker(1, 'test', task.signal,
      () => scheduleWorker(2, 'test', task.signal, () => assert.equal(activeRun().task.id, task.id)))));
  });
  const live = jobs.start({ owner: task, run: (signal) => new Promise((r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  for (let n = 0; n < 80; n++) await jobs.start({ run: () => ({ text: 'ok' }) }).promise;
  assert.equal(jobs.list().length, 65);
  task.cancel();
  await live.promise;
  assert.equal(live.status, 'killed');
});

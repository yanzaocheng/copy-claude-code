import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-delivery-'));
Object.assign(process.env, { SEV_CONFIG_DIR: cwd, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0', SEV_TRACE: '0' });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error('offline'); };
after(() => { globalThis.fetch = realFetch; fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); });
const { TaskRun } = await import('../src/core/task-run.js');
const { BackgroundTasks } = await import('../src/core/tasks.js');
const { makeTaskTool } = await import('../src/tools/task.js');
const { Agent } = await import('../src/core/agent.js');
const { loadConfig } = await import('../src/config.js');
const { buildResponsesRequest } = await import('../src/providers/openai-responses.js');
const options = { delegate: true, images: true };
const begin = (task, text, opts = options) => task.delivery.begin(text, task, opts);
const target = { url: 'http://localhost:8001/?private=secret', steps: [{ click: '#private' }] };
const shot = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } });
const result = (issues = 0, views = ['desktop', 'mobile'], interacted = true) => ({
  content: views.map(shot), visualCheck: { views, interacted, issues },
});

test('planning adapts to workload, tools and remaining budget, not arbitrary mentions', () => {
  for (const text of ['为什么做游戏这么快？', '> 做一个游戏', '开发游戏服务端', 'Read the website', 'build a tutorial about websites', '<task-notification>做个游戏']) {
    const task = new TaskRun();
    assert.equal(begin(task, text), null);
    assert.equal(task.snapshot().delivery, undefined);
  }
  const task = new TaskRun();
  const plan = begin(task, [{ type: 'text', text: '开发 一个 原创 MOBA 游戏 你自由发挥 越好玩' }]);
  assert.match(plan, /gameplay, scene, actors/);
  assert.match(plan, /ImageGen/);
  assert.equal(begin(task, 'create a website'), null);
  assert.doesNotMatch(begin(new TaskRun(), '做一个纯代码官网，不要并行'), /ImageGen|Task assignments/);
  assert.doesNotMatch(begin(new TaskRun(), 'Build a website', {}), /ImageGen|Task assignments/);
  for (const [t, query] of [[new TaskRun(), 'fix this page'], [new TaskRun(), '做一个简单游戏'], [new TaskRun({ limit: 10, spent: 9 }), 'build a game']]) {
    assert.match(begin(t, query), /focused/);
    assert.equal(t.delivery.profile, 'focus');
  }
});

test('only returned images count, failed flows survive unrelated captures, edits invalidate evidence across handover', () => {
  const task = new TaskRun();
  begin(task, 'Make a website');
  const d = task.delivery;
  d.edited(['page.css']);
  assert.match(d.takeReminder(task), /VisualCheck/);
  d.capture(target, { ...result(), content: 'looks fine' }, 1);
  assert.match(d.gaps, /no fresh/);
  d.capture(target, result(1, ['mobile']), 1);
  d.capture({ url: 'index.html' }, result(), 1);
  assert.match(d.gaps, /flagged/);
  assert.doesNotMatch(JSON.stringify(task.snapshot()), /private|secret|iVBOR/);
  const again = new TaskRun(JSON.parse(JSON.stringify(task.snapshot()))).delivery;
  assert.match(again.gaps, /flagged/);
  again.capture(target, result(), 0);
  assert.equal(again.gaps, '');
  assert.deepEqual(again.summary(), { profile: 'site', views: ['desktop', 'mobile'], interacted: true, gaps: null });
  assert.match(again.takeReminder(task), /Inspect/);
  again.edited(['README.md']);
  assert.equal(again.gaps, '');
  again.edited(['game.js']);
  again.capture(target, result(), 0); // worker edited while CDP was capturing
  assert.match(again.gaps, /source changed/);
  assert.deepEqual(again.summary().views, []);
  assert.match(again.takeReminder(task), /Recheck/);
  again.edited(['game.js']);
  assert.equal(again.takeReminder(task), null);
  again.capture(target, result(0, ['mobile'], false), 2);
  assert.match(again.gaps, /desktop.*interaction/);
});

test('a main loop sends the pictures and inspection hint, then requests a fresh check after a fix without forced retries', async () => {
  const config = loadConfig({ cwd, flags: { model: '7bit/gpt-6.3-astra', delegation: 'off' } });
  const tools = [{ name: 'VisualCheck', input_schema: {}, call: async () => result(1) },
    { name: 'Edit', editsFiles: true, input_schema: {}, filePath: () => path.join(cwd, 'index.html'), call: async () => ({ content: 'edited' }) }];
  const notices = [];
  const agent = new Agent({ config, cwd, io: { notice: (s) => notices.push(s) }, systemPrompt: 'test', model: () => config.model, tools });
  let n = 0;
  const use = (name, input = {}) => ({ message: { role: 'assistant', content: [{ type: 'tool_use', name, input, id: `c${n}` }] }, stopReason: 'tool_use' });
  agent.callModel = async () => {
    const last = agent.messages.at(-1).content.at(-1).text;
    switch (++n) {
      case 1: assert.doesNotMatch(last, /Task assignments/); return use('VisualCheck', target);
      case 2: {
        const { input } = buildResponsesRequest({ model: 'gpt-6.3-astra', messages: agent.messages }, { gateway: true });
        assert.equal(input.find((b) => b.type === 'function_call_output').output.filter((b) => b.type === 'input_image').length, 2);
        assert.match(last, /Inspect.*flagged/);
        return use('Edit');
      }
      case 3: assert.match(last, /Recheck/); return { message: { role: 'assistant', content: [{ type: 'text', text: 'Recheck blocked.' }] }, stopReason: 'end_turn' };
      default: assert.fail('unexpected extra model request');
    }
  };
  await agent.run('Build a game');
  assert.ok(notices.some((s) => /source changed/.test(s)));
  assert.equal(n, 3);
});

test('Astra specialists adapt to the coordinator without increasing or overriding explicit worker effort', async () => {
  const config = loadConfig({ cwd, flags: { model: '7bit/gpt-6.3-astra', effort: 'max' } });
  const tool = makeTaskTool(new Map([['general-purpose', { name: 'general-purpose', tools: '*' }]]), config);
  const ctx = { cwd, task: new TaskRun(), spawnSubagent: async ({ effort }) => ({ text: effort || 'inherit', toolUses: 0, tokens: 1 }) };
  const input = { subagent_type: 'general-purpose', assignment: { role: 'actors', files: ['actors.js'] }, prompt: 'Work' };
  assert.equal((await tool.call(input, ctx)).content, 'xhigh');
  assert.equal((await tool.call({ ...input, effort: 'low' }, ctx)).content, 'low');
  config.effortOverride = 'medium';
  assert.equal((await tool.call(input, ctx)).content, 'inherit');
});

test('specialty claims coordinate parallel foreground and background assignments and release even on failure', async () => {
  const task = new TaskRun();
  const tool = makeTaskTool(new Map([['general-purpose', { name: 'general-purpose', tools: '*' }]]));
  const tasks = new BackgroundTasks();
  const { promise, resolve } = Promise.withResolvers();
  const ctx = { cwd, tasks, task, spawnSubagent: async ({ prompt }) => {
    if (prompt.includes('scene.js')) return promise;
    if (prompt.includes('fail.js')) throw Error('failed worker');
    return { text: prompt, toolUses: 1, tokens: 10 };
  } };
  const run = (file, background = false) => tool.call({ subagent_type: 'general-purpose', run_in_background: background,
    prompt: 'shared contract', description: 'work', assignment: { role: 'scene', files: [file] } }, ctx);
  await run('scene.js', true);
  await assert.rejects(run('./scene.js'), /already owns/);
  assert.match((await run('other.js')).content, /environment.*other\.js.*\n\nshared contract/);
  resolve({ text: 'done', toolUses: 1, tokens: 10 });
  await tasks.get('agent_1').promise;
  assert.equal((await run('scene.js')).content, 'done');
  await assert.rejects(run('fail.js'), /failed worker/);
  await assert.rejects(run('fail.js'), /failed worker/);
  await assert.rejects(run('*.js'), /literal file/);
});

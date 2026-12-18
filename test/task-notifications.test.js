import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-notifications-'));
const cwd = path.join(root, 'demo');
fs.mkdirSync(cwd);
Object.assign(process.env, { SEV_CONFIG_DIR: root, SEV_ONLINE: '0', SEV_PEERS: '0', SEV_TRACE: '0',
  SEV_DISABLE_TOPIC_TITLE: '1', SEV_DISABLE_AUTO_MEMORY: '1', SEV_GATEWAY_URL: 'http://127.0.0.1:1' });
const fetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('offline test'); };
after(() => { globalThis.fetch = fetch; fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
const { SessionKernel } = await import('../src/session/kernel.js');
const { TaskRun, TaskLimit } = await import('../src/core/task-run.js');
const { subscribeWorkspace, publishTaskFinish } = await import('../src/web/api.js');
const { SessionHost } = await import('../src/web/host.js');
const answer = () => ({ message: { role: 'assistant', content: [{ type: 'text', text: 'private answer' }] }, stopReason: 'end_turn' });

async function setup(t) {
  const events = [];
  const k = new SessionKernel({ cwd, holder: { width: 100, canRestart: () => false }, flags: { noMcp: true }, driven: true });
  k.on({ 'task-finished': (event) => events.push(event) });
  await k.start();
  t.after(async () => { await k.close().settled; });
  return { k, events };
}

test('interactive task sends exactly one metadata-only completion, not one per tool', async (t) => {
  const { k, events } = await setup(t);
  let n = 0;
  k.agent.callModel = async () => ++n === 1 ? { message: { role: 'assistant', content: [
    { type: 'tool_use', id: 't1', name: 'Glob', input: { pattern: '*.txt' } },
    { type: 'tool_use', id: 't2', name: 'Glob', input: { pattern: '*.js' } },
  ] }, stopReason: 'tool_use' } : answer();
  await k.runAgent('private question');
  assert.equal(n, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'completed');
  assert.equal(events[0].project, 'demo');
  assert.equal(events[0].sessionId, k.store.id);
  assert.equal(events[0].id, k.agent.lastTask.id);
  assert.doesNotMatch(JSON.stringify(events), /private|\*\.txt|\*\.js/);
  assert.deepEqual(k.liveStatus().recentFinishes, events);
  k.reportTaskEnd({ text: 'same answer' }, null, new AbortController().signal);
  assert.equal(events.length, 1);
});

test('no completion on cancellation, background wait, or restart continuation; final report notifies once', async (t) => {
  const { k, events } = await setup(t);
  const ctrl = new AbortController();
  const task = k.agent.lastTask = new TaskRun();
  const end = (result) => k.reportTaskEnd(result, null, ctrl.signal);
  task.phase = 'waiting_agent'; end({ text: 'waiting' });
  task.phase = 'completed'; end({ interrupted: true }); end({ rejected: true });
  k.restartRequest = { continueTurn: true }; end({ text: 'restarting' }); k.restartRequest = null;
  assert.equal(events.length, 0);
  k.agent.callModel = async () => answer();
  await k.runAgent('worker report', { task });
  assert.deepEqual(events.map((e) => e.id), [task.id]);
  k.agent.callModel = async () => { k.control.interrupt(); throw Object.assign(Error('stop'), { name: 'AbortError' }); };
  await k.runAgent('stop this');
  assert.equal(events.length, 1);
});

test('paused, failed, refused and unverified turns never claim success', async (t) => {
  const { k, events } = await setup(t);
  k.agent.callModel = async () => { throw new TaskLimit('budget'); };
  await k.runAgent('continue');
  k.agent.callModel = async () => { throw Error('private diagnostic'); };
  await k.runAgent('try');
  k.agent.callModel = async () => ({ ...answer(), stopReason: 'refusal' });
  await k.runAgent('refused');
  k.agent.callModel = async () => answer();
  await k.runAgent('publish the package');
  assert.deepEqual(events.map((e) => e.status), ['attention', 'failed', 'attention', 'attention']);
  assert.doesNotMatch(JSON.stringify(events), /private|diagnostic|budget/);
});

test('hosted task pushes over the shared SSE, never replays on subscription or duplicate delivery', async (t) => {
  const open = () => {
    const res = new EventEmitter();
    res.frames = [];
    res.writeHead = () => {};
    res.write = (frame) => { if (frame.startsWith('event: task-finished')) res.frames.push(JSON.parse(frame.split('data: ')[1])); };
    subscribeWorkspace(res);
    t.after(() => res.emit('close'));
    return res;
  };
  const first = open();
  publishTaskFinish({ id: 'old', at: Date.now() - 60000 });
  assert.equal(first.frames.length, 0);
  const host = new SessionHost({ onTaskFinished: publishTaskFinish });
  t.after(() => host.close());
  const session = await host.launch({ cwd, restart: { sessionId: 'test', cwd, restarts: [] } });
  session.agent.callModel = async () => answer();
  await session.runAgent('private question');
  assert.equal(first.frames.length, 1);
  const second = open();
  publishTaskFinish(first.frames[0]);
  assert.equal(second.frames.length, 0);
  assert.equal(first.frames.length, 1);
  assert.equal(session.liveStatus().recentFinishes, undefined);
  await session.runAgent('another task');
  assert.equal(first.frames.length, 2);
  assert.equal(second.frames.length, 1);
  assert.equal(first.frames[1].id, second.frames[0].id);
});

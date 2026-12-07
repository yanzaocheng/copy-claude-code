import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-agent-cfg-'));
process.env.CLAUDE_PRO_CONFIG_DIR = cfgDir;
process.env.CLAUDE_PRO_ONLINE = '0';

const { SessionControl } = await import('../src/core/session-control.js');
const { repairToolResults, INTERRUPT_MESSAGE, Agent } = await import('../src/core/agent.js');
const { remoteMethods } = await import('../src/session/page.js');

after(() => { fs.rmSync(cfgDir, { recursive: true, force: true }); });

describe('SessionControl concurrency & queue', () => {
  it('enforces single active run, aborts on interrupt, and triggers onIdle once finished', async () => {
    let idles = 0;
    const ctrl = new SessionControl({ onIdle: () => { idles++; } });
    assert.equal(ctrl.claim(), true);
    assert.equal(ctrl.claim(), false);

    let aborted = false;
    const p = ctrl.run({ claimed: true }, async (signal) => {
      await assert.rejects(() => ctrl.run({}, async () => {}), /already/);
      ctrl.enqueue({ text: 'queued-1', images: [] });
      assert.equal(ctrl.interrupt(), true);
      aborted = signal.aborted;
      assert.equal(ctrl.interrupt(), false);
    });
    await p;
    assert.equal(aborted, true);
    assert.equal(ctrl.running, false);
    assert.equal(ctrl.queue.length, 1);
    assert.equal(idles, 1);
  });
});

describe('Agent tool repair & interrupt queue preservation', () => {
  it('inserts interrupted tool_result for unfinished tool_use and drops orphan results', () => {
    const { messages, changed, recovered } = repairToolResults([
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan', content: 'x' }] },
    ]);
    assert.equal(changed, true);
    assert.deepEqual(recovered, ['tu_1']);
    const last = messages[messages.length - 1];
    assert.equal(last.role, 'user');
    assert.ok(last.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_1' && b.is_error));
    assert.ok(!last.content.some((b) => b.tool_use_id === 'orphan'));
  });

  it('does not swallow queued messages when a tool batch is interrupted', async () => {
    const queue = [{ type: 'text', text: 'urgent next' }];
    let takeCount = 0;
    const ac = new AbortController();
    const fakeTool = {
      name: 'Slow',
      description: 'slow',
      input_schema: { type: 'object', properties: {} },
      async call() {
        ac.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
    };
    const agent = new Agent({
      config: { model: { id: 'm', provider: 'test', contextWindow: 100_000 }, env: {}, compactWindow: () => 90_000, maxOutputTokens: 1000, cacheTtl: () => '5m', promptCachingDisabled: () => true },
      tools: [fakeTool],
      systemPrompt: 'sys',
      io: {
        takeQueued() { takeCount++; return queue.splice(0); },
      },
      cwd: process.cwd(),
    });
    let calls = 0;
    agent.callModel = async () => {
      if (++calls > 1) throw new Error('unexpected second model call');
      return {
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Slow', input: {} }] },
        stopReason: 'tool_use',
      };
    };
    const res = await agent.run('start', { signal: ac.signal });
    assert.equal(res.interrupted, true);
    assert.equal(takeCount, 0);
    assert.equal(queue.length, 1);
  });
});

describe('remoteMethods queue & interrupted-turn rewind', () => {
  it('supports cancel, mismatch refusal, and send-now reordering', () => {
    const log = [];
    const self = Object.assign(Object.create(remoteMethods), {
      queue: [{ text: 'first', images: [] }, { text: 'second', images: [1] }],
      isTurnRunning: () => true,
      changed: () => log.push('changed'),
      interrupt: () => log.push('interrupt'),
      control: { cancelDialogs: () => log.push('cancelDialogs') },
      sendWhatWaited: () => log.push('sendWhatWaited'),
    });
    assert.deepEqual(self.remoteQueue({ action: 'cancel', index: 1, text: 'second' }), { text: 'second', images: 1 });
    assert.throws(() => self.remoteQueue({ action: 'cancel', index: 0, text: 'wrong' }), /不在排队中/);
    self.queue.push({ text: 'third', images: [] });
    assert.deepEqual(self.remoteQueue({ action: 'send', index: 1, text: 'third' }), { sent: true });
    assert.deepEqual(self.queue.map((q) => q.text), ['third', 'first']);
    assert.ok(log.includes('interrupt'));
  });

  it('rewinds clean interrupted turns and refuses when tools, images, or task notifications exist', () => {
    const mk = (messages, files = []) => {
      let discarded = null;
      const self = Object.assign(Object.create(remoteMethods), {
        exiting: false, dialogs: [], queue: [], firstPrompt: 'old',
        isTurnRunning: () => false, modelSwitchAtPause: () => false,
        changed() {}, emit() {}, onSubmit() {},
        agent: {
          messages: messages.slice(), lastContextTokens: 5000, tokensSinceUsage: 40, userTurns: 2,
          replaceMessages(next) { this.messages = next; },
        },
        runtime: { checkpoints: { list: () => [{ id: 1, messageIndex: messages.length - 2, conversationValid: true, files }], discardFrom: (id) => { discarded = id; } } },
      });
      return { self, getDiscarded: () => discarded };
    };

    const clean = mk([
      { role: 'user', content: [{ type: 'text', text: 'typo' }] },
      { role: 'user', content: [{ type: 'text', text: INTERRUPT_MESSAGE }] },
    ]);
    assert.equal(clean.self.rewindInterruptedTurn(), true);
    assert.equal(clean.self.agent.messages.length, 0);
    assert.equal(clean.self.agent.lastContextTokens, 0);
    assert.equal(clean.getDiscarded(), 1);

    const withImg = mk([
      { role: 'user', content: [{ type: 'text', text: 'pic' }, { type: 'image', source: {} }] },
      { role: 'user', content: [{ type: 'text', text: INTERRUPT_MESSAGE }] },
    ]);
    assert.equal(withImg.self.rewindInterruptedTurn(), false);

    const withFiles = mk([
      { role: 'user', content: [{ type: 'text', text: 'edit' }] },
      { role: 'user', content: [{ type: 'text', text: INTERRUPT_MESSAGE }] },
    ], [{ path: 'x.js' }]);
    assert.equal(withFiles.self.rewindInterruptedTurn(), false);
  });
});

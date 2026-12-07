import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointStore, rewind } from '../src/core/checkpoints.js';

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-ckpt-work-'));
const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-ckpt-snap-'));

after(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(snapDir, { recursive: true, force: true });
});

describe('CheckpointStore & rewind', () => {
  it('restores modified files, deletes newly created files, and rewinds conversation', () => {
    const existing = path.join(workDir, 'a.txt');
    const created = path.join(workDir, 'new.txt');
    fs.writeFileSync(existing, 'v1');

    const store = new CheckpointStore(snapDir);
    const e1 = store.beginTurn({ label: 'edit files', messageIndex: 2 });
    store.track(existing);
    fs.writeFileSync(existing, 'v2');
    store.track(created);
    fs.writeFileSync(created, 'hello');

    let replacedWith = null;
    const agent = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'text', text: 'edit files' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      ],
      fileState: new Map([[existing, 123]]),
      todos: [{ content: 'todo', status: 'pending' }],
      lastContextTokens: 999,
      tokensSinceUsage: 50,
      replaceMessages(next) { this.messages = next; replacedWith = next; },
    };

    const res = rewind(agent, store, e1.id, 'both');
    assert.equal(fs.readFileSync(existing, 'utf8'), 'v1');
    assert.equal(fs.existsSync(created), false);
    assert.equal(res.conversation, true);
    assert.equal(res.prompt, 'edit files');
    assert.equal(replacedWith.length, 2);
    assert.equal(agent.fileState.size, 0);
    assert.equal(agent.todos.length, 0);
    assert.equal(store.list().length, 0);
  });

  it('refuses conversation rewind after compaction while still allowing code restore', () => {
    const f = path.join(workDir, 'b.txt');
    fs.writeFileSync(f, 'orig');
    const store = new CheckpointStore(path.join(snapDir, 's2'));
    const e1 = store.beginTurn({ label: 'change b', messageIndex: 0 });
    store.track(f);
    fs.writeFileSync(f, 'mutated');
    store.markConversationStale();

    const pushed = [];
    const agent = {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'summary' }] }],
      fileState: new Map([[f, 1]]),
      pushMessage(m) { pushed.push(m); },
    };
    assert.throws(() => rewind(agent, store, e1.id, 'both'), /compacted/);
    const res = rewind(agent, store, e1.id, 'code');
    assert.equal(fs.readFileSync(f, 'utf8'), 'orig');
    assert.equal(res.conversation, false);
    assert.equal(pushed.length, 1);
  });
});

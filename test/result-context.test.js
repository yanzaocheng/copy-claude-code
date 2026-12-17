import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-results-'));
Object.assign(process.env, { SEV_CONFIG_DIR: cwd, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0' });
globalThis.fetch = () => { throw new Error('offline test'); };
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
const { resultForContext } = await import('../src/core/result-context.js');
const { Agent, estimateTokens, persistLargeOutput, clearOldToolResults } = await import('../src/core/agent.js');
const { ReadTool, checkFreshness } = await import('../src/tools/files.js');
const { rebuildFileState } = await import('../src/core/filestate.js');

const text = 'file.js:123:result\n'.repeat(1100);
const pair = (name, id, content, input = {}) => [
  { role: 'assistant', content: [{ type: 'tool_use', name, id, input }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
];
const agentWithRoom = (room) => new Agent({ cwd, io: {}, tools: [], config: { compactWindow: () => room } });

test('the newest complete, equal result wins, never a reference, hash, argument match or stale session', () => {
  for (const name of ['Grep', 'Glob']) {
    const messages = [...pair(name, 'first', text), ...pair(name, 'second', text)];
    for (let i = 0; i < 8; i++) messages.push(...pair('Other', `call_${i}`, 'small'));
    messages[0].responses = { toJSON() { throw new Error('history was serialized'); } };
    for (const m of messages) { Object.freeze(m.content[0]); Object.freeze(m.content); Object.freeze(m); }
    const repeat = (content, input = {}) => resultForContext(messages, name, input, content);
    const ref = repeat(text, { pattern: 'different query' });
    assert.match(ref, /Unchanged:.*second.*force: true/);
    assert.equal(repeat(text, { force: true }), null);
    assert.equal(repeat(`${text.slice(0, 9000)}X${text.slice(9001)}`), null);
    assert.equal(resultForContext([], name, {}, text), null);
    messages.push(...pair(name, 'notice', ref));
    assert.equal(repeat(text), ref);
    messages.splice(0, 4);
    assert.equal(repeat(text), null);
    messages.push(...pair(name, 'again', text));
    assert.match(repeat(text), /again/);
    const cleared = clearOldToolResults(messages, { keep: 0, atLeast: 0 });
    assert.equal(resultForContext(cleared.messages, name, {}, text), null);
    assert.match(repeat(text), /again/);
  }
});

test('no reference to errors, orphaned or ambiguous IDs, previews, tiny or non-text results or other tools', () => {
  const [call, result] = pair('Grep', 'used', text);
  const check = (messages) => assert.equal(resultForContext(messages, 'Grep', {}, text), null);
  check([result]);
  check([call, { role: 'user', content: text }, result]);
  check([{ ...call, content: [...call.content, ...call.content] }, result]);
  check([{ ...call, content: [{ ...call.content[0], id: 'another' }] }, result]);
  check([call, { ...result, content: [{ ...result.content[0], is_error: true }] }]);
  check([...pair('Bash', 'used', text), ...pair('Grep', 'used', 'different')]);
  check([...pair('Bash', 'used', 'different'), call, result]);
  for (const value of ['small', '<persisted-output>\n' + text, '[Old tool result content cleared]' + text,
    [{ type: 'text', text }, { type: 'image' }], text + '\n\n<system-reminder>PostToolUse hook:\nblocked</system-reminder>']) {
    assert.equal(resultForContext(pair('Grep', 'old', value), 'Grep', {}, value), null);
  }
  const budget = { room: 12, maxChars: 50, persist: () => assert.fail('critical result was hidden') };
  for (const flag of [{ isError: true }, { stopTurn: true }]) {
    assert.equal(resultForContext([call, result], 'Grep', {}, text, { ...budget, ...flag }), null);
  }
  assert.equal(resultForContext([], 'AskUserQuestion', {}, text, budget), null);
  for (const name of ['Bash', 'Write', 'Task', 'Browser']) assert.equal(resultForContext(pair(name, 'id', text), name, {}, text), null);
});

test('budget uses effective token room, preserves the original on disk, and deduplicates before spilling', () => {
  const agent = agentWithRoom(12_000);
  agent.lastContextTokens = 1000;
  const wide = '测'.repeat(text.length);
  let saves = 0;
  const show = (content, options, input = {}, messages = []) => resultForContext(messages, 'Grep', input, content, {
    room: agent.contextRoom(), maxChars: 100_000,
    persist: (original) => persistLargeOutput(cwd, `file_${++saves}`, original), ...options,
  });
  assert.equal(show(text), null);
  assert.ok(agent.takeContext('x'.repeat(12_000)).ok);
  assert.equal(show(text), null);
  const saved = show(wide);
  assert.match(saved, /Read with offset\/limit.*Grep/);
  const file = /Full output saved to: ([^\n]+)/.exec(saved)[1];
  assert.ok(file.startsWith(cwd));
  assert.equal(fs.readFileSync(file, 'utf8'), wide);
  const prior = pair('Grep', 'original', wide);
  assert.match(show(wide, {}, {}, prior), /original/);
  assert.equal(saves, 1);
  assert.match(show(wide, {}, { force: true }, prior), /Full output saved/);
  assert.match(show(text, { maxChars: 18_000 }), /Full output saved/);
  const tiny = show(wide, { room: 180 });
  assert.ok(estimateTokens(tiny) < 180);
  assert.match(tiny, /Full output saved to: .*file_4\.txt/);
  assert.doesNotMatch(tiny, /Preview/);
  assert.equal(show(tiny, { room: 10 }), null);
  assert.equal(saves, 4);
  const failed = show(text, { room: 80, persist: () => `${text}\n\n[Output truncated: 20KB total; it could not be saved to a file.]` });
  assert.match(failed, /^\[Output truncated: .*could not be saved/);
});

test('search paging and timeout warnings survive references and budget previews', () => {
  const notes = '\n\n(Showing 1000 of 5000 results. Use offset/head_limit to page, or narrow the search.)\n\n(The search was stopped after 30 s without finishing, so there may be more matches than these.)';
  const original = text + notes;
  const prior = pair('Grep', 'earlier', original);
  const repeat = resultForContext(prior, 'Grep', {}, original);
  assert.match(repeat, /^Unchanged:/);
  assert.ok(repeat.endsWith(notes));
  const saved = resultForContext([], 'Grep', {}, original, { room: 200, persist: () => 'saved to file' });
  assert.equal(saved, 'saved to file' + notes);
});

test('a previously saved command log keeps its original path and exit status without another save', () => {
  for (const [name, note] of [
    ['Bash', 'Output was 80000 characters and has been truncated. The full output is saved at log.txt; use Read with offset/limit or Grep on that file to see the rest.'],
    ['BashOutput', 'The new output was 60000 characters and has been truncated. All of it is saved at log.txt; use Read with offset/limit or Grep on that file to see the rest.'],
    ['BashOutput', 'The new output was 60000 characters and has been truncated. Shell log: log.txt; use Read with offset/limit or Grep on that file to see the rest.'],
    ['BashOutput', 'The new output was 60000 characters and has been truncated. Saved at log.txt; use Read with offset/limit or Grep on that file to see the rest.'],
    ['REPL', 'The output was 90000 characters and has been cut; all of it is in log.txt. Print less: a count, the first rows, a summary.'],
  ]) {
    const log = `${text}\n\n(${note})`;
    const wrap = (s) => name === 'BashOutput' ? `<status>done</status>\n<exit_code>1</exit_code>\n<output>\n${s}\n</output>` : s;
    const out = resultForContext([], name, {}, wrap(log), { room: 300, persist: () => assert.fail('second save') });
    assert.equal(out, wrap(`(${note})`));
  }
});

test('Read reserves only visible text, verifies actual bytes, and never grants Write on a refusal', async () => {
  const file = path.join(cwd, 'read.txt');
  const agent = agentWithRoom(10_000);
  const ctx = agent.makeCtx();
  const input = { file_path: file };
  const read = (opts) => ReadTool.call({ ...input, ...opts }, ctx);
  fs.writeFileSync(file, text);
  const { content } = await read();
  assert.equal(agent.heldTokens, estimateTokens(content));
  assert.equal(checkFreshness(file, ctx, { full: true }), null);
  agent.messages.push(...pair('Read', 'visible', content, { file_path: 'read.txt' }));
  const before = agent.heldTokens;
  const repeated = await read({ allow_large: true });
  assert.match(repeated.content, /Unchanged:.*visible/);
  assert.equal(agent.heldTokens, before + estimateTokens(repeated.content));
  ctx.fileState.clear();
  const noRoom = await read({ force: true });
  assert.equal(noRoom.isError, true);
  assert.match(noRoom.content, /context left.*offset and limit/);
  assert.match(checkFreshness(file, ctx, { full: true }), /not been read/);
  agent.heldTokens = 0;
  assert.equal((await read({ force: true })).content, content);
  agent.heldTokens = 0;
  fs.writeFileSync(file, text.replace('result', 'change'));
  assert.match((await read()).content, /change/);
  fs.writeFileSync(file, text);
  agent.heldTokens = 0;
  agent.messages.length = 0;
  assert.equal((await read()).content, content);
});

test('a repeated partial Read still forbids whole Write, including after restoration; clipped lines never qualify', async () => {
  const file = path.join(cwd, 'partial.txt');
  const input = { file_path: file, limit: 1000 };
  const agent = agentWithRoom(100_000);
  const ctx = agent.makeCtx();
  fs.writeFileSync(file, text);
  const { content } = await ReadTool.call(input, ctx);
  agent.messages.push(...pair('Read', 'range', content, input));
  const repeated = await ReadTool.call(input, ctx);
  assert.match(repeated.content, /^Unchanged:.*range[\s\S]+File has 1100 lines total/);
  assert.match(checkFreshness(file, ctx, { full: true }), /Only part/);
  agent.messages.push(...pair('Read', 'repeat', repeated.content, input));
  const restored = rebuildFileState(agent.messages, agent.messages.map(() => Date.now()), cwd);
  assert.equal(restored.get(file).partial, true);
  fs.writeFileSync(file, 'x'.repeat(22_000));
  const clipped = await ReadTool.call(input, ctx);
  agent.messages.push(...pair('Read', 'clipped', clipped.content, input));
  assert.match((await ReadTool.call(input, ctx)).content, /line truncated/);
  assert.equal(ctx.fileState.get(file).partial, true);
});

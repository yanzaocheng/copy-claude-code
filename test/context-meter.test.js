import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-meter-'));
Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: cwd, CLAUDE_PRO_GATEWAY_URL: 'http://127.0.0.1:1', CLAUDE_PRO_ONLINE: '0' });
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
const { messageTokens, estimateTokens } = await import('../src/core/context-meter.js');
const { Agent, normalizeMessages, repairToolResults } = await import('../src/core/agent.js');
const { executionNote } = await import('../src/core/compaction.js');
const { loadConfig } = await import('../src/config.js');
const { createRuntime } = await import('../src/core/runtime.js');

test('incremental estimates equal full estimates on changed, repaired, mixed and rewound history', () => {
  const text = { type: 'text', text: '中文\n\\\"a😄'.repeat(1000) };
  const result = { type: 'tool_result', tool_use_id: 'call', content: 'a'.repeat(40_000) };
  const tool = { type: 'tool_use', name: 'Bash', id: 'call', input: { command: 'echo example' } };
  const history = [{ role: 'user', content: [text, { type: 'image', source: { data: 'xx' } }] },
    { role: 'assistant', content: [tool], responses: { scope: 'abc', output: [{ type: 'reasoning', encrypted_content: 'omit' }] } },
    { role: 'user', content: [result] }];
  const check = () => {
    const { messages } = repairToolResults(normalizeMessages(history));
    assert.equal(messageTokens(messages), estimateTokens(messages));
  };
  check(); check();
  result.content = '内容变动'; result.is_error = true; text.text = 'other'; tool.input.command = 'new input'; check();
  result.content = [{ type: 'image', source: { data: 'a' } }, { type: 'text', text: 'new' }]; check();
  result.content[1].text += 'abcd'; check(); history.pop(); check(); history.length = 0; check();
});

test('compaction preserves bounded execution facts without copying tool bodies or requests', async () => {
  const config = loadConfig({ cwd });
  const a = new Agent({ cwd, config, model: () => config.model, tools: [], io: {}, systemPrompt: 'test', tasks: { running: () => [{ id: 'agent_123' }] } });
  a.messages = [{ role: 'user', content: 'goal' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'abc', name: 'Bash', input: { command: 'secret-command' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'abc', is_error: true, content: 'secret-content' }] }];
  a.requestSummary = async () => ({ message: { content: [{ type: 'text', text: '<summary>work</summary>' }] }, stopReason: 'end_turn' });
  await a.compact({ auto: true });
  const text = a.messages[0].content[0].text;
  assert.match(text, /Bash: reported error/); assert.match(text, /agent_123/);
  assert.doesNotMatch(text, /secret-command|secret-content/);
  assert.equal(executionNote([], []), '');
});

test('large repeated reads require a matching visible result; force, changes and compaction still return the file', async () => {
  const { ReadTool } = await import('../src/tools/files.js');
  const file = path.join(cwd, 'sample.txt');
  const input = { file_path: file };
  const ctx = { cwd, fileState: new Map(), agent: { messages: [] } };
  fs.writeFileSync(file, 'line of data\n'.repeat(2000));
  const { content } = await ReadTool.call(input, ctx);
  ctx.agent.messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'Read', id: 'one', input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'one', content }] });
  assert.match((await ReadTool.call(input, ctx)).content, /^Unchanged:/);
  assert.equal((await ReadTool.call({ ...input, force: true }, ctx)).content, content);
  fs.appendFileSync(file, 'extra');
  assert.match((await ReadTool.call(input, ctx)).content, /extra/);
  ctx.agent.messages.length = 0;
  fs.writeFileSync(file, 'line of data\n'.repeat(2000));
  assert.equal((await ReadTool.call(input, ctx)).content, content);
});

test('failed commands surface diagnostics hidden in the middle of long output', async () => {
  const { truncateOutput } = await import('../src/tools/bash.js');
  const text = 'a\n'.repeat(1000) + 'demo.ts:42 error TS1001\n' + 'z\n'.repeat(1000);
  assert.doesNotMatch(truncateOutput(text, 800), /TS1001/);
  assert.match(truncateOutput(text, 800, true), /demo.ts:42 error TS1001/);
});

test('a failed async resume keeps the old claim; a later switch supersedes an unfinished load', async () => {
  const runtime = await createRuntime({ cwd, flags: { noMcp: true }, io: {}, sessionId: 'original' });
  try {
    await assert.rejects(runtime.useSession('one', async () => { throw new Error('bad load'); }), /bad load/);
    const work = Promise.withResolvers();
    const stale = runtime.useSession('two', () => work.promise);
    runtime.useSession('three');
    work.resolve({});
    await assert.rejects(stale, /cancelled/);
  } finally { runtime.releaseSession(); runtime.mcp.close(); }
});

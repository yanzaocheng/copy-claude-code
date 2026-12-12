import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('print mode saves the prompt, executes a tool batch, then resumes the same transcript', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-print-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const base = 'http://127.0.0.1:1', id = 'gpt-6.3-astra';
  Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: path.join(root, 'config'), CLAUDE_PRO_GATEWAY_URL: base,
    CLAUDE_PRO_ONLINE: '0', CLAUDE_PRO_MAX_RETRIES: '0' });
  const { saveGatewayLogin } = await import('../src/providers/gateway.js');
  const { runPrint } = await import('../src/ui/print.js');
  const { SessionStore } = await import('../src/core/session.js');
  saveGatewayLogin({ url: base, apiKey: 'test' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === base + '/v1/models') return Response.json({ data: [{ id, max_input_tokens: 922000, supported_reasoning_levels: ['low','xhigh','max'] }] });
    assert.equal(url, base + '/v1/responses');
    requests.push(JSON.parse(init.body));
    const output = requests.length === 1 ? ['one', 'two'].map((s, i) => ({ type: 'function_call', name: 'Write', call_id: 'c' + i,
      arguments: JSON.stringify({ file_path: path.join(cwd, s + '.txt'), content: s }) }))
      : [{ type: 'message', phase: 'final_answer', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }];
    return Response.json({ model: id, status: 'completed', output, usage: { input_tokens: 120, output_tokens: 23 } });
  });
  const flags = { model: '7bit/' + id, effort: 'xhigh', noMcp: true, outputFormat: 'json' };
  async function run(options) {
    let output = '';
    const code = await runPrint({ prompt: 'test', cwd, flags: { ...flags, ...options }, stdout: { write(s) { output += s; } } });
    assert.equal(code, 0, output);
    assert.equal(JSON.parse(output).result, 'OK');
  }
  await run();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id), ['c0','c1']);
  for (const f of ['one','two']) assert.equal(fs.readFileSync(path.join(cwd, f + '.txt'), 'utf8'), f);
  const [row] = await SessionStore.listAsync(cwd);
  const restored = await SessionStore.loadAsync(row.file);
  assert.ok(restored.promptCode);
  assert.equal(restored.messages.length, 4);
  assert.equal(restored.messages[2].content.filter((i) => i.type === 'tool_result').length, 2);
  await run({ resumeFile: row.file, resumeId: row.id });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].input.at(-2).phase, 'final_answer');
  assert.equal((await SessionStore.loadAsync(row.file)).messages.length, 6);
});

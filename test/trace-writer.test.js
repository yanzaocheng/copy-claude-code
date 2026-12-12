import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-trace-'));
const url = 'http://127.0.0.1:1';
Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: root, CLAUDE_PRO_GATEWAY_URL: url, CLAUDE_PRO_ONLINE: '0' });
fs.writeFileSync(path.join(root, 'gateway.json'), JSON.stringify({ url, apiKey: 'test' }));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const moduleUrl = new URL('../src/core/trace.js', import.meta.url).href;
const { RuntimeTrace } = await import(moduleUrl);

function read(file) {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.endsWith('\n'));
  return text.slice(0, -1).split('\n').map((line) => JSON.parse(line));
}

test('a burst does no synchronous disk work and shares a single batch and flush', async (t) => {
  const trace = new RuntimeTrace({ cwd: root, sessionId: 'burst' });
  assert.ok(trace.file.startsWith(path.join(root, 'projects') + path.sep));
  const sync = ['statSync', 'mkdirSync', 'appendFileSync'].map((name) => t.mock.method(fs, name));
  const send = t.mock.method(Worker.prototype, 'postMessage');
  for (let i = 0; i < 1000; i++) trace.append('sample', { i });
  for (const fn of sync) assert.equal(fn.mock.callCount(), 0);
  assert.equal(fs.existsSync(trace.file), false);
  assert.equal(trace.summary().recent_events, 200);
  assert.equal(trace.recent(1)[0].i, 999);
  await Promise.all([trace.flush(), trace.flush()]);
  await trace.flush();
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(read(trace.file).map((r) => r.i), Array.from({ length: 1000 }, (_, i) => i));
});

test('stats and structural events are immediate; no prompt, arguments, output or error body on disk', async () => {
  const trace = new RuntimeTrace({ dir: root, sessionId: 'privacy' });
  const secret = 'trace-private-content';
  const turnId = trace.turnStart({ content: [{ type: 'text', text: secret }] });
  const req = trace.requestStart({ turnId, model: 'test' });
  trace.requestEvent(req, { type: 'retry' });
  trace.requestEnd(req, { usage: { input_tokens: 8, output_tokens: 2, cache_read_input_tokens: 5 }, cost: 0.001 });
  const tool = trace.toolStart({ turnId, name: 'Example', input: { text: secret, nested: { value: secret } } });
  trace.toolEnd(tool, { ok: true, output: secret });
  trace.compact({ turnId, error: new Error(secret) });
  const end = trace.turnEnd({ turnId });
  assert.equal(trace.recent(1)[0], end);
  assert.equal(end.tool_calls[0].output_chars, secret.length);
  const stats = trace.summary();
  assert.equal(stats.requests, 1);
  assert.equal(stats.cache_hit_rate, 1);
  assert.equal(stats.compaction_failures, 1);
  assert.equal(stats.tools[0].success_rate, 1);
  await trace.flush();
  const records = read(trace.file);
  assert.deepEqual(records, JSON.parse(JSON.stringify(trace.recent())));
  assert.equal(records[0].schema_version, 1);
  assert.equal(records[2].retry_count, 1);
  assert.equal(records[2].cost_usd, 0.001);
  assert.deepEqual(records[3].input.fields.text, { type: 'string', chars: secret.length });
  assert.ok(!JSON.stringify(records).includes(secret));
});

test('session switches snapshot paths and values; overlapping flushes and runtimes keep file order', async () => {
  const trace = new RuntimeTrace({ dir: root });
  trace.append('memory-only');
  assert.equal(trace.file, null);
  const a = trace.setSessionId('a');
  const first = trace.append('one', { nested: { count: 1 } });
  first.nested.count = 99;
  const writing = trace.flush();
  const b = trace.setSessionId('b');
  assert.equal(trace.recent().length, 0);
  trace.append('two');
  const other = new RuntimeTrace({ file: a, sessionId: 'explicit' });
  other.append('three');
  assert.equal(other.setSessionId('also-explicit'), a);
  other.append('four');
  trace.setSessionId('a');
  trace.append('five');
  trace.setSessionId('');
  trace.append('not-on-disk');
  await Promise.all([writing, trace.flush()]);
  assert.deepEqual(read(a).map((e) => [e.type, e.session_id]), [
    ['one', 'a'], ['three', 'explicit'], ['four', 'also-explicit'], ['five', 'a'],
  ]);
  assert.equal(read(a)[0].nested.count, 1);
  assert.deepEqual(read(b).map((e) => e.type), ['two']);
  const disabled = new RuntimeTrace({ dir: root, sessionId: 'off', enabled: false });
  assert.equal(disabled.append('ignored'), null);
  await disabled.flush();
  assert.equal(disabled.file, null);
  assert.equal(fs.existsSync(path.join(root, 'off.jsonl')), false);
});

test('rotation counts UTF-8 bytes and keeps the crossing record before the split, including mid-batch', async () => {
  const trace = new RuntimeTrace({ dir: root, sessionId: 'rotate', maxBytes: 100_000 });
  const old = `${trace.file}.1`;
  fs.writeFileSync(old, 'previous backup\n');
  fs.writeFileSync(trace.file, JSON.stringify({ type: 'seed', pad: 'x'.repeat(85_000) }) + '\n');
  trace.append('crossing', { pad: '界'.repeat(6000) });
  trace.append('new');
  await trace.flush();
  assert.deepEqual(read(old).map((e) => e.type), ['seed', 'crossing']);
  assert.deepEqual(read(trace.file).map((e) => e.type), ['new']);
  trace.append('big', { pad: 'x'.repeat(100_000) });
  await trace.flush();
  assert.deepEqual(read(trace.file).map((e) => e.type), ['new', 'big']);
  trace.rotateIfNeeded();
  trace.append('last');
  await trace.flush();
  assert.deepEqual(read(old).map((e) => e.type), ['new', 'big']);
  assert.deepEqual(read(trace.file).map((e) => e.type), ['last']);
});

test('bad records and paths cannot poison another file or a later batch', async () => {
  const dir = path.join(root, 'blocked');
  fs.writeFileSync(dir, 'not a directory');
  const bad = new RuntimeTrace({ dir, sessionId: 'retry' });
  const good = new RuntimeTrace({ dir: root, sessionId: 'healthy' });
  bad.append('failed');
  good.append('unserializable', { n: 1n });
  good.append('ok');
  await Promise.all([bad.flush(), good.flush()]);
  assert.deepEqual(read(good.file).map((e) => e.type), ['ok']);
  fs.unlinkSync(dir);
  bad.append('recovered');
  await bad.flush();
  assert.deepEqual(read(bad.file).map((e) => e.type), ['recovered']);
});

test('count and byte limits include in-flight work and release capacity after a flush', async () => {
  const trace = new RuntimeTrace({ dir: root, sessionId: 'bounded' });
  for (let i = 0; i < 18_000; i++) {
    if (i === 8000) void trace.flush();
    trace.append('sample', { i });
  }
  assert.equal(trace.recent(1)[0].i, 17_999);
  await trace.flush();
  const rows = read(trace.file);
  assert.equal(rows.length, 16_384);
  assert.equal(rows.at(-1).i, 16_383);
  trace.setSessionId('byte-limit');
  const pad = '界'.repeat(750_000);
  trace.append('fits', { pad });
  void trace.flush();
  trace.append('too-much', { pad });
  trace.append('small');
  await trace.flush();
  assert.deepEqual(read(trace.file).map((e) => e.type), ['fits', 'small']);
});

for (const mode of ['natural', 'immediate', 'in-flight']) {
  test(`exit drains the final batch exactly once: ${mode}`, () => {
    const file = path.join(root, `child-${mode}.jsonl`);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { RuntimeTrace } from ${JSON.stringify(moduleUrl)};
      const trace = new RuntimeTrace({ file: ${JSON.stringify(file)} });
      trace.append('first');
      ${mode === 'in-flight' ? 'void trace.flush();' : ''}
      trace.append('tail');
      ${mode === 'natural' ? '' : 'process.exit(75);'}
    `], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    assert.ifError(child.error);
    assert.equal(child.status, mode === 'natural' ? 0 : 75, child.stderr);
    assert.deepEqual(read(file).map((e) => e.type), ['first', 'tail']);
  });
}

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-diff-'));
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
const config = process.env.CLAUDE_PRO_CONFIG_DIR = path.join(cwd, 'config');
const url = process.env.CLAUDE_PRO_GATEWAY_URL = 'http://127.0.0.1:1';
fs.mkdirSync(config);
fs.writeFileSync(path.join(config, 'gateway.json'), JSON.stringify({ url, apiKey: 'test' }));

const { diffLines, splitLines, makeHunks, countChanges, previewFile } = await import('../src/utils/diff.js');
const { EditTool, MultiEditTool, WriteTool, ReadTool, hashOf } = await import('../src/tools/files.js');
const { ApplyPatchTool } = await import('../src/tools/patch.js');
const { CheckpointStore } = await import('../src/core/checkpoints.js');
const { renderToolResult } = await import('../src/ui/render.js');
const context = () => ({ cwd, fileState: new Map() });
const large = Array.from({ length: 12000 }, (_, i) => `line ${i + 1}\n`).join('');

function reference(file, before, after) {
  const ops = diffLines(splitLines(before), splitLines(after));
  return { kind: 'diff', path: file, hunks: makeHunks(ops), ...countChanges(ops) };
}

test('small previews stay synchronous, with the same create and diff UI, without worker traffic', async (t) => {
  const send = t.mock.method(Worker.prototype, 'postMessage');
  const ctx = context();
  const file = path.join(cwd, 'small');
  const before = 'one\r\ntwo\r\n';
  const after = '1\n2\n';
  const input = { file_path: file, content: before };
  const expected = { kind: 'create', path: file, lines: ['one', 'two'] };
  assert.deepEqual(WriteTool.preview(input, ctx), expected);
  assert.deepEqual((await WriteTool.call(input, ctx)).display, { summary: 'Wrote 2 lines to small', preview: expected });
  const edit = { file_path: file, old_string: before, new_string: after };
  const diff = reference(file, before, after);
  assert.deepEqual(EditTool.preview(edit, ctx), diff);
  assert.deepEqual((await EditTool.call(edit, ctx)).display, { summary: 'Updated with 2 additions and 2 removals', preview: diff });
  assert.equal(fs.readFileSync(file, 'utf8'), '1\r\n2\r\n');
  assert.equal(send.mock.callCount(), 0);
});

test('large previews yield, reuse one worker, bound pending work and keep responses in order', async (t) => {
  const send = t.mock.method(Worker.prototype, 'postMessage');
  const jobs = Array.from({ length: 6 }, (_, i) => ({
    file: `f${i}`, before: large, after: large.replace('line 9000\n', `changed ${i}\nextra\n`),
  }));
  const pending = jobs.map(previewFile);
  assert.equal(send.mock.callCount(), 4);
  assert.equal(new Set(send.mock.calls.map((c) => c.this)).size, 1);
  const first = await Promise.race([pending[0], new Promise((resolve) => setImmediate(() => resolve('yielded')))]);
  assert.equal(first, 'yielded');
  const results = await Promise.all(pending);
  for (const [i, { file, before, after }] of jobs.entries()) {
    assert.deepEqual(results[i], i < 4 ? reference(file, before, after) : null);
  }
});

test('Write commits UTF-16 BOM/CRLF and file state before awaiting; a later user edit survives', async () => {
  const ctx = context();
  const file = path.join(cwd, 'write');
  const encode = (s) => Buffer.from('\uFEFF' + s.replaceAll('\n', '\r\n'), 'utf16le');
  fs.writeFileSync(file, encode(large));
  await ReadTool.call({ file_path: file, limit: 1 }, ctx);
  const content = large.replace('line 6000\n', '中文\n');
  const input = { file_path: file, content };
  assert.match((await WriteTool.call(input, ctx)).content, /Only part/);
  await ReadTool.call({ file_path: file, allow_large: true }, ctx);
  const writing = WriteTool.call(input, ctx);
  assert.deepEqual(fs.readFileSync(file), encode(content));
  assert.equal(ctx.fileState.get(file).hash, hashOf(encode(content)));
  fs.writeFileSync(file, 'external change');
  const later = new Date(Date.now() + 10000);
  fs.utimesSync(file, later, later);
  const result = await writing;
  assert.deepEqual(result.display.preview, reference(file, large, content));
  assert.equal(fs.readFileSync(file, 'utf8'), 'external change');
  assert.match((await WriteTool.call(input, ctx)).content, /modified/);
});

test('Edit preserves partial state; MultiEdit uses absolute ranges even across very distant changes', async () => {
  const ctx = context();
  const file = path.join(cwd, 'edit');
  fs.writeFileSync(file, large);
  const edit = { file_path: file, old_string: 'line 8000\n', new_string: 'new\n' };
  assert.ok((await EditTool.call({ ...edit, replace_all: true }, ctx)).isError);
  const first = EditTool.call(edit, ctx);
  assert.equal(ctx.fileState.get(file).partial, true);
  assert.match((await first).content, /line 8000.*had not been read/);
  const input = { file_path: file, edits: [
    { old_string: 'line 2\n', new_string: 'a\nb\n' },
    { old_string: 'line 9000\n', new_string: '' },
    { old_string: 'line 12000\n', new_string: 'last\n' },
  ] };
  const result = await MultiEditTool.call(input, ctx);
  assert.match(result.content, /lines 2-3, text removed at line 9001 and line 12000/);
  assert.equal(result.display.summary, 'Updated with 3 additions and 3 removals');
  assert.equal(result.display.preview.hunks.length, 3);
  assert.equal(ctx.fileState.get(file).partial, true);
});

test('patch paths only parse; all cached targets are rechecked, then written before preview and rewindable', async () => {
  const ctx = { ...context(), checkpoints: new CheckpointStore(path.join(cwd, 'snapshots')) };
  const entry = ctx.checkpoints.beginTurn({ label: 'patch', messageIndex: 0 });
  const input = { patch: '*** Begin Patch\n*** Update File: old\n@@\n-line 70\n+new\n*** Add File: added\n+hello\n*** Delete File: gone\n*** End Patch' };
  const [old, added, gone] = ['old', 'added', 'gone'].map((name) => path.join(cwd, name));
  assert.deepEqual(ApplyPatchTool.filePaths(input, ctx), [old, added, gone]);
  assert.throws(() => ApplyPatchTool.filePaths({ patch: 'invalid' }, ctx), /Expected/);
  assert.equal(ctx.fileState.size, 0);
  assert.equal(entry.files.length, 0);
  fs.writeFileSync(old, large);
  fs.writeFileSync(gone, 'text\n');
  await ReadTool.call({ file_path: gone }, ctx);
  assert.equal(ApplyPatchTool.validate(input, ctx), null);
  assert.deepEqual(ApplyPatchTool.filePaths(input, ctx), [old, added, gone]);
  fs.writeFileSync(gone, 'user\n');
  assert.match((await ApplyPatchTool.call(input, ctx)).content, /No file operations completed/);
  assert.equal(fs.readFileSync(old, 'utf8'), large);
  assert.equal(fs.existsSync(added), false);
  assert.equal(entry.files.length, 0);
  await ReadTool.call({ file_path: gone }, ctx);
  assert.equal(ApplyPatchTool.validate(input, ctx), null);
  const writing = ApplyPatchTool.call(input, ctx);
  assert.equal(fs.existsSync(gone), false);
  assert.equal(fs.readFileSync(added, 'utf8'), 'hello\n');
  assert.equal(ctx.fileState.get(old).partial, true);
  const result = await writing;
  assert.deepEqual(result.display.previews.map((p) => p.kind), ['diff', 'create', 'diff']);
  assert.equal(result.display.previews[2].removed, 1);
  assert.equal(ctx.checkpoints.restoreCode(entry.id).skipped.length, 0);
  assert.equal(fs.readFileSync(old, 'utf8'), large);
  assert.equal(fs.existsSync(added), false);
  assert.equal(fs.readFileSync(gone, 'utf8'), 'user\n');
});

test('oversized or inexact results never block writes or claim fake counts, ranges or no changes', async () => {
  const ctx = context();
  const file = path.join(cwd, 'rewrite');
  const old = 'A\n'.repeat(2000);
  fs.writeFileSync(file, old);
  const result = await MultiEditTool.call({ file_path: file, edits: [{ old_string: old, new_string: 'B\n'.repeat(2000) }] }, ctx);
  assert.equal(result.isError, undefined);
  assert.match(result.content, /diff preview omitted/);
  assert.equal(result.display.preview, null);
  assert.match(renderToolResult({ tool: MultiEditTool, result }, { cwd }).join(''), /preview omitted/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'B\n'.repeat(2000));
  assert.equal(await previewFile({ file, before: '', after: 'x'.repeat(300000) }), null);
  assert.equal(await previewFile({ file, before: '\n'.repeat(400000), after: 'a' }), null);
  const patch = { patch: `*** Begin Patch\n*** Add File: many\n${'+x\n'.repeat(5000)}*** Add File: few\n+y\n*** End Patch` };
  const mixed = await ApplyPatchTool.call(patch, ctx);
  assert.match(mixed.display.summary, /1 preview omitted/);
  assert.equal(mixed.display.preview.path, path.join(cwd, 'few'));
  assert.equal(fs.readFileSync(path.join(cwd, 'many'), 'utf8'), 'x\n'.repeat(5000));
});

test('a worker exit releases all waiters and the next request starts a fresh worker', async (t) => {
  const send = t.mock.method(Worker.prototype, 'postMessage', function () { this.terminate(); });
  const plan = { file: 'worker-exit', before: large, after: large + 'extra\n' };
  assert.deepEqual(await Promise.all([previewFile(plan), previewFile(plan)]), [null, null]);
  send.mock.restore();
  assert.equal((await previewFile(plan)).added, 1);
});

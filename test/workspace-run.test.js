import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-run-'));
Object.assign(process.env, { SEV_CONFIG_DIR: path.join(root, 'profile'), SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0' });
// A detached process may still hold its image while Windows finishes starting it.
after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
const { extensionRoutes } = await import('../src/web/routes/extensions.js');
const { saveWorkspaces } = await import('../src/web/routes/ctx.js');
const { readFile } = await import('../src/web/files.js');
const handler = extensionRoutes.find(([method, re]) => method === 'POST' && re.test('/api/fs/run'))[2];
const cwd = path.join(root, 'workspace');
const bin = path.join(cwd, '中文 & spaces');
fs.mkdirSync(bin, { recursive: true });
saveWorkspaces([{ cwd }]);
const run = (file, options = {}) => handler({}, [], { cwd, path: file, ...options });
const skip = process.platform !== 'win32';

test('launch requires local drive paths, an exe suffix and no arguments', async () => {
  for (const file of ['tool.exe', 'C:\\demo\\a.cmd', 'C:\\demo\\a.exe.bat', 'C:\\demo\\other:tool.exe',
    'C:\\demo\\..\\tool.exe', '\\\\host\\share\\tool.exe', '\\\\?\\C:\\demo\\tool.exe', 'C:\\demo\\x\0.exe']) {
    await assert.rejects(run(file, { cwd: 'C:\\demo' }), { status: 400 });
  }
  await assert.rejects(run('C:\\demo\\a.exe', { cwd: 'C:\\demo', args: ['unexpected'] }), { status: 400 });
});

test('rejects unregistered workspaces, sibling directories, junctions, missing files and bad executables', { skip }, async () => {
  const outside = path.join(root, 'workspace-other');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(cwd, 'folder.exe'));
  fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction');
  fs.writeFileSync(path.join(outside, 'sample.exe'), 'not a program');
  fs.writeFileSync(path.join(bin, 'bad.exe'), 'plain text, not a program');
  await assert.rejects(run(path.join(outside, 'sample.exe')), { status: 403 });
  await assert.rejects(run(path.join(outside, 'sample.exe'), { cwd: outside }), { status: 404 });
  await assert.rejects(run(path.join(cwd, 'link', 'sample.exe')), { status: 403 });
  await assert.rejects(run(path.join(cwd, 'folder.exe')), { status: 403 });
  await assert.rejects(run(path.join(bin, 'missing.exe')), { status: 404 });
  await assert.rejects(run(path.join(bin, 'bad.exe')), { status: 500 });
});

test('preview does not read binary content; launch reports a Windows process only after spawn', { skip }, async () => {
  const file = path.join(bin, '测试 & demo.EXE');
  // A harmless program bundled with Windows. Its output is discarded, never interpreted by a shell.
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), file);
  const preview = await readFile(file);
  assert.equal(preview.executable, true);
  assert.equal(preview.binary, true);
  assert.equal(preview.text, undefined);
  const result = await run(file.replaceAll('\\', '/'), { cwd: cwd.replaceAll('\\', '/') });
  assert.equal(result.started, true);
  assert.ok(Number.isInteger(result.pid) && result.pid > 0);
});

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-bell-'));
const cwd = path.join(root, 'project');
fs.mkdirSync(path.join(cwd, '.sev'), { recursive: true });
Object.assign(process.env, { SEV_CONFIG_DIR: root, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0', SEV_PEERS: '0' });
const originalFetch = globalThis.fetch;
globalThis.fetch = () => assert.fail('Unexpected network access');
after(() => { globalThis.fetch = originalFetch; fs.rmSync(root, { recursive: true, force: true }); });
const { loadConfig, settingsFiles, writeConfigSetting } = await import('../src/config.js');
const { main } = await import('../src/main.js');
const { App } = await import('../src/ui/repl.js');

test('config get/set: terminalBell defaults to on and only the user can change it', async (t) => {
  t.mock.method(process, 'cwd', () => cwd);
  const log = t.mock.method(console, 'log', () => {});
  const files = settingsFiles(cwd);
  t.after(() => { for (const file of Object.values(files)) fs.rmSync(file, { force: true }); });
  assert.equal(await main(['config', 'get', 'terminalBell']), 0);
  assert.equal(log.mock.calls.at(-1).arguments[0], 'terminalBell=on');
  assert.equal(await main(['config', 'set', 'terminalBell', 'OFF']), 0);
  for (const file of [files.project, files.local]) {
    assert.throws(() => writeConfigSetting(file, 'terminalBell', 'on'), /only/);
    fs.writeFileSync(file, JSON.stringify({ terminalBell: 'on' }));
  }
  for (const value of ['auto', '', true]) assert.throws(() => writeConfigSetting(files.user, 'terminalBell', value), /terminalBell/);
  assert.equal(await main(['config', 'get', 'terminalBell']), 0);
  assert.equal(log.mock.calls.at(-1).arguments[0], `terminalBell=off    # ${files.user}`);
  writeConfigSetting(files.user, 'terminalBell', 'on');
  assert.equal(loadConfig({ cwd }).setting('terminalBell'), 'on');
});

// Stand in for both process streams. Construct the views but never start the terminal or the runtime.
const tty = () => Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
function mockTerminal(t) {
  const stdin = tty(), stdout = tty();
  t.mock.getter(process, 'stdin', () => stdin);
  t.mock.getter(process, 'stdout', () => stdout);
}
function terminalApp(options) {
  const app = new App({ cwd, flags: {}, ...options });
  app.kernel.runtime = { config: loadConfig({ cwd }) };
  return app;
}
function finish(app, id, status = 'completed') {
  app.kernel.emit('task-finished', { id, sessionId: app.store.id, peerId: null, dir: cwd, project: 'project', status });
}

test('one standalone BEL per finished task, never for a block or tool, and none after turning it off', (t) => {
  mockTerminal(t);
  const app = terminalApp();
  app.kernel.emit('stop', { kind: 'text' });
  app.kernel.emit('tool-done', { entry: {} });
  assert.equal(app.stdout.read(), null);
  for (const status of ['completed', 'attention', 'failed']) {
    finish(app, status, status);
    assert.deepEqual(app.stdout.read(), Buffer.from([7]));
  }
  app.config.settings.terminalBell = 'off';
  finish(app, 'silent');
  assert.equal(app.stdout.read(), null);
  assert.deepEqual(app.screen.history, []);
});

test('print, driven, self-check, injected streams and redirected stdio stay silent', (t) => {
  mockTerminal(t);
  for (const options of [{ flags: { print: true } }, { noProcessExit: true }, { selfCheck: true }, { stdin: tty() }, { stdout: tty() }]) {
    const app = terminalApp(options);
    finish(app, 'silent');
    assert.equal(app.stdout.read(), null);
  }
  const app = terminalApp();
  for (const stream of [app.stdin, app.stdout]) {
    stream.isTTY = false;
    finish(app, 'redirected');
    assert.equal(app.stdout.read(), null);
    stream.isTTY = true;
  }
});

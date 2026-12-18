import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-desktop-alert-'));
const cwd = path.join(root, 'project');
fs.mkdirSync(path.join(cwd, '.sev'), { recursive: true });
Object.assign(process.env, { SEV_CONFIG_DIR: root, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0', SEV_PEERS: '0' });
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { loadConfig, settingsFiles, writeConfigSetting, unsetConfigSetting } = await import('../src/config.js');
const { desktopEnabled, sendDesktopNotification } = await import('../src/session/desktop-notifications.js');
const key = 'desktopNotifications';

test('only a user choice enables system notifications; already open sessions see changes', () => {
  const files = settingsFiles(cwd);
  for (const file of [files.project, files.local]) {
    assert.throws(() => writeConfigSetting(file, key, 'on'), /only/);
    fs.writeFileSync(file, JSON.stringify({ [key]: 'on' }));
  }
  assert.equal(loadConfig({ cwd }).setting(key), 'off');
  assert.equal(desktopEnabled(), false);
  for (const value of ['auto', '', true]) assert.throws(() => writeConfigSetting(files.user, key, value), /desktopNotifications/);
  writeConfigSetting(files.user, key, 'ON');
  assert.equal(desktopEnabled(), true);
  writeConfigSetting(files.user, key, 'off');
  assert.equal(desktopEnabled(), false);
  unsetConfigSetting(files.user, key);
});

const event = { id: 'task-1', project: '工程 & <demo> $(not-code)', status: 'completed', hosted: true, dir: 'demo', sessionId: 'session-1' };
async function capture(platform, item) {
  let invocation;
  await sendDesktopNotification(item, { platform, execute(command, args, opts, cb) {
    invocation = { command, args, opts }; cb(null, '');
  } });
  return invocation;
}

test('Windows uses the native API and only a trusted loopback link, with no project data in the script', async () => {
  fs.writeFileSync(path.join(root, 'web.json'), JSON.stringify({ port: 9876, token: 'never-forward-this' }));
  const { command, args, opts } = await capture('win32', event);
  assert.match(command, /powershell\.exe$/i);
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /\$notifier\.Show\(\$toast\)/);
  assert(!script.includes(event.project));
  assert.equal(opts.env.SEV_TOAST_BODY, event.project);
  assert.equal(opts.env.SEV_TOAST_LINK, 'http://127.0.0.1:9876/#/session/demo/session-1');
  assert.equal(opts.env.SEV_TOAST_TAG.length, 16);
  assert.equal(opts.windowsHide, true);
  const bad = await capture('win32', { ...event, dir: '../unsafe' });
  assert.equal(bad.opts.env.SEV_TOAST_LINK, '');
  const testAlert = await capture('win32', { status: 'test', id: 'test' });
  assert.match(testAlert.opts.env.SEV_TOAST_TITLE, /桌面通知测试/);
  assert.equal(testAlert.opts.env.SEV_TOAST_LINK, '');
});

test('native desktop transports keep text separate from commands and handle failures without another channel', async () => {
  const mac = await capture('darwin', event);
  assert.equal(mac.command, '/usr/bin/osascript');
  assert.equal(mac.args.at(-1), event.project);
  const linux = await capture('linux', { ...event, status: 'failed' });
  assert.equal(linux.command, '/usr/bin/notify-send');
  assert.match(linux.args.at(-1), /&amp; &lt;demo&gt;/);
  assert.match(linux.args.at(-2), /任务出错/);
  let calls = 0;
  await assert.rejects(sendDesktopNotification(event, { platform: 'win32', execute(cmd, args, opts, cb) {
    calls++; cb(Object.assign(new Error('secret'), { code: 2 }), 'disabled\r\n');
  } }), /已禁用/);
  assert.equal(calls, 1);
});

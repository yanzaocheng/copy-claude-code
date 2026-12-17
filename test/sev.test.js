import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-upgrade-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const old = path.join(root, '.claude-pro');
const current = path.join(root, '.sev');
const gateway = 'http://127.0.0.1:1';
const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, XDG_CONFIG_HOME: root };
for (const k of Object.keys(env)) if (/^(SEV_|CLAUDE_PRO_)/.test(k)) delete env[k];
Object.assign(env, { CLAUDE_PRO_GATEWAY_URL: gateway, CLAUDE_PRO_ONLINE: '0' });
const run = (bin, args, extra = {}) => execFileSync(process.execPath, [fileURLToPath(new URL(`../bin/${bin}.js`, import.meta.url)), ...args],
  { cwd: root, env: { ...env, CLAUDE_PRO_CONFIG_DIR: old, ...extra }, encoding: 'utf8' });

test('Sev launchers work and an explicit profile wins over the legacy variable', () => {
  const version = run('sev', ['--version']);
  assert.match(version, /\(Sev\)/);
  assert.equal(run('claude-pro', ['--version']), version);
  assert.match(run('sev', ['--help']), /Usage: sev .*\n[\s\S]*sev web -d/);
  assert.match(run('sev-remote', ['--help']), /^sev-remote /);
  assert.equal(run('claude-pro-remote', ['--help']), run('sev-remote', ['--help']));
  const profile = path.join(root, 'custom');
  run('sev', ['config', 'set', 'model', 'opus'], { SEV_CONFIG_DIR: profile });
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'))).model, 'opus');
  assert.equal(fs.existsSync(path.join(old, 'settings.json')), false);
});

test('upgrades reuse one profile, preserve project trust and prefer the new spelling per scope', async () => {
  const project = path.join(root, 'work');
  const legacy = path.join(project, '.claude-pro');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'gateway.json'), JSON.stringify({ url: gateway, apiKey: 'test' }));
  fs.writeFileSync(path.join(old, 'settings.json'), JSON.stringify({ env: { SEV_MACHINE_NAME: 'home', CLAUDE_PRO_MACHINE_NAME: 'ignored' } }));
  fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ env: { CLAUDE_PRO_MACHINE_NAME: 'work' } }));
  // Set the old override before importing the modules, just as an existing installation would.
  for (const k of Object.keys(process.env)) if (/^(SEV_|CLAUDE_PRO_)/.test(k)) delete process.env[k];
  Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: old, CLAUDE_PRO_GATEWAY_URL: gateway, CLAUDE_PRO_ONLINE: '0' });
  const { configRoot, settingsFiles, loadConfig, trustProject, writeConfigSetting, unsetConfigSetting } = await import('../src/config.js');
  const { providersFile, readConnections } = await import('../src/providers/providers.js');
  const { projectDir, SessionStore } = await import('../src/core/session.js');
  const { idOf, pairedIds } = await import('../src/remote/devices.js');
  const { promptDirs } = await import('../src/core/prompts.js');
  const { onlineEnabled } = await import('../src/remote/relay.js');
  assert.equal(configRoot(root), old);
  assert.equal(configRoot(path.join(root, 'new')), path.join(root, 'new', '.sev'));
  assert.equal(providersFile(), path.join(old, 'providers.json'));
  fs.writeFileSync(path.join(old, 'providers.json'), JSON.stringify({ demo: { apiKey: 'test' } }));
  assert.equal(readConnections({ fresh: true }).demo.apiKey, 'test');
  const key = Buffer.alloc(32, 1).toString('base64url');
  fs.writeFileSync(path.join(old, 'paired-devices.json'), JSON.stringify({ devices: { [idOf(key)]: { key, xkey: key } } }));
  assert.deepEqual(pairedIds(), [idOf(key)]);
  assert.equal(path.dirname(projectDir(project)), path.join(old, 'projects'));
  const store = new SessionStore(project);
  store.append({ type: 'message', message: { role: 'user', content: 'hello' } });
  assert.equal(SessionStore.list(project)[0].id, store.id);
  assert.equal(promptDirs(project).project, path.join(legacy, 'prompts'));
  const cfg = () => loadConfig({ cwd: project });
  assert.equal(cfg().gatewayConnected, true);
  assert.equal(onlineEnabled(cfg().env), false);
  assert.equal(cfg().setting('SEV_MACHINE_NAME'), 'home');
  assert.equal(trustProject(project, cfg().settings.projectTrust.hash), true);
  assert.equal(cfg().setting('SEV_MACHINE_NAME'), 'work');
  const file = settingsFiles(project).project;
  writeConfigSetting(file, 'CLAUDE_PRO_MACHINE_NAME', 'office');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).env, { SEV_MACHINE_NAME: 'office' });
  assert.ok(cfg().settings.projectTrust?.needed);
  unsetConfigSetting(file, 'SEV_MACHINE_NAME');
  assert.equal(cfg().setting('SEV_MACHINE_NAME'), 'home');
  assert.equal(fs.existsSync(current), false);
  fs.mkdirSync(current);
  assert.equal(configRoot(root), current);
});

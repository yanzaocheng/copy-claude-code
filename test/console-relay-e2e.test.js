// The real loopback console, its normal outbound client, the separate relay and a browser. No model connection,
// DNS, production files or operator credentials. `Host` stands in for the HTTPS reverse proxy's virtual hosts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Registry, newToken } from '../src/console-relay/registry.js';
import { createConsoleRelay } from '../src/console-relay/server.js';

const listen = (server, port = 0) => new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(server.address().port); }); });
async function until(check, label) {
  const end = Date.now() + 15_000;
  do { const result = await check(); if (result) return result; await sleep(80); } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}
function browser(port, host, target, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path: target, method, headers: { host, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, signal: AbortSignal.timeout(6000) }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('error', fail);
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail); req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('standalone relay: migrate an enabled console without a gateway, require its own password, reconnect and revoke', { timeout: 55_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-console-e2e-'));
  const cfg = path.join(dir, 'client'); fs.mkdirSync(cfg, { mode: 0o700 });
  process.env.CLAUDE_PRO_CONFIG_DIR = cfg;
  process.env.CLAUDE_PRO_GATEWAY_URL = 'http://127.0.0.1:1'; process.env.CLAUDE_PRO_ONLINE = '0';
  const ra = await import('../src/web/remote-access.js');
  const stateDir = path.join(dir, 'relay');
  Registry.create(stateDir, 'console.test');
  const db = new Registry(stateDir);
  let relay, child, exited, logs = '';
  try {
    const token = newToken(); const name = 'my-computer'; const host = `${name}.console.test`;
    db.reserve([name]); db.issue(name, token, { claim: true });
    relay = createConsoleRelay({ registry: db, domain: db.domain });
    const port = await listen(relay); const url = `http://127.0.0.1:${port}`;
    const password = 'Temporary-test-password!'; ra.setPassword(password);
    ra.writeRemote((d) => { d.enabled = true; }); // just as an old client left it; no independent relay yet
    const probe = http.createServer(); const wanted = await listen(probe); await new Promise((ok) => probe.close(ok));
    const stateFile = path.join(cfg, 'web.json'); fs.writeFileSync(stateFile, JSON.stringify({ port: wanted }));
    const entry = fileURLToPath(new URL('../src/web/server.js', import.meta.url));
    child = spawn(process.execPath, [entry, '--serve'], { cwd: dir, env: process.env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.on('data', (s) => { logs = (logs + s).slice(-2000); }); exited = once(child, 'exit');
    const state = await until(() => {
      if (child.exitCode != null) throw new Error(`Test console exited: ${logs.includes(token) ? '[redacted]' : logs}`);
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return s.pid === child.pid && s.token && s;
    }, 'local console');
    const api = async (target, body) => {
      const r = await fetch(`http://127.0.0.1:${state.port}${target}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${state.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      const text = await r.text(); assert.ok(!text.includes(token), 'an API response exposed the relay credential');
      return { status: r.status, data: JSON.parse(text) };
    };
    const before = (await api('/api/remote')).data;
    assert.equal(before.enabled, true); assert.equal(before.hasPassword, true);
    assert.notEqual(before.tunnel.status, 'online'); assert.equal(ra.readRelay(), null);
    assert.ok((await api('/api/remote', { enabled: true })).status >= 400);
    const setup = await api('/api/remote/relay', { url, token });
    assert.equal(setup.status, 200); assert.equal(setup.data.handle, name); assert.equal(setup.data.canRename, false);
    assert.equal((await api('/api/remote', { enabled: true })).status, 200);
    const online = () => until(async () => { const t = (await api('/api/remote')).data.tunnel; return t.status === 'online' && t.host === host; }, 'relay connection');
    await online();
    const notLoggedIn = await browser(port, host, '/api/ping'); assert.equal(notLoggedIn.status, 401);
    const login = await browser(port, host, '/__login', { method: 'POST', headers: { origin: `https://${host}` }, body: { password } });
    assert.equal(login.status, 200);
    const set = login.headers['set-cookie'][0]; assert.match(set, /HttpOnly/i); assert.match(set, /; Secure/i);
    const cookie = set.split(';')[0];
    const ping = await browser(port, host, '/api/ping', { headers: { cookie } });
    assert.equal(ping.status, 200); assert.equal(JSON.parse(ping.text).remote, true);
    const remoteView = await browser(port, host, '/api/remote', { headers: { cookie } }); assert.ok(!remoteView.text.includes(token));
    assert.equal(JSON.parse(remoteView.text).canConfigureRelay, false);
    const noRemoteSetup = await browser(port, host, '/api/remote/relay', { method: 'POST', headers: { cookie, origin: `https://${host}` }, body: {} });
    assert.equal(noRemoteSetup.status, 403);
    await relay.shutdown(); relay = null;
    assert.equal((await api('/api/ping')).status, 200); // local control does not go down with the relay
    relay = createConsoleRelay({ registry: db, domain: db.domain }); await listen(relay, port);
    await until(async () => (await browser(port, host, '/api/ping', { headers: { cookie } })).status === 200, 'reconnect after relay restart');
    db.changeToken(name, null);
    const revoked = await browser(port, host, '/api/ping', { headers: { cookie } }); assert.notEqual(revoked.status, 200);
    assert.equal((await api('/api/remote', { enabled: false })).status, 200);
    assert.ok(!fs.existsSync(path.join(cfg, 'gateway.json'))); assert.ok(!logs.includes(token));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (exited) await exited;
    if (relay) await relay.shutdown();
    db.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

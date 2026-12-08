import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Only a local fake relay is used. Import the client after isolating its config directory.
test('credentials are origin-bound, not provider keys; unsuccessful setup preserves prior settings and login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-console-client-'));
  process.env.CLAUDE_PRO_CONFIG_DIR = dir; process.env.CLAUDE_PRO_ONLINE = '0';
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const c = await import('../src/web/remote-access.js');
  const token = 'cpr_' + 'A'.repeat(43), second = 'cpr_' + 'B'.repeat(43);
  const url = 'https://remote.example.test';
  c.setPassword('test-password-only'); const session = c.newSession({ remember: true, ip: '127.0.0.1' });
  fs.writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ url, apiKey: 'model-test-key' }));
  assert.equal(c.readRelay(), null); assert.throws(() => c.setEnabled(true));
  let calls = 0;
  const fetchImpl = async (target, options) => {
    calls++; assert.equal(target, url + '/v1/console/handle'); assert.equal(options.redirect, 'error');
    assert.ok(options.headers.authorization === `Bearer ${token}`);
    return Response.json({ handle: 'home', domain: 'example.test', auto: false, canRename: false });
  };
  for (const bad of ['http://remote.example.test', `${url}/admin`, `${url}?query`, `${url}#note`, 'https://u@remote.example.test', 'ws://remote.example.test']) {
    await assert.rejects(() => c.configureRelay({ url: bad, token }, { fetchImpl }));
  }
  await assert.rejects(() => c.configureRelay({ url, token: 'model-test-key' }, { fetchImpl }));
  assert.equal(calls, 0);
  await c.configureRelay({ url, token }, { fetchImpl });
  assert.equal(calls, 1);
  await assert.rejects(() => c.configureRelay({ url: 'https://other.example.test', token }, { fetchImpl }));
  assert.equal(calls, 1, 'never present the previous credential to a new endpoint');
  // Upstream errors can echo credentials: neither response bodies nor URLs go into local error messages.
  await assert.rejects(() => c.configureRelay({ url, token: second }, { fetchImpl: async () => Response.json({ error: second }, { status: 403 }) }), (e) => !e.message.includes(second));
  assert.ok(c.readRelay().token === token); assert.ok(c.checkPassword('test-password-only'));
  assert.ok(c.validSession(session.token));
  c.setEnabled(true); assert.equal(c.readRemote().enabled, true);
  c.setEnabled(false); assert.equal(c.readRemote().enabled, false);
});

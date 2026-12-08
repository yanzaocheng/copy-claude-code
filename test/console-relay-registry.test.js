import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Registry, newToken } from '../src/console-relay/registry.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-console-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('closed enrollment, durable reservations, no recycled hostname and no stale credential', (t) => {
  const dir = temp(t);
  assert.throws(() => new Registry(dir));
  Registry.create(dir, 'example.test');
  assert.throws(() => Registry.create(dir, 'other.test'));
  const admin = new Registry(dir);
  const running = new Registry(dir); // different connection, as for the operator CLI and the server
  try {
    const a = newToken(), b = newToken(), next = newToken();
    assert.throws(() => admin.reserve(['first', 'remote'])); // batch rolled back, not half-imported
    assert.equal(admin.reserve(['first', 'other']), 2);
    assert.equal(admin.reserve(['first', 'other']), 0);
    assert.throws(() => admin.issue('first', a), { status: 409 });
    assert.throws(() => admin.issue('unused', a, { claim: true }), { status: 409 });
    admin.issue('first', a, { claim: true });
    admin.issue('other', b, { claim: true });
    const first = running.getByToken(a);
    assert.equal(first.handle, 'first');
    assert.equal(running.getByToken('not-a-relay-credential'), null);
    assert.throws(() => running.rename(first, 'other'), { status: 409 });
    assert.throws(() => running.rename(first, 'admin'), { status: 400 });
    running.markSeen(first.id);
    assert.equal(admin.getByHandle('first').seen, true);
    admin.rename(first, 'moved');
    assert.equal(running.getByHandle('first'), null);
    assert.throws(() => admin.rename(admin.getByToken(b), 'first'), { status: 409 });
    assert.throws(() => running.rename(first, 'stale'), { status: 401 });
    admin.changeToken('moved', null);
    assert.equal(running.getByToken(a), null);
    assert.equal(running.getByHandle('moved'), null);
    assert.throws(() => admin.issue('moved', next), { status: 409 });
    admin.changeToken('moved', next);
    assert.equal(running.getByToken(a), null);
    assert.equal(running.getByToken(next).id, first.id);
    assert.equal(fs.readFileSync(path.join(dir, 'console-relay.sqlite')).includes(Buffer.from(next)), false);
  } finally { running.close(); admin.close(); }
  const restored = new Registry(dir);
  try { assert.equal(restored.domain, 'example.test'); assert.ok(restored.getByHandle('moved')); } finally { restored.close(); }
});

test('operator commands issue to a private NEW file only; failed rotation leaves original credential valid', (t) => {
  const dir = temp(t);
  const cli = fileURLToPath(new URL('../bin/claude-pro-remote.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--state', dir], { encoding: 'utf8', env: { ...process.env, CLAUDE_PRO_CONFIG_DIR: dir } });
  const target = path.join(dir, 'delivery.json');
  assert.equal(run('init', '--domain', 'example.test').status, 0);
  const issued = run('issue', 'one-pc', '--out', target);
  assert.equal(issued.status, 0, issued.stderr);
  const c = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(c.url, 'https://remote.example.test');
  assert.match(c.token, /^cpr_[A-Za-z0-9_-]{43}$/);
  assert.ok(!(issued.stderr + issued.stdout).includes(c.token));
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.notEqual(run('rotate', 'one-pc', '--out', target).status, 0);
  const db = new Registry(dir);
  try { assert.ok(db.getByToken(c.token)); } finally { db.close(); }
  assert.equal(run('revoke', 'one-pc').status, 0);
});

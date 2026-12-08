import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { on, once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

// No agent config, database, gateway, DNS resolution of public hosts, or real credential in these tests.
process.env.CLAUDE_PRO_CONFIG_DIR = join(tmpdir(), `unused-relay-config-${randomUUID()}`);
const { createConsoleRelay } = await import('../src/console-relay/server.js');
const domain = 'console.example', ctrl = `remote.${domain}`, host = `alice.${domain}`;
const api = '/v1/console/handle', tunnel = '/v1/console/tunnel', ask = `/internal/tunnel-ask?domain=${host}`;
const token = 'unit-test-only', auth = { authorization: `Bearer ${token}` }, json = { ...auth, 'content-type': 'application/json' };
const check = (name, fn) => test(name, { timeout: 8000 }, fn);

async function fixture(t, allowRename = false) {
  const row = { id: 'group', handle: 'alice', seen: false, generation: 1 };
  const registry = {
    getByToken: (secret) => secret === token ? row : null,
    getByHandle: (h) => h === row.handle ? row : null,
    getById: (id) => id === row.id ? row : null,
    markSeen() { row.seen = true; },
    rename(owner, handle) {
      if (row.generation !== owner.generation) throw Object.assign(new Error('credential changed'), { status: 401 });
      row.handle = handle; row.generation++; row.seen = false;
    },
  };
  const server = createConsoleRelay({ registry, domain, allowRename });
  assert.ok(server instanceof http.Server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.shutdown());
  const { port } = server.address();
  function response(path, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, agent: false, path, method, headers: { host: ctrl, ...headers } }, resolve);
      req.on('error', reject);
      if (typeof body === 'function') body(req); else req.end(body);
    });
  }
  async function call(...args) {
    const res = await response(...args), parts = [];
    for await (const chunk of res) parts.push(chunk);
    return { status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() };
  }
  const dial = (headers = {}, path = tunnel) => new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { host: ctrl, ...headers } });
  async function pc(computer = 'laptop01', hello = {}) {
    const ws = dial(), frames = on(ws, 'message', { close: ['close'] });
    const next = async () => JSON.parse((await frames.next()).value[0]);
    const send = (m) => ws.send(JSON.stringify(m));
    await once(ws, 'open');
    const closed = once(ws, 'close');
    send({ t: 'hello', token, computer, machine: computer, version: 'test', ...hello });
    return { next, send, closed, hello: await next() };
  }
  return { server, call, response, dial, pc, row, registry };
}

check('control authority, bearer-only handle management and loopback-only certificate ask', async (t) => {
  const f = await fixture(t);
  const get = (path, headers) => f.call(path, { headers });
  assert.equal((await get('/healthz')).status, 200);
  assert.equal((await get('/healthz', { host: 'localhost:1234' })).status, 200);
  assert.equal((await get('/healthz', { host: '127.0.0.1', 'x-forwarded-proto': '' })).status, 404);
  assert.equal((await get('/healthz', { host: 'other.example', 'x-forwarded-host': ctrl })).status, 404);
  assert.equal((await get(api, { cookie: `token=${token}` })).status, 401);
  assert.equal((await get(api, { ...auth, origin: 'https://other.example' })).status, 403);
  const own = await get(api, auth);
  assert.deepEqual(JSON.parse(own.text), { handle: 'alice', domain, auto: false, canRename: false });
  assert.equal(own.headers['access-control-allow-origin'], undefined);
  assert.equal((await f.call(api, { method: 'POST', headers: json, body: '{"handle":"nextpc"}' })).status, 403);
  assert.equal((await get('/', { host: `nobody.${domain}` })).status, 404);
  assert.equal((await get('/', { host })).status, 503);
  assert.equal((await get(ask, { host: 'localhost' })).status, 404);
  await f.pc();
  assert.equal((await get(ask, { host: '127.0.0.1' })).status, 200);
  assert.equal((await get(ask, { host: '127.0.0.1', forwarded: 'for=127.0.0.1' })).status, 404);
  assert.equal((await get(ask, { host })).status, 404);
  assert.equal((await get(`/internal/tunnel-ask?domain=${ctrl}`, { host: 'localhost' })).status, 404);
});

check('only the dedicated upgrade/hello authenticates; pending upgrades and shutdown are bounded', async (t) => {
  const f = await fixture(t);
  for (const [headers, path, status] of [[{ host }, tunnel, 404], [{}, '/v1/tunnel', 404], [{}, tunnel + '?token=test', 404], [{ host: 'localhost', 'x-forwarded-for': '127.0.0.1' }, tunnel, 404], [{ origin: 'https://other.example' }, tunnel, 403]]) {
    await assert.rejects(once(f.dial(headers, path), 'open'), new RegExp(String(status)));
  }
  const bad = await f.pc('laptop01', { token: undefined, key: token });
  assert.equal(bad.hello.t, 'error');
  assert.equal((await bad.closed)[0], 4003);
  assert.equal(f.row.seen, false);
  const waiting = await Promise.all(Array.from({ length: 8 }, async () => { const ws = f.dial(); await once(ws, 'open'); return ws; }));
  await assert.rejects(once(f.dial(), 'open'), /429/);
  const gone = waiting.map((ws) => once(ws, 'close'));
  await f.server.shutdown();
  assert.equal(f.server.listening, false);
  for (const closed of gone) assert.equal((await closed)[0], 1001);
});

check('chooses a computer and streams HTTP in both directions without forwarding proxy or parent-domain state', async (t) => {
  const f = await fixture(t), a = await f.pc(), b = await f.pc('desktop2');
  assert.deepEqual(a.hello, { t: 'ready', host });
  assert.match((await f.call('/', { headers: { host } })).text, /laptop01/);
  assert.match((await f.call('/__cp/computers', { headers: { host } })).text, /desktop2/);
  const pick = await f.call('/__cp/use/desktop2', { headers: { host } });
  assert.equal(pick.status, 302);
  const cookie = pick.headers['set-cookie'][0].split(';')[0];
  const body = Buffer.alloc(260 * 1024, 0x61), path = '/api/upload?q=%2F';
  const pending = f.call(path, { method: 'POST', body, headers: { host, cookie: `${cookie}; parent=private; __Host-cpremote=session`, origin: 'https://other.example', authorization: 'Bearer not-for-the-computer', forwarded: 'host=other.example', 'x-forwarded-for': '192.0.2.45', 'x-forwarded-host': 'other.example', 'x-forwarded-proto': 'http', 'x-cpweb-tunnel': 'forged', connection: 'close, x-hop', 'x-hop': 'hide' } });
  const head = await b.next();
  assert.deepEqual([head.t, head.method, head.path, head.host, head.origin, head.ip], ['req', 'POST', path, host, `https://${host}`, '192.0.2.45']);
  assert.equal(head.headers.origin, 'https://other.example'); // leave the browser's real Origin for local CSRF checks
  assert.equal(head.headers.cookie, '__Host-cpremote=session');
  for (const name of ['host', 'authorization', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-cpweb-tunnel', 'x-hop']) assert.equal(head.headers[name], undefined);
  const parts = [];
  for (;;) { const m = await b.next(); assert.equal(m.id, head.id); if (m.t === 'end') break; assert.equal(m.t, 'body'); parts.push(Buffer.from(m.data, 'base64')); }
  assert.deepEqual(Buffer.concat(parts), body);
  b.send({ t: 'res', id: head.id, status: 201, headers: { 'set-cookie': ['ok=1; Path=/', 'bad=1; dOMain = .console.example'], 'x-cpweb-host': 'hide', connection: 'x-hop', 'x-hop': 'hide' } });
  for (const text of ['one', 'two']) b.send({ t: 'body', id: head.id, data: Buffer.from(text).toString('base64') });
  b.send({ t: 'end', id: head.id });
  const result = await pending;
  assert.equal(result.status, 201); assert.equal(result.text, 'onetwo');
  assert.deepEqual(result.headers['set-cookie'], ['ok=1; Path=/']);
  assert.equal(result.headers['x-cpweb-host'], undefined); assert.equal(result.headers['x-hop'], undefined);
  assert.equal((await f.call('http://other.example/api', { headers: { host } })).status, 400);
  assert.equal((await f.call('//other.example/api', { headers: { host } })).status, 400);
});

check('SSE arrives before EOF, abort propagates, invalid responses fail closed, rotation is checked on dispatch', async (t) => {
  const f = await fixture(t), pc = await f.pc();
  assert.equal((await f.call('/upload', { method: 'POST', headers: { host, 'content-length': 25 * 1024 * 1024 + 1 }, body: 'x' })).status, 413);
  const browser = f.response('/events', { headers: { host, 'x-forwarded-for': '192.0.2.99, 192.0.2.3' } });
  const { id, ip } = await pc.next(); assert.equal(ip, '127.0.0.1');
  assert.equal((await pc.next()).t, 'end');
  pc.send({ t: 'res', id, status: 200, headers: { 'content-type': 'text/event-stream' } });
  const res = await browser, first = once(res, 'data');
  pc.send({ t: 'body', id, data: Buffer.from('data: live\n\n').toString('base64') });
  assert.equal(String((await first)[0]), 'data: live\n\n');
  res.destroy();
  assert.deepEqual(await pc.next(), { t: 'abort', id });
  const bad = f.call('/', { headers: { host } }), req = await pc.next();
  pc.send({ t: 'res', id: req.id, status: 200, headers: { 'content-type': 'invalid\nvalue' } });
  assert.equal((await bad).status, 502); assert.equal((await pc.closed)[0], 1008);
  const again = await f.pc();
  f.row.generation++; // out-of-process rotation; don't wait for the periodic sweep
  assert.equal((await f.call('/', { headers: { host } })).status, 503);
  assert.equal((await again.closed)[0], 4005);
});

check('strict bounded rename closes the old tunnel *and* its already-open browser stream', async (t) => {
  const f = await fixture(t, true), pc = await f.pc();
  const post = (body, headers = json) => f.call(api, { method: 'POST', headers, body });
  for (const body of ['null', '{"handle":"remote"}', '{"handle":"first","handle":"other"}', '{"handle":"valid","extra":1}']) assert.equal((await post(body)).status, 400);
  assert.equal((await post('{"handle":"other"}', { ...auth, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(' '.repeat(1025))).status, 413);
  assert.equal((await post((req) => { req.write(' '.repeat(1025)); req.end(); })).status, 413); // chunked
  const browser = f.response('/events', { headers: { host } }), { id } = await pc.next();
  pc.send({ t: 'res', id, status: 200, headers: { 'content-type': 'text/event-stream' } });
  const stream = await browser, cut = once(stream, 'aborted');
  const updated = await post('{"handle":"renamed"}');
  assert.equal(updated.status, 200);
  assert.deepEqual(JSON.parse(updated.text), { handle: 'renamed', domain, auto: false, canRename: true });
  assert.equal((await pc.closed)[0], 4006); await cut;
  assert.equal((await f.call('/', { headers: { host } })).status, 404);
  assert.equal((await f.call('/', { headers: { host: `renamed.${domain}` } })).status, 503);
});

check('a rename upload cannot outlive the generation which authorized it', async (t) => {
  const f = await fixture(t, true), started = Promise.withResolvers();
  const lookup = f.registry.getByToken;
  f.registry.getByToken = (token) => { started.resolve(); return lookup(token); };
  let finish;
  const late = f.call(api, { method: 'POST', headers: json, body(req) { req.write('{"handle":'); finish = () => req.end('"stale"}'); } });
  await started.promise;
  f.row.generation++;
  finish();
  assert.equal((await late).status, 401); assert.equal(f.row.handle, 'alice');
});

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-session-index-'));
process.env.CLAUDE_PRO_CONFIG_DIR = root;
process.env.CLAUDE_PRO_ONLINE = '0';
process.env.CLAUDE_PRO_GATEWAY_URL = 'http://127.0.0.1:1';
fs.writeFileSync(path.join(root, 'gateway.json'), JSON.stringify({ url: process.env.CLAUDE_PRO_GATEWAY_URL, apiKey: 'test' }));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { SessionStore, compactSession, setArchived } = await import('../src/core/session.js');
const { listAllSessions, renameSession, invalidateSessionsCache, trashSession, restoreSession } = await import('../src/web/data.js');
const { routes } = await import('../src/web/api.js');
const { buildCommands } = await import('../src/ui/commands.js');

function project(name) {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd);
  const store = new SessionStore(cwd);
  fs.mkdirSync(store.dir, { recursive: true });
  return store;
}
const user = (content) => ({ role: 'user', content });
const message = (content) => ({ type: 'message', message: user(content) });
const json = (entry) => JSON.stringify(entry) + '\n';
const webRow = async (s) => (await listAllSessions({ fresh: true })).find((r) => r.id === s.id);

async function get(s, suffix = '') {
  const url = new URL(`http://localhost/api/sessions/${path.basename(s.dir)}/${s.id}${suffix}`);
  for (const [method, re, fn] of routes) {
    const match = re.exec(url.pathname);
    if (method === 'GET' && match) return fn({ method }, match.slice(1), null, url);
  }
  assert.fail('missing history route');
}

// Count actual positional reads, not wall time (also exercises short reads).
function reads(t, file) {
  const stats = { bytes: 0, opens: 0, max: 0 };
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      stats.opens++;
      const read = handle.read.bind(handle);
      handle.read = async (buf, pos, len, at) => {
        stats.max = Math.max(stats.max, len);
        const r = await read(buf, pos, Math.min(len, 31001), at);
        stats.bytes += r.bytesRead;
        return r;
      };
    }
    return handle;
  });
  return stats;
}

test('load and loadAsync agree on old records, arbitrary message fields, turns and cache resets', async (t) => {
  const s = project('load');
  const original = [user([{ type: 'tool_result', tool_use_id: 'orphan', content: '工'.repeat(70000) }]),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'pending', input: {} }], extra: { untouched: true } }];
  const cache = { warm: true };
  fs.writeFileSync(s.file, '  { "message": {"role":"user","content":"first"}, "type": "message", "at": 42 }\r\n' +
    'null\n{bad\n' + json({ type: 'turn', after: 1, text: 'discard' }) + json({ type: 'meta', cacheState: cache, cacheUntil: 12, systemPrompt: 'sys', promptCode: 'v1' }) +
    json({ type: 'reset', messages: original, at: 23 }) + json({ type: 'turns', marks: [{ after: 2, text: 'end' }, { after: 5, text: 'bad' }] }) +
    json({ type: 'turn', after: 1, text: 'start' }) + json({ type: 'meta', name: 'new', topic: 'topic', cost: 1.23 }) +
    JSON.stringify({ ...message('last'), at: 30 }));
  const stats = reads(t, s.file);
  const loaded = await SessionStore.loadAsync(s.file);
  assert.deepEqual(loaded, SessionStore.load(s.file));
  assert.deepEqual(loaded.messages, [...original, user('last')]);
  assert.deepEqual(loaded.times, [0, 0, 30]);
  assert.deepEqual(loaded.turns, [{ after: 1, text: 'start' }, { after: 2, text: 'end' }]);
  assert.deepEqual([loaded.title, loaded.lastAt, loaded.cacheState, loaded.cacheUntil, loaded.systemPrompt, loaded.promptCode], ['first', 42, null, 12, 'sys', 'v1']);
  assert.equal(stats.bytes, fs.statSync(s.file).size);
  assert.ok(stats.max <= 65536);
  loaded.messages.length = 0;
  assert.equal((await SessionStore.loadAsync(s.file)).messages.length, 3);
  await assert.rejects(SessionStore.loadAsync(`${s.file}.missing`), { code: 'ENOENT' });
});

test('Web, sync CLI and /resume share the same incremental index, not the transcript loader', async (t) => {
  const s = project('incremental');
  s.message(user('<bash-input>ls</bash-input>'));
  s.setSystemPrompt('DO_NOT_INDEX' + 'x'.repeat(500000), 'code');
  s.message({ role: 'assistant', content: 'response'.repeat(100000) });
  const indexFile = path.join(s.dir, 'sessions-index.json');
  fs.writeFileSync(indexFile, JSON.stringify({ [path.basename(s.file)]: { count: 99, title: 'stale' } }));
  const stats = reads(t, s.file);
  const sync = t.mock.method(SessionStore, 'load', assert.fail);
  const asyncLoad = t.mock.method(SessionStore, 'loadAsync', assert.fail);
  const first = await webRow(s);
  assert.deepEqual([first.title, first.count, first.cwd], ['! ls', 2, s.cwd]);
  assert.ok(stats.bytes > 1000000 && stats.max <= 65536);
  const raw = fs.readFileSync(indexFile, 'utf8');
  assert.ok(raw.length < 2048 && !raw.includes('DO_NOT_INDEX'));
  stats.bytes = 0;
  const open = fs.openSync;
  const opens = t.mock.method(fs, 'openSync', open);
  assert.deepEqual(SessionStore.list(s.cwd), await SessionStore.listAsync(s.cwd));
  assert.equal(stats.bytes, 0);
  assert.ok(!opens.mock.calls.some((c) => c.arguments[0] === s.file));
  s.setName('custom');
  s.setTopic('topic');
  s.setCost(0.75);
  s.append({ type: 'reset', messages: [user('after')] });
  setArchived([s.id]);
  const row = await webRow(s);
  assert.deepEqual([row.title, row.topic, row.cost, row.firstPrompt, row.count], ['custom', 'topic', 0.75, '! ls', 1]);
  assert.ok(row.archived);
  assert.ok(stats.bytes > 0 && stats.bytes < 8192, `append read ${stats.bytes}`);
  s.setName(null);
  assert.equal(SessionStore.list(s.cwd)[0].title, 'topic');
  stats.bytes = 0;
  assert.equal((await webRow(s)).name, null);
  assert.equal(stats.bytes, 0);
  const list = t.mock.method(SessionStore, 'list', assert.fail);
  let shown;
  const commands = buildCommands({ cwd: s.cwd, store: { id: 'current' }, runtime: { skills: new Map() }, showDialog(dialog) { shown = dialog; } });
  await commands.get('resume').run('');
  assert.ok(shown);
  for (const mock of [list, sync, asyncLoad]) assert.equal(mock.mock.callCount(), 0);
});

test('torn UTF-8, no final newline, rename, truncate/regrow, replace, delete and damaged index', async () => {
  const s = project('truncated');
  const dir = path.basename(s.dir);
  const part = Buffer.from(JSON.stringify(message('你好')));
  const at = part.indexOf(Buffer.from('好')) + 1;
  fs.writeFileSync(s.file, Buffer.concat([Buffer.from(' { "type": "meta", "topic": "old" }\r\n{"type":"message",\n'), part.subarray(0, at)]));
  assert.deepEqual(await SessionStore.listAsync(s.cwd), []);
  fs.appendFileSync(s.file, part.subarray(at));
  assert.equal((await webRow(s)).firstPrompt, '你好');
  renameSession(dir, s.id, '  changed ');
  assert.equal((await listAllSessions()).find((r) => r.id === s.id).title, 'changed');
  fs.appendFileSync(s.file, '{"type":"message","message":');
  renameSession(dir, s.id, '');
  assert.equal(SessionStore.list(s.cwd)[0].title, 'old');
  fs.writeFileSync(s.file, json(message('replacement')) + json(message('x'.repeat(300))));
  assert.equal((await webRow(s)).title, 'replacement');
  fs.writeFileSync(s.file, json(message('a')));
  assert.equal(SessionStore.list(s.cwd)[0].count, 1);
  const time = new Date(1700000000000);
  fs.utimesSync(s.file, time, time);
  assert.equal((await webRow(s)).title, 'a');
  fs.writeFileSync(s.file, json(message('b')));
  fs.utimesSync(s.file, time, time);
  assert.equal((await webRow(s)).title, 'b');
  fs.writeFileSync(s.file + '.new', json(message('c')));
  fs.utimesSync(s.file + '.new', time, time);
  fs.renameSync(s.file + '.new', s.file);
  assert.equal(SessionStore.list(s.cwd)[0].title, 'c');
  fs.writeFileSync(path.join(s.dir, 'sessions-index.json'), '{');
  assert.equal((await webRow(s)).title, 'c');
  const { trashId } = trashSession(dir, s.id);
  assert.deepEqual(await SessionStore.listAsync(s.cwd), []);
  assert.equal(restoreSession(trashId).title, 'c');
  assert.equal((await webRow(s)).title, 'c');
  s.append({ type: 'reset', messages: [] });
  assert.equal(await webRow(s), undefined);
  fs.unlinkSync(s.file);
  assert.deepEqual(SessionStore.list(s.cwd), []);
});

test('large history routes reuse line ranges, reset image numbering and take the last tool result', async (t) => {
  const s = project('detail');
  const image = (v) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(v).toString('base64') } });
  const tool = (content) => ({ type: 'tool_result', tool_use_id: 'result_1', content });
  s.message(user('first'));
  s.message(user([image('old'), tool('old')]));
  s.setSystemPrompt('x'.repeat(2200000), 'v');
  s.append({ type: 'reset', messages: [user([tool('discard'), image('one'), image('two')])] });
  s.message(user([tool('new')]));
  s.turnEnd(2, 'done');
  const stats = reads(t, s.file);
  const sync = t.mock.method(SessionStore, 'load', assert.fail);
  const [detail, markdown] = await Promise.all([get(s), get(s, '/export')]);
  assert.deepEqual([detail.count, detail.title], [2, 'first']);
  assert.match(markdown.raw.data, /^# first/);
  assert.equal(stats.opens, 1);
  stats.bytes = 0;
  assert.equal((await get(s, '/image/1')).raw.data.toString(), 'two');
  assert.equal((await get(s, '/image/0')).raw.data.toString(), 'one');
  assert.deepEqual(await get(s, '/output/result_1'), { text: 'new' });
  await assert.rejects(get(s, '/image/2'), { status: 404 });
  assert.ok(stats.bytes > 0 && stats.bytes < 2048);
  s.append({ type: 'reset', messages: [user([image('replaced')])] });
  assert.equal((await get(s, '/image/0')).raw.data.toString(), 'replaced');
  await assert.rejects(get(s, '/output/result_1'), { status: 404 });
  assert.equal(sync.mock.callCount(), 0);
});

test('compaction keeps its first prompt and invalidation cannot be undone by an older listing', async () => {
  const s = project('compact');
  s.message(user('original'));
  s.message({ role: 'assistant', content: 'x'.repeat(300000) });
  s.append({ type: 'reset', messages: [user('continuation')] });
  assert.equal((await webRow(s)).title, 'original');
  assert.ok(await compactSession(s.file, { owned: true }));
  assert.equal((await SessionStore.listAsync(s.cwd))[0].title, 'original');
  assert.equal((await SessionStore.loadAsync(s.file)).title, 'original');
  const pending = listAllSessions({ fresh: true });
  invalidateSessionsCache();
  await pending;
  s.setName('newer');
  assert.equal((await listAllSessions()).find((r) => r.id === s.id).title, 'newer');
});

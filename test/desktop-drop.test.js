import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-desktop-drop-'));
const cfg = path.join(tmp, 'config'); fs.mkdirSync(cfg);
process.env.SEV_CONFIG_DIR = cfg;
process.env.SEV_ONLINE = '0';
process.env.SEV_GATEWAY_URL = 'http://127.0.0.1:1';
fs.writeFileSync(path.join(cfg, 'gateway.json'), JSON.stringify({ url: process.env.SEV_GATEWAY_URL, apiKey: 'test' }));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { resolveDesktopDrop } = await import('../src/web/desktop-drop.js');
const win = process.platform === 'win32';
const spec = (name) => ({ name, size: 2, lastModified: 0 });

test('envelope and descriptor limits: unsafe entries never reach the worker', async () => {
  let calls = 0;
  const options = { inspect: () => { calls++; return Buffer.from('{"paths":[]}'); } };
  for (const body of [null, [], {}, { files: {} }, { files: Array(17).fill(null) }, { files: [], desktops: [tmp] }]) {
    await assert.rejects(resolveDesktopDrop(body, options), { status: 400 });
  }
  const invalid = ['', '.', '..', '../a', 'a\\b', 'C:a', '\\\\host\\share', 'a.txt:stream', 'a\0b', 'a\rb', 'a\u0085b', 'a\u202eb', 'a\u2029b', '\ud800',
    'Lpt¹.tmp', 'COM9 .txt', 'CONIN$', 'Nul.TXT', 'what?', 'a*', 'a.', 'a ', 'x'.repeat(256)].map(spec);
  invalid.push(null, { name: 'a', size: 2 }, { ...spec('a'), size: -1 }, { ...spec('a'), lastModified: 0.1 }, { ...spec('a'), path: tmp });
  while (invalid.length) {
    const files = invalid.splice(0, 16);
    assert.deepEqual(await resolveDesktopDrop({ files }, options), files.map(() => null));
  }
  assert.deepEqual(await resolveDesktopDrop({ files: [] }, options), []);
  if (!win) assert.deepEqual(await resolveDesktopDrop({ files: [spec('valid.exe')] }, options), [null]);
  assert.equal(calls, 0);
});

test('helper output is all-or-nothing UTF-8 JSON with aligned, safe paths', { skip: !win }, async () => {
  const name = '应用 𠮷.exe', p = `D:\\Program Files\\${name}`, seen = [];
  const files = [spec(name), null, spec('shortcut.lnk')];
  const decode = (output) => resolveDesktopDrop({ files }, { inspect: (asked) => { seen.push(asked); return output; } });
  assert.deepEqual(await decode(Buffer.from(JSON.stringify({ paths: [p, p] }))), [p, null, p]);
  assert.deepEqual(seen[0], [files[0], files[2]]);
  for (const bad of [[], { paths: p }, { paths: [p] }, { paths: [p, null], extra: 1 }, { paths: [p, 'file.txt'] },
    { paths: [p, 'D:\\bad.txt'] }, { paths: ['D:\\wrong.exe', null] }, { paths: ['\\\\server\\share\\' + name, null] },
    { paths: [p, 'D:\\NUL.txt\\bad.exe'] }, { paths: [p, 'D:\\x:stream.exe'] }]) {
    assert.deepEqual(await decode(Buffer.from(JSON.stringify(bad))), [null, null, null]);
  }
  assert.deepEqual(await decode(Buffer.from([0xff])), [null, null, null]);
});

function file(dir, name, bytes = 'fixture') {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name); fs.writeFileSync(p, bytes);
  fs.utimesSync(p, 1700000000.4568, 1700000000.4568); return p;
}
function metadata(p) {
  const s = fs.statSync(p, { bigint: true });
  return { name: path.basename(p), size: Number(s.size), lastModified: Number(s.mtimeNs / 1_000_000n) };
}
// Create real .lnk fixtures only under tmp; the .exe targets are inert data. No shell command contains fixture paths.
function shortcuts(links) {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // WScript.Shell's TargetPath setter loses names outside the active ANSI code page. Use the Unicode OS setter.
  const setup = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class Fixture {
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class Link {}
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ILink { // 17 unused IShellLinkW slots before SetPath
        void M0(); void M1(); void M2(); void M3(); void M4(); void M5(); void M6(); void M7(); void M8();
        void M9(); void M10(); void M11(); void M12(); void M13(); void M14(); void M15(); void M16();
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string target);
    }
    public static void Save(string file, string target) {
        var link = (ILink)new Link(); link.SetPath(target); ((IPersistFile)link).Save(file, true); Marshal.ReleaseComObject(link);
    }
}
'@
foreach ($pair in (ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())).links) { [Fixture]::Save($pair[0], $pair[1]) }`;
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(setup, 'utf16le').toString('base64')],
    { input: JSON.stringify({ links }), cwd: tmp, windowsHide: true, timeout: 12_000 });
}

test('real Windows desktop files, raw shortcut targets, ambiguity and bounded search', { skip: !win }, async () => {
  const user = path.join(tmp, 'OneDrive 本地', 'Desktop'), common = path.join(tmp, 'Public Desktop');
  const apps = path.join(tmp, 'Program Files 测试');
  const lookup = (...files) => resolveDesktopDrop({ files }, { desktops: [user, common] });
  const note = file(user, '项目 [one] $1.txt'), direct = file(common, '直接.exe');
  const exe = file(apps, "应用's 𠮷.exe"), lnk = path.join(common, '启动 快捷方式.lnk');
  const dupe = file(user, '同名.txt'); file(common, path.basename(dupe));
  const nested = file(path.join(user, 'sub'), 'not-on-desktop.exe');
  const outside = file(apps, 'outside.txt'), txtLink = path.join(user, 'document.lnk');
  const unreached = file(apps, 'behind-junction.exe'), junction = path.join(tmp, 'junction');
  fs.symlinkSync(apps, junction, 'junction');
  const jLink = path.join(user, 'junction.lnk'), broken = file(user, 'broken.lnk', 'not a shell link');
  shortcuts([[lnk, exe], [path.join(user, 'same target.lnk'), exe], [txtLink, outside], [jLink, path.join(junction, path.basename(unreached))]]);
  const n = metadata(note), e = metadata(exe), l = metadata(lnk);
  assert.deepEqual(await lookup(n, e, l, metadata(direct), metadata(dupe), metadata(txtLink), metadata(broken), metadata(jLink),
    metadata(nested), metadata(outside), metadata(unreached), { ...n, size: n.size + 1 }, { ...e, lastModified: e.lastModified + 1 },
    { ...l, lastModified: l.lastModified - 1 }, { ...e, name: e.name.toUpperCase() }, n),
  [note, exe, exe, direct, null, txtLink, broken, jLink, null, null, null, null, null, null, null, note]);
  assert.deepEqual(metadata(lnk), l, 'the resolver changed the shortcut');
  const other = file(path.join(tmp, 'different apps'), e.name);
  const otherLink = path.join(user, 'other copy.lnk'); shortcuts([[otherLink, other]]);
  assert.deepEqual(await lookup(e, l), [null, exe]); // distinct targets with identical metadata
  fs.rmSync(other); file(user, e.name);
  assert.deepEqual(await lookup(e, metadata(otherLink)), [null, otherLink]); // direct vs target ambiguity; stale shortcut falls back
  fs.rmSync(path.join(user, e.name));
  for (let i = 0; i < 65; i++) fs.copyFileSync(lnk, path.join(common, `${i}.lnk`));
  assert.deepEqual(await lookup(e), [null]); // no partial answer when the shortcut budget ran out
});

const listen = async (server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
function request(port, route, headers, body, finish = true) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method: body === undefined ? 'GET' : 'POST', headers,
      signal: AbortSignal.timeout(6000) }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; }); res.on('error', fail);
      res.on('end', () => {
        if (!finish) req.destroy();
        try { ok({ status: res.statusCode, data: JSON.parse(text) }); } catch (e) { fail(e); }
      });
    });
    req.on('error', fail); if (finish) req.end(body); else req.write(body);
  });
}
async function until(check) {
  for (const end = Date.now() + 12_000; Date.now() < end;) { const result = await check(); if (result) return result; await sleep(60); }
  assert.fail('temporary loopback console/relay did not become ready');
}

test('HTTP gate: local auth, origin, JSON, body limits; even an authenticated tunnel cannot resolve', async (t) => {
  const ra = await import('../src/web/remote-access.js');
  const { Registry, newToken } = await import('../src/console-relay/registry.js');
  const { createConsoleRelay } = await import('../src/console-relay/server.js');
  assert.equal(ra.remoteFile(), path.join(cfg, 'web-remote.json'));
  const dir = path.join(tmp, 'relay'), domain = 'console.test', handle = 'drop-test', host = `${handle}.${domain}`;
  Registry.create(dir, domain);
  const db = new Registry(dir), token = newToken(); db.issue(handle, token);
  const relay = createConsoleRelay({ registry: db, domain }); const relayPort = await listen(relay);
  let child, exited;
  t.after(async () => { child?.kill(); if (exited) await exited; await relay.shutdown(); db.close(); });
  ra.setPassword(randomUUID()); ra.writeRemote((d) => { d.enabled = true; });
  fs.writeFileSync(ra.relayFile(), JSON.stringify({ url: `http://127.0.0.1:${relayPort}`, token }));
  const remoteCookie = `__Host-cpremote=${ra.newSession({ remember: false, ip: '127.0.0.1', ua: 'test' }).token}`;
  const probe = http.createServer(), wanted = await listen(probe); await new Promise((ok) => probe.close(ok));
  const stateFile = path.join(cfg, 'web.json'); fs.writeFileSync(stateFile, JSON.stringify({ port: wanted }));
  const entry = fileURLToPath(new URL('../src/web/server.js', import.meta.url));
  child = spawn(process.execPath, [entry, '--serve'], { cwd: tmp, stdio: 'ignore', windowsHide: true }); exited = once(child, 'exit');
  const state = await until(() => { assert.equal(child.exitCode, null); const s = JSON.parse(fs.readFileSync(stateFile)); return s.pid === child.pid && s; });
  const route = '/api/desktop-drop', origin = `http://127.0.0.1:${state.port}`, cookie = `cpweb=${state.token}`;
  const headers = { origin, cookie, 'content-type': 'application/json' }, empty = '{"files":[]}';
  const local = (h, b = empty) => request(state.port, route, h, b);
  assert.equal((await local({ origin })).status, 401);
  const notify = '/api/notifications/test';
  assert.equal((await request(state.port, notify, { origin }, '{}')).status, 401);
  assert.equal((await request(state.port, notify, { ...headers, origin: 'https://other.invalid' }, '{}')).status, 403);
  assert.equal((await request(state.port, notify, headers, '{"body":"unexpected"}')).status, 400);
  const run = '/api/fs/run';
  assert.equal((await request(state.port, run, { origin }, '{}')).status, 401);
  assert.equal((await request(state.port, run, { ...headers, origin: 'https://other.invalid' }, '{}')).status, 403);
  assert.equal((await request(state.port, run, { ...headers, 'content-type': 'text/plain' }, '{}')).status, 415);
  assert.equal((await request(state.port, run, headers)).status, 404); // GET never starts an application
  assert.equal((await request(state.port, run, headers, '{}')).status, 400);
  assert.equal((await local({ ...headers, origin: 'https://other.invalid' })).status, 403);
  assert.equal((await local({ ...headers, 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })).status, 415);
  assert.equal((await local(headers, ' '.repeat(32 * 1024 + 1))).status, 413);
  assert.equal((await request(state.port, route, headers, '{', false)).status, 408);
  assert.equal((await local(headers, JSON.stringify({ files: Array(17).fill(null) }))).status, 400);
  assert.equal((await local(headers, '{')).status, 400);
  assert.deepEqual(await local(headers), { status: 200, data: { paths: [] } }); // no test ever scans a real desktop
  const remote = { host, origin: `https://${host}`, cookie: remoteCookie, 'content-type': 'application/json' };
  await until(async () => (await request(state.port, '/api/remote', { cookie })).data.tunnel?.status === 'online');
  assert.equal((await request(relayPort, '/api/ping', remote)).data.remote, true); // not just a forged tunnel header / failed auth
  assert.equal((await request(relayPort, notify, remote, '{}')).status, 403);
  assert.equal((await request(relayPort, run, remote, '{}')).status, 403);
  assert.equal((await request(relayPort, route, remote, empty)).status, 403);
  assert.equal((await request(relayPort, route, remote, '{')).status, 403); // refused BEFORE parsing the body
});

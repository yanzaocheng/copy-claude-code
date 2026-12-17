import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'sev.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `sev web` in the foreground, `-d` in the background, `web stop`: real console processes on a free port,
// with a configuration (and autostart folders) of their own.
test('sev web runs in the foreground, -d in the background, stop ends it', { timeout: 90_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-web-cli-'));
  const config = path.join(root, 'config');
  fs.mkdirSync(config);
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  fs.writeFileSync(path.join(config, 'web.json'), JSON.stringify({ port }));
  const env = { ...process.env, SEV_CONFIG_DIR: config, SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0',
    SEV_WEB_DETACH_MS: '1500', APPDATA: root, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root };
  delete env.CLAUDE_PRO_WEB_MODE; // (this test may itself run inside a console session)
  const children = [];
  t.after(async () => {
    for (const c of children) try { c.kill(); } catch { /* gone */ }
    try { process.kill(JSON.parse(fs.readFileSync(path.join(config, 'web.json'), 'utf8')).pid); } catch { /* not running */ }
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => resolve({ code, out }));
  });
  const ping = async () => {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(config, 'web.json'), 'utf8'));
      const res = await fetch(`http://127.0.0.1:${state.port}/api/ping`, { headers: { authorization: `Bearer ${state.token}` }, signal: AbortSignal.timeout(1000) });
      return res.ok ? await res.json() : null;
    } catch { return null; }
  };
  const until = async (check, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const v = await check();
      if (v) return v;
      await sleep(150);
    }
    return null;
  };
  // the foreground form, as from a terminal: webCommand with a terminal to hold it
  const foreground = () => {
    const script = `import { webCommand } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'web', 'server.js')).href)};
      process.exitCode = await webCommand(['--no-open'], { interactive: true });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.out = '';
    child.stdout.on('data', (d) => { child.out += d; });
    child.stderr.on('data', (d) => { child.out += d; });
    child.done = new Promise((resolve) => child.on('exit', resolve));
    return child;
  };

  // without a terminal (a script, a shortcut): started, not held, as before
  let r = await run(['web', '--no-open']);
  assert.equal(r.code, 0, r.out);
  assert.equal((await ping())?.mode, 'auto');
  assert.match(r.out, /Sev web console/);
  const asset = (url, headers) => fetch(`http://127.0.0.1:${port}${url}`, { headers });
  const manifest = await (await asset('/sev.webmanifest')).json();
  assert.equal(manifest.short_name, 'Sev');
  assert.deepEqual(await (await asset('/manifest.webmanifest')).json(), manifest);
  for (const icon of manifest.icons) {
    const res = await asset(icon.src);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), icon.type);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    assert.equal((await asset(icon.src, { 'if-none-match': res.headers.get('etag') })).status, 304);
  }
  assert.equal(await (await asset('/favicon.svg')).text(), await (await asset('/sev.svg')).text());
  // -d: the running console stays in the background from now on
  r = await run(['web', '-d', '--no-open']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /in the background/);
  assert.equal((await ping())?.mode, 'background');
  r = await run(['web', 'stop']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Stopped/);
  assert.equal(await ping(), null);
  r = await run(['web', 'stop']);
  assert.match(r.out, /not running/);

  // the foreground: held by its terminal; `-d` moves it to the background and lets the terminal go
  const holding = async () => { const p = await ping(); return p?.mode === 'foreground' && p.attached > 0 ? true : null; };
  let held = foreground();
  assert.equal(await until(holding), true, held.out);
  r = await run(['web', '--no-open']);
  assert.equal(r.code, 0);
  // (no terminal here: a second start reports the one running)
  assert.equal((await ping())?.mode, 'foreground');
  r = await run(['web', '-d', '--no-open']);
  assert.equal(r.code, 0, r.out);
  assert.equal(await held.done, 0);
  assert.match(held.out, /background now/);
  assert.equal((await ping())?.mode, 'background');
  await run(['web', 'stop']);
  assert.equal(await until(async () => ((await ping()) ? null : true)), true);

  // the terminal closed (its process ended without a word): the console ends after a moment
  held = foreground();
  assert.equal(await until(holding), true, held.out);
  held.kill();
  await held.done;
  assert.equal(await until(async () => ((await ping()) ? null : true), 10_000), true, 'the console should end when its terminal is gone');
});

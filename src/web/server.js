// The local web console (sev web, /web): a page on http://127.0.0.1:7878 that shows and edits what the
// terminal does (settings, providers, memory, extensions), every project's conversations, the usage, and the sessions
// running now, live, with a box to send them messages.
//
// One server for the user, shared by every session: `node server.js --serve`, started by the first /web
// (ensureWebServer). Its address and secret are in CONFIG_DIR/web.json (readable by the user alone); /web opens the
// page with the secret once, and the page keeps it as a cookie. It answers only on 127.0.0.1, only requests that name
// it as their host (no DNS rebinding), and changes only from its own page (Origin). It also runs the 后台会话, the
// sessions started from the page, in its own process (see host.js). How long it lives depends on how it was started
// (its mode): `sev web` in a terminal, as long as that terminal holds it (Ctrl+C, closing the window end it);
// `sev web -d`, until `sev web stop`; started by a session's /web, a shortcut or autostart before -d,
// until 30 minutes after the last page went away when it runs no session. It gives way to a newer one (another
// version, or its code changed in a source checkout) once its sessions are idle, handing them over.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from '../utils/proc.js';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR, VERSION, envSetting } from '../config.js';
import { writeJson } from '../utils/jsonfile.js';
import { machineName } from '../remote/peers.js';
import { autostartStatus, setAutostart, renewAutostart } from './autostart.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 7878;
// The project's page (package.json's repository, as a browser opens it): the console's menu links to it.
const REPO = (() => {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8')).repository;
    const url = String(typeof r === 'string' ? r : r?.url || '').replace(/^git\+/, '').replace(/\.git$/, '');
    return /^https:\/\//.test(url) ? url : null;
  } catch { return null; }
})();
const IDLE_MS = 30 * 60_000;
// a console in the foreground ends this long after its terminal let go (a restart on new code reattaches before)
const DETACH_MS = Number(envSetting(process.env, 'SEV_WEB_DETACH_MS')) || 15_000;
const MODES = ['foreground', 'background', 'auto'];
const BODY_LIMIT = 48 * 1024 * 1024; // (a message with six pictures of 5 MB, in base64)
const COOKIE = 'cpweb';
export const stateFile = () => path.join(CONFIG_DIR, 'web.json');

// __Host-: only the issued host can set it, not a page on a sibling subdomain. Plain on HTTP in loopback development.
const REMOTE_COOKIE = 'cpremote';
const remoteCookieName = (origin) => (String(origin).startsWith('https:') ? `__Host-${REMOTE_COOKIE}` : REMOTE_COOKIE);
// the page's script: ES modules in js/ (main.js starts it), each served as /js/<name>.js
const SCRIPTS = fs.readdirSync(path.join(HERE, 'js')).filter((f) => f.endsWith('.js')).map((f) => `js/${f}`);
// what the page loads when it opens a file or a terminal: CodeMirror and xterm.js, built by scripts/build-vendor.mjs
const VENDOR = (() => { try { return fs.readdirSync(path.join(HERE, 'vendor')).filter((f) => /\.(js|css)$/.test(f)).map((f) => `vendor/${f}`); } catch { return []; } })();
// Old URLs are still requested by previously installed PWAs. New resource names
// also bypass the old one-day cache on the first load after upgrading.
const PUBLIC_ASSETS = new Map([
  ['/sev.svg', ['sev.svg', 'image/svg+xml']],
  ['/sev.webmanifest', ['sev.webmanifest', 'application/manifest+json; charset=utf-8']],
  ...['192', '512', 'maskable'].map((size) => [`/sev-${size}.png`, [`sev-${size}.png`, 'image/png']]),
]);
const STATIC = {
  '/': ['page.html', 'text/html; charset=utf-8'],
  ...Object.fromEntries(SCRIPTS.map((f) => [`/${f}`, [f, 'text/javascript; charset=utf-8']])),
  ...Object.fromEntries(VENDOR.map((f) => [`/${f}`, [f, f.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8']])),
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  ...Object.fromEntries(PUBLIC_ASSETS),
};
for (const [old, current] of [['/favicon.svg', '/sev.svg'], ['/manifest.webmanifest', '/sev.webmanifest'],
  ...['192', '512', 'maskable'].map((size) => [`/icon-${size}.png`, `/sev-${size}.png`])]) {
  PUBLIC_ASSETS.set(old, PUBLIC_ASSETS.get(current));
}

// What the code of the console is: the version, and in a source checkout the times of its files, so that a server
// started by older code gives way to the new one.
export function codeStamp() {
  const routeFiles = fs.readdirSync(path.join(HERE, 'routes')).filter((f) => f.endsWith('.js')).map((f) => path.join('routes', f));
  const files = ['server.js', 'api.js', ...routeFiles, 'data.js', 'files.js', 'git.js', 'pty.js', 'remote-access.js', 'desktop-drop.js', 'desktop-drop.ps1', 'autostart.js', 'page.html', 'login.html', ...SCRIPTS, 'app.css', 'sev.svg', 'sev.webmanifest'].map((f) => path.join(HERE, f));
  files.push(path.join(HERE, '..', 'remote', 'live.js'), path.join(HERE, '..', 'remote', 'remote.js'), path.join(HERE, '..', 'core', 'session.js'), path.join(HERE, '..', 'providers', 'choices.js'), path.join(HERE, '..', 'config.js'), path.join(HERE, '..', 'updater.js'));
  const times = files.map((f) => { try { return Math.round(fs.statSync(f).mtimeMs); } catch { return 0; } });
  return `${VERSION}:${crypto.createHash('sha1').update(times.join(',')).digest('hex').slice(0, 10)}`;
}

// ---------------------------------------------------------------- the server

// The request's JSON. `limit`: the most it may be; `timeoutMs`: how long it may take to arrive (for requests of
// someone not logged in yet). A body over the limit is refused and no longer kept; the connection is cut a moment
// later, so that the answer (413) still gets out.
function readBody(req, { limit = BODY_LIMIT, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    const refuse = (message, status) => {
      if (!chunks) return;
      chunks = null;
      clearTimeout(timer);
      reject(Object.assign(new Error(message), { status }));
      setTimeout(() => req.destroy(), 1500).unref();
    };
    const timer = timeoutMs ? setTimeout(() => refuse('body too slow', 408), timeoutMs) : null;
    timer?.unref();
    req.on('data', (d) => {
      if (!chunks) return;
      size += d.length;
      if (size > limit) refuse('body too large', 413); else chunks.push(d);
    });
    req.on('end', () => {
      if (!chunks) return;
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve(undefined);
      try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
};
const equal = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function serve() {
  // the secret of the server before this one, when there was one: the page's cookie stays good across a restart
  const before = readState()?.token;
  const token = typeof before === 'string' && /^[\w-]{32}$/.test(before) ? before : crypto.randomBytes(24).toString('base64url');
  const code = codeStamp(); // the code this server runs (a later start compares it with the files as they are then)
  // The page as it was when this server started: a page read from disk at every load could be newer than the API
  // this process serves (an update or an edit waits for the sessions to be idle) and call routes it does not have.
  const pages = Object.fromEntries(Object.values(STATIC).map(([file]) => [file, fs.readFileSync(path.join(HERE, file))]));
  // (the vendor files are large and change only with a version of them: the browser keeps them, asking whether they
  // changed)
  const etags = Object.fromEntries([...VENDOR, ...new Set([...PUBLIC_ASSETS.values()].map(([file]) => file))].map((f) => [f, `"${crypto.createHash('sha1').update(pages[f]).digest('base64url').slice(0, 16)}"`]));
  const pty = await import('./pty.js');
  const { routes, useHost, subscribeWorkspace } = await import('./api.js');
  let lastDesktopTest = 0;
  const data = await import('./data.js');
  const ra = await import('./remote-access.js');
  const { SessionHost } = await import('./host.js');
  // the 后台会话 run here: a crash in one of them must not end the others (nor the console)
  let host = null;
  process.on('uncaughtException', (e) => host?.unexpected(e, 'uncaught exception'));
  process.on('unhandledRejection', (e) => host?.unexpected(e, 'unhandled rejection'));
  // 远程访问: what marks a request that came through the tunnel (made by this process to itself; never leaves it)
  const tunnelSecret = crypto.randomBytes(24).toString('base64url');
  let tunnel = null, tunnelRelay = null;
  data.purgeTrash();
  let port = PORT;
  let lastActivity = Date.now();
  let streams = 0;
  // How long it lives (see the top of this file). In the environment: the server a restart starts inherits it.
  let mode = MODES.includes(process.env.CLAUDE_PRO_WEB_MODE) ? process.env.CLAUDE_PRO_WEB_MODE : 'auto';
  const terminals = new Set(); // the /api/attach streams of the terminal running it in the foreground
  let detachTimer = null;
  const armDetach = (ms) => {
    clearTimeout(detachTimer);
    detachTimer = setTimeout(() => { if (mode === 'foreground' && !terminals.size) quit(); }, ms);
  };
  const setMode = (m) => {
    mode = m;
    process.env.CLAUDE_PRO_WEB_MODE = m;
    if (m !== 'foreground') clearTimeout(detachTimer);
    for (const res of terminals) res.write(`data: ${JSON.stringify({ mode, pid: process.pid })}\n\n`);
  };
  let quitting = false;
  // what the sessions have not written yet goes first; they come back at the next start (the list stays)
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    try { tunnel?.close(); } catch { /* gone */ }
    await Promise.race([host?.flush(), sleep(3000)]).catch(() => {});
    process.exit(0);
  };
  const hosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  const send = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(text);
  };

  // A running session by its peer id; one the console is taking up again (a hand-over) is waited for a moment.
  async function livePeer(peerId) {
    try { return data.findPeerById(peerId); } catch (e) {
      const peer = await host?.waitForPeer(peerId);
      if (peer) return peer;
      throw e;
    }
  }

  // POST /__login {password, remember}: the remote login page's form.
  async function remoteLogin(req, res, ip, origin) {
    if (!origin || String(req.headers.origin || '').toLowerCase() !== origin) return send(res, 403, { error: 'cross-site request refused' });
    const blocked = ra.loginBlocked(ip);
    if (blocked) return send(res, 429, { error: `密码错误次数太多，请 ${blocked} 分钟后再试` });
    // The attempt counts from here, before its body is read: requests held open together are not each a free guess.
    // The form is two short fields: anything larger, slower or not JSON is a failed attempt too.
    const done = ra.loginBegin(ip);
    const ua = req.headers['user-agent'];
    let body;
    try { body = (await readBody(req, { limit: 4096, timeoutMs: 10_000 })) || {}; } catch (e) {
      ra.loginFailed(ip);
      done();
      return send(res, e.status || 400, { error: 'bad request' }, { connection: 'close' });
    }
    let passed = false;
    try { passed = Boolean(ra.readRemote().enabled) && ra.checkPassword(String(body.password || '')); } finally { if (!passed) ra.loginFailed(ip); done(); }
    if (!passed) {
      ra.noteLogin({ ip, ua, ok: false });
      await new Promise((r) => setTimeout(r, 600)); // a little slower for each guess
      return send(res, 401, { error: '密码不对' });
    }
    ra.loginPassed(ip);
    ra.noteLogin({ ip, ua, ok: true });
    const { token: value, maxAge } = ra.newSession({ remember: Boolean(body.remember), ip, ua });
    return send(res, 200, { ok: true }, { 'set-cookie': `${remoteCookieName(origin)}=${value}; Path=/; HttpOnly; SameSite=Lax${origin.startsWith('https:') ? '; Secure' : ''}${maxAge ? `; Max-Age=${maxAge}` : ''}` });
  }

  function remoteView(remote) {
    const d = ra.readRemote(), relay = ra.readRelay();
    const hasPassword = ra.hasPassword(d);
    const error = !relay ? ra.NEEDS_RELAY : !hasPassword ? '需要设置远程访问密码' : null;
    const now = Date.now();
    return {
      enabled: Boolean(d.enabled), hasPassword, minPassword: ra.MIN_PASSWORD,
      relayConfigured: Boolean(relay), relayUrl: !remote && relay ? relay.relayUrl : null, canConfigureRelay: !remote,
      tunnel: d.enabled && !error && ra.sameRelay(tunnelRelay, relay) && tunnel ? tunnel.state :
        { status: !d.enabled ? 'off' : error ? 'error' : 'connecting', host: null, since: null, error: d.enabled ? error : null },
      sessions: Object.entries(d.sessions || {}).filter(([, s]) => s.expires > now).map(([id, s]) => ({ id, created: s.created, lastSeen: s.lastSeen, expires: s.expires, ip: s.ip, ua: s.ua, remember: s.remember })),
      logins: (d.logins || []).slice(0, 15),
    };
  }

  // Settings may change in a terminal as well as in this process. No credential (including an enabled legacy
  // installation) means no outbound connection at all. Never replace the password, sessions or desired toggle here.
  function syncTunnel(force = false) {
    const d = ra.readRemote();
    const relay = d.enabled && ra.hasPassword(d) ? ra.readRelay() : null;
    if (!force && ra.sameRelay(relay, tunnelRelay)) return;
    tunnel?.close();
    tunnelRelay = relay;
    tunnel = relay ? new ra.TunnelClient({ ...relay, localPort: port, secret: tunnelSecret }) : null;
  }

  const server = http.createServer(async (req, res) => {
    lastActivity = Date.now();
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    // only requests for this server by its own name: a page elsewhere cannot reach it through a name that points here
    if (!hosts().has(String(req.headers.host || '').toLowerCase())) return send(res, 421, { error: 'wrong host' });
    let url;
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw new Error();
      url = new URL(req.url, `http://127.0.0.1:${port}`);
    } catch { return send(res, 400, { error: 'bad request' }); }
    // Tunneled requests never use local auth, even if they happen to supply its cookie or bearer.
    const remote = req.headers['x-cpweb-tunnel'] !== undefined;
    if (remote && !(equal(req.headers['x-cpweb-tunnel'], tunnelSecret) && req.socket.remoteAddress === '127.0.0.1')) return send(res, 403, { error: 'invalid tunnel' });
    // TunnelClient pins this origin to the host issued for the currently authenticated relay credential.
    const remoteOrigin = remote ? String(req.headers['x-cpweb-origin'] || '').toLowerCase() : '';
    const ip = remote ? String(req.headers['x-cpweb-ip'] || '') : '127.0.0.1';
    try {
      if (remote) {
        const d = ra.readRemote();
        if (!d.enabled || !ra.hasPassword(d) || !ra.sameRelay(tunnelRelay, ra.readRelay()) || !tunnel?.state.host || req.headers['x-cpweb-host'] !== tunnel.state.host) return send(res, 403, { error: '远程访问未连接' });
      }
      if (req.method === 'GET' && PUBLIC_ASSETS.has(url.pathname)) {
        const [file, type] = PUBLIC_ASSETS.get(url.pathname);
        const headers = { 'cache-control': 'no-cache', etag: etags[file] };
        if (req.headers['if-none-match'] === etags[file]) { res.writeHead(304, headers); return res.end(); }
        res.writeHead(200, { 'content-type': type, ...headers });
        return res.end(pages[file]);
      }
      if (remote) {
        if (url.pathname === '/__login' && req.method === 'POST') return remoteLogin(req, res, ip, remoteOrigin);
        const session = ra.validSession(cookieOf(req, remoteCookieName(remoteOrigin)));
        if (!session) {
          if (url.pathname.startsWith('/api/')) return send(res, 401, { error: '请先登录', login: true });
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'" });
          return res.end(fs.readFileSync(path.join(HERE, 'login.html')));
        }
        if (req.method !== 'GET' && req.method !== 'HEAD' && (!remoteOrigin || String(req.headers.origin || '').toLowerCase() !== remoteOrigin)) return send(res, 403, { error: 'cross-site request refused' });
        if (url.pathname === '/api/logout' && req.method === 'POST') {
          ra.endSession(cookieOf(req, remoteCookieName(remoteOrigin)));
          return send(res, 200, { ok: true }, { 'set-cookie': `${remoteCookieName(remoteOrigin)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${remoteOrigin.startsWith('https:') ? '; Secure' : ''}` });
        }
      }
      // Whether this is the console that holds the secret, asked before Sev sends it here (someone else may be
      // listening on the port of a console that has ended): the answer proves it without giving it away.
      if (!remote && url.pathname === '/api/hello' && req.method === 'GET') {
        const n = url.searchParams.get('n') || '';
        if (!/^[\w-]{16,64}$/.test(n)) return send(res, 400, { error: 'bad request' });
        return send(res, 200, { proof: consoleProof(token, n) });
      }
      // a log-in link of /web: once, for a few minutes (the secret itself is never in an address, which other users of the
      // computer could see in the browser's command line), kept as a cookie, then out of the address
      if (!remote && req.method === 'GET' && url.pathname === '/' && url.searchParams.has('c')) {
        const until = linkCodes.get(url.searchParams.get('c'));
        linkCodes.delete(url.searchParams.get('c'));
        if (!until || until < Date.now()) return send(res, 403, { error: '链接已失效：请在 Sev 里重新运行 /web' });
        res.writeHead(302, { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`, 'cache-control': 'no-store' });
        return res.end();
      }
      // (the secret in the address: the links of Sev 0.18 and before)
      if (!remote && req.method === 'GET' && url.pathname === '/' && url.searchParams.has('t')) {
        if (!equal(url.searchParams.get('t'), token)) return send(res, 403, { error: '链接已失效：请在 Sev 里重新运行 /web' });
        res.writeHead(302, { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`, 'cache-control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        if (etags[file]) {
          if (req.headers['if-none-match'] === etags[file]) { res.writeHead(304, { etag: etags[file], 'cache-control': 'no-cache' }); return res.end(); }
          res.writeHead(200, { 'content-type': type, etag: etags[file], 'cache-control': 'no-cache' });
          return res.end(pages[file]);
        }
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'" });
        return res.end(pages[file]);
      }
      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
      const bearer = !remote && equal(String(req.headers.authorization || '').replace(/^Bearer /, ''), token);
      const authed = remote || bearer || equal(cookieOf(req, COOKIE), token);
      if (!authed) return send(res, 401, { error: '需要从 Sev 打开：在会话里输入 /web，或运行 sev web' });
      // the cookie lives on while the page is used (an installed app opens at / and has no ?t= to renew it)
      if (!remote && !bearer && url.pathname === '/api/ping') res.setHeader('set-cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`);
      // (a request with the secret in its header is Sev's, not a page's: no cross-site question)
      if (!remote && !bearer && req.method !== 'GET' && req.method !== 'HEAD') {
        // a change only from the console's own page
        if (!origins().has(String(req.headers.origin || '').toLowerCase())) return send(res, 403, { error: 'cross-site request refused' });
        if (req.headers['content-length'] && req.headers['content-length'] !== '0' && !/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return send(res, 415, { error: 'JSON body required' });
      }
      if (url.pathname === '/api/notifications/test' && req.method === 'POST') {
        if (remote) return send(res, 403, { error: '只能在本机测试桌面通知' });
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON body required' });
        const body = await readBody(req, { limit: 128, timeoutMs: 3000 });
        if (Object.keys(body || {}).length) return send(res, 400, { error: '测试通知不接受自定义内容' });
        if (Date.now() - lastDesktopTest < 3000) return send(res, 429, { error: '请稍后再试' });
        lastDesktopTest = Date.now();
        const { sendDesktopNotification } = await import('../session/desktop-notifications.js');
        await sendDesktopNotification({ id: crypto.randomUUID(), status: 'test' });
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/api/fs/run' && req.method === 'POST') {
        if (remote) return send(res, 403, { error: '只能从本机控制台启动程序' });
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON body required' });
      }
      if (url.pathname === '/api/desktop-drop' && req.method === 'POST') {
        if (remote) return send(res, 403, { error: '只能在本机控制台解析桌面文件' });
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON body required' });
        const body = await readBody(req, { limit: 32 * 1024, timeoutMs: 3000 });
        const { resolveDesktopDrop } = await import('./desktop-drop.js');
        return send(res, 200, { paths: await resolveDesktopDrop(body) });
      }
      // a log-in link (see /?c=), for Sev on this computer
      if (url.pathname === '/api/link' && req.method === 'POST') {
        if (!bearer) return send(res, 403, { error: 'Sev only' });
        for (const [c, until] of linkCodes) if (until < Date.now()) linkCodes.delete(c);
        if (linkCodes.size > 100) linkCodes.clear();
        const c = crypto.randomBytes(18).toString('base64url');
        linkCodes.set(c, Date.now() + 10 * 60_000);
        return send(res, 200, { code: c });
      }
      // (`hosted` counts the sessions being taken up too: a console starting with new code must not take it for idle)
      if (url.pathname === '/api/ping') return send(res, 200, { ok: true, version: VERSION, code, pid: process.pid, machine: machineName(), repo: REPO, remote, mode, attached: terminals.size, hosted: host ? host.size + host.launching + (host.recovering ? 1 : 0) : 0, pending: host?.pendingUpdate() || null });
      // `sev web` in the foreground holds this open: when its terminal lets go, the console ends with it
      if (url.pathname === '/api/attach' && req.method === 'GET') {
        if (!bearer) return send(res, 403, { error: 'Sev only' });
        terminals.add(res);
        clearTimeout(detachTimer);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ mode, pid: process.pid })}\n\n`);
        const beat = setInterval(() => res.write(': ping\n\n'), 20_000);
        res.once('close', () => {
          clearInterval(beat);
          terminals.delete(res);
          lastActivity = Date.now();
          if (mode === 'foreground' && !terminals.size) armDetach(DETACH_MS);
        });
        return;
      }
      // `sev web -d` while it runs: it stays in the background from now on
      if (url.pathname === '/api/mode' && req.method === 'POST') {
        if (!bearer) return send(res, 403, { error: 'Sev only' });
        const body = (await readBody(req, { limit: 1024 })) || {};
        if (body.mode !== 'background') return send(res, 400, { error: 'unknown mode' });
        setMode('background');
        return send(res, 200, { mode });
      }
      // `sev web stop`, Ctrl+C in its terminal
      if (url.pathname === '/api/quit' && req.method === 'POST') {
        if (!bearer) return send(res, 403, { error: 'Sev only' });
        const busy = host ? [...host.sessions].filter((a) => a.isTurnRunning?.()).length : 0;
        send(res, 200, { ok: true, busy });
        setTimeout(quit, 50);
        return;
      }
      // a newer console was started (ensureWebServer): this one gives way once its sessions are idle
      if (url.pathname === '/api/handover' && req.method === 'POST') { host?.requestHandover(); return send(res, 200, { ok: true }); }
      // 远程访问's own settings: on or off, the password, the devices logged in, the recent logins
      if (url.pathname === '/api/remote' && req.method === 'GET') return send(res, 200, remoteView(remote));
      if (url.pathname === '/api/remote/relay' && req.method === 'POST') {
        if (remote) return send(res, 403, { error: '只能在本机控制台配置独立中继' });
        const body = await readBody(req, { limit: 4096, timeoutMs: 10_000 });
        const prefix = await ra.configureRelay({ url: body?.url, token: body?.token });
        syncTunnel(true);
        return send(res, 200, prefix);
      }
      // 开机自动启动 (on the 远程访问 page): the console started at log-in
      if (url.pathname === '/api/autostart' && req.method === 'GET') return send(res, 200, autostartStatus());
      if (url.pathname === '/api/autostart' && req.method === 'POST') {
        const body = (await readBody(req)) || {};
        try { return send(res, 200, await setAutostart(body.enabled === true)); } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (url.pathname === '/api/remote/handle' && req.method === 'GET') return send(res, 200, await ra.addressPrefix(ra.readRelay()));
      if (url.pathname === '/api/remote/handle' && req.method === 'POST') {
        if (remote) return send(res, 403, { error: '只能在本机控制台修改域名前缀' });
        const { handle } = (await readBody(req, { limit: 1024 })) || {};
        if (typeof handle !== 'string' || !handle) return send(res, 400, { error: '需要填写域名前缀' });
        const prefix = await ra.renameHandle(handle);
        syncTunnel(true);
        return send(res, 200, prefix);
      }
      if (url.pathname === '/api/remote' && req.method === 'POST') {
        const body = (await readBody(req, { limit: 64 * 1024 })) || {};
        // No alternate way to set a relay, target or prefix, including through an already authenticated tunnel.
        if (Object.keys(body).some((k) => !['enabled', 'password', 'logoutAll'].includes(k))) return send(res, remote ? 403 : 400, { error: '请在本机通过独立中继设置配置地址或域名前缀' });
        if (body.enabled === true && !ra.readRelay()) return send(res, 409, { error: ra.NEEDS_RELAY });
        if (typeof body.password === 'string' && body.password) {
          try { ra.setPassword(body.password); } catch (e) { return send(res, 400, { error: e.message }); }
        }
        if (typeof body.enabled === 'boolean') ra.setEnabled(body.enabled);
        if (body.logoutAll) ra.endAllSessions();
        syncTunnel();
        return send(res, 200, remoteView(remote));
      }

      // an image of a running session's conversation, from its peer server
      const liveImage = /^\/api\/live\/([0-9a-f]{12})\/image\/(\d+)$/.exec(url.pathname);
      if (liveImage && req.method === 'GET') {
        const peer = await livePeer(liveImage[1]);
        const upstream = http.get({ host: '127.0.0.1', port: peer.port, path: `/image/${liveImage[2]}`, headers: { authorization: `Bearer ${peer.token}` } }, (up) => {
          if (up.statusCode !== 200) { up.resume(); return send(res, 404, { error: 'no such image' }); }
          res.writeHead(200, { 'content-type': up.headers['content-type'] || 'application/octet-stream', 'cache-control': 'private, max-age=3600' });
          up.pipe(res);
        });
        upstream.on('error', () => { if (!res.headersSent) send(res, 502, { error: '连不上这个会话' }); else res.end(); });
        return;
      }
      // a running session's live view: its peer server's event stream, passed through
      const live = /^\/api\/live\/([0-9a-f]{12})\/events$/.exec(url.pathname);
      if (live && req.method === 'GET') {
        let upstream, upstreamResponse, counted = false;
        res.once('close', () => {
          if (counted) { streams--; lastActivity = Date.now(); }
          upstreamResponse?.destroy();
          upstream?.destroy();
        });
        const peer = await livePeer(live[1]);
        if (res.destroyed || res.writableEnded) return;
        upstream = http.get({ host: '127.0.0.1', port: peer.port, path: '/events', headers: { authorization: `Bearer ${peer.token}` } }, (up) => {
          upstreamResponse = up;
          if (res.destroyed || res.writableEnded) { up.destroy(); return; }
          if (up.statusCode !== 200) { up.resume(); return send(res, up.statusCode === 404 ? 409 : 502, { error: up.statusCode === 404 ? '这个会话的 Sev 版本较旧，不支持实时查看' : '会话没有回应' }); }
          streams++;
          counted = true;
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write('retry: 2000\n\n');
          up.pipe(res);
          up.on('error', () => res.end());
        });
        upstream.on('error', () => {
          if (res.destroyed || res.writableEnded) return;
          if (!res.headersSent) send(res, 502, { error: '连不上这个会话' }); else res.end();
        });
        return;
      }

      // a terminal of the page's panel: its screen, then its output, from the terminal host (pty.js)
      const termEvents = /^\/api\/terminals\/([0-9a-f]{12})\/events$/.exec(url.pathname);
      if (termEvents && req.method === 'GET') {
        return pty.pipeTerminalEvents(termEvents[1], res, { opened: () => { streams++; }, closed: () => { streams--; lastActivity = Date.now(); } });
      }
      // the sidebar's global event stream: pushes workspace/session changes instead of polling every 5s
      if (url.pathname === '/api/workspace/events' && req.method === 'GET') {
        return subscribeWorkspace(res, { opened: () => { streams++; }, closed: () => { streams--; lastActivity = Date.now(); } });
      }

      for (const [method, pattern, handler] of routes) {
        if (method !== req.method) continue;
        const m = pattern.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' || method === 'DELETE' ? undefined : await readBody(req);
        const result = await handler(req, m.slice(1).map(decodeURIComponent), body, url);
        if (result?.raw) {
          const { type, data: payload, name, headers } = result.raw;
          res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...(name ? { 'content-disposition': `attachment; filename="${name}"` } : {}), ...headers });
          return res.end(payload);
        }
        return send(res, 200, result ?? {});
      }
      return send(res, 404, { error: `${req.method} ${url.pathname} is not part of the console` });
    } catch (e) {
      if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
      return send(res, e.status || 500, { ...(e.data && typeof e.data === 'object' ? e.data : {}), error: e.message || String(e) });
    }
  });

  // 7878, or the port the server before this one had (it may still be letting go of it for a moment: tried for 3 s),
  // else any port
  const wanted = Number(readState()?.port) || PORT;
  const listen = (p) => new Promise((resolve, reject) => {
    const onError = (e) => { server.off('listening', onListening); reject(e); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(p, '127.0.0.1');
  });
  let bound = false;
  for (const p of [...new Set([wanted, PORT])]) {
    for (let i = 0; i < 15 && !bound; i++) {
      try { await listen(p); bound = true; } catch (e) {
        if (e.code !== 'EADDRINUSE') throw e;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (bound) break;
  }
  if (!bound) await listen(0);
  port = server.address().port;
  const state = { pid: process.pid, port, token, version: VERSION, code, startedAt: Date.now() };
  writeJson(stateFile(), state, { mode: 0o600 });

  syncTunnel();
  setInterval(syncTunnel, 3000).unref();

  // Its code changed (an update, an edit in a source checkout, see SessionHost.watch), or a session asked for a
  // restart: once the sessions are idle a new server takes over, on the same port and with the same secret (an open
  // page keeps working, with the new page code, read from disk at every load), and takes the sessions up again.
  host = new SessionHost({
    restartProcess: () => {
      tunnel?.close();
      server.close();
      server.closeAllConnections?.();
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve'], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
      child.on('error', () => {});
      child.unref();
      setTimeout(() => process.exit(0), 200);
    },
  });
  useHost(host);
  host.watch();
  host.recover().catch((e) => host.log(e, 'recover'));
  // the terminal that started it in the foreground attaches within a moment (after a restart too)
  if (mode === 'foreground') armDetach(60_000);
  // an autostart entry of an older version: started in the background (-d) from the next log-in
  renewAutostart().catch(() => {});

  // (web.json stays: the next server takes its secret over, so that the page's cookie still works; the list of
  // sessions stays too: the next server brings them back)
  // with 远程访问 on, or a session running, it stays (a phone may come any time); in the background or the
  // foreground, until it is stopped
  setInterval(() => { if (mode === 'auto' && !streams && !tunnel && !host.size && Date.now() - lastActivity > IDLE_MS) quit(); }, 60_000).unref();
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
}

// ---------------------------------------------------------------- starting it, from a session or the command line

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return null; }
}

// Protocol label shared with consoles that were already running before the rename.
const consoleProof = (token, n) => crypto.createHmac('sha256', token).update(`claude-pro console ${n}`).digest('base64url');
const linkCodes = new Map(); // one-time log-in codes -> until when

// Whether the console of web.json is listening on its port: the one that holds its secret (see /api/hello), or, for a
// console of Sev 0.18 and before, which does not answer that, one whose process is this user's. Nothing is sent
// to the port before (another user of the computer may listen there once the console has ended).
export async function consoleIsOurs(state) {
  if (!Number.isInteger(state?.port) || state.port < 1 || state.port > 65535 || !state.token) return false;
  const n = crypto.randomBytes(18).toString('base64url');
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/api/hello?n=${n}`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
    if (res.ok) return equal(String((await res.json())?.proof || ''), consoleProof(state.token, n));
    if (res.status !== 401) return false;
  } catch { return false; }
  try { process.kill(state.pid, 0); return true; } catch { return false; }
}

async function ping(state) {
  if (!(await consoleIsOurs(state))) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/api/ping`, { redirect: 'error', headers: { authorization: `Bearer ${state.token}` }, signal: AbortSignal.timeout(1500) });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The running console, started (or restarted, when it is older code) if need be, in `mode` when it is started here.
// Resolves with {url, port, started, mode, state}: `url` opens the page logged in.
export async function ensureWebServer({ mode = 'auto' } = {}) {
  let state = readState();
  let alive = state ? await ping(state) : null;
  if (alive && alive.code !== codeStamp()) {
    if (alive.hosted) {
      // it runs sessions: they are not cut off, it gives way once they are idle, handing them over (it is used meanwhile)
      await fetch(`http://127.0.0.1:${state.port}/api/handover`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${state.token}` }, signal: AbortSignal.timeout(1500) }).catch(() => {});
    } else {
      try { process.kill(alive.pid); } catch { /* gone already */ }
      await sleep(300);
      alive = null;
    }
  }
  let started = false;
  // one start at a time: sessions that start together (a terminal restoring its tabs, an update) would each start one
  if (!alive) {
    const lock = path.join(CONFIG_DIR, 'web-start.lock');
    const take = () => { try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); return true; } catch { return false; } };
    let mine = take();
    if (!mine) {
      for (const until = Date.now() + 10_000; !alive && Date.now() < until;) {
        await sleep(250);
        state = readState();
        if (state) alive = await ping(state);
      }
      if (!alive) { try { fs.rmSync(lock, { force: true }); } catch { /* not there */ } mine = take(); }
    }
    if (!alive) {
      try { alive = await startConsole(mode); started = true; } finally { if (mine) try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } }
      state = readState();
    }
  }
  let code = null;
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/api/link`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${state.token}` }, signal: AbortSignal.timeout(1500) });
    if (res.ok) code = (await res.json()).code;
  } catch { /* an older console: the secret in the link */ }
  return { url: `http://127.0.0.1:${state.port}/?${code ? `c=${code}` : `t=${state.token}`}`, port: state.port, started, mode: alive?.mode || null, state };
}

// A console of this code, started: resolves with its ping once it answers.
async function startConsole(mode = 'auto') {
  const env = { ...process.env, FORCE_COLOR: '1', CLAUDE_PRO_WEB_MODE: mode }; // (FORCE_COLOR: the tool headers it renders keep their colours for the page)
  delete env.NO_COLOR;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve'], { detached: true, stdio: 'ignore', windowsHide: true, env });
  child.on('error', () => {});
  child.unref();
  const until = Date.now() + 8000;
  for (;;) {
    await sleep(150);
    const state = readState();
    let alive;
    if (state?.pid === child.pid && (alive = await ping(state))) return alive;
    if (Date.now() > until) throw new Error('the web console did not start (see whether port 7878 or the config directory is usable)');
  }
}

// The page in the user's browser.
// `app`: in a window of its own, without the browser's tabs and address bar (Chrome's or Edge's --app), when there is
// one; else as any page.
export async function openBrowser(url, { app = false } = {}) {
  if (app) {
    try {
      const { browserExecutables } = await import('../browser/session.js');
      const exe = browserExecutables().find((p) => p && fs.existsSync(p));
      if (exe) {
        const child = spawn(exe, [`--app=${url}`], { detached: true, stdio: 'ignore', windowsHide: false });
        child.on('error', () => {});
        child.unref();
        return true;
      }
    } catch { /* the default browser then */ }
  }
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

const bearer = (state) => ({ authorization: `Bearer ${state.token}` });

// The console asked to end (falls back to ending its process: a console of an older version has no /api/quit), then
// waited for. Returns how many sessions were in the middle of a task.
async function quitConsole(state, alive) {
  let busy = 0;
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/api/quit`, { method: 'POST', redirect: 'error', headers: bearer(state), signal: AbortSignal.timeout(3000) });
    if (res.ok) busy = Number((await res.json()).busy) || 0;
    else try { process.kill(alive.pid); } catch { /* gone */ }
  } catch { try { process.kill(alive.pid); } catch { /* gone */ } }
  for (const until = Date.now() + 10_000; Date.now() < until && (await consoleIsOurs(state));) await sleep(200);
  return busy;
}

// `sev web stop`
async function stopConsole(out) {
  const state = readState();
  const alive = state ? await ping(state) : null;
  if (!alive) { out('The web console is not running.'); return 0; }
  const busy = await quitConsole(state, alive);
  out(`Stopped the web console.${busy ? ` ${busy} running task${busy > 1 ? 's were' : ' was'} interrupted; the sessions come back when it starts again.` : ''}`);
  return 0;
}

// `sev web` in the foreground: this process holds the console (/api/attach) until Ctrl+C, which stops it, or
// until the console ends or is moved to the background (`sev web -d`). A restart on new code is followed; a
// terminal that is closed lets go of the console, which then ends by itself (see DETACH_MS).
async function stayAttached(out) {
  let stopping = false;
  let ctrl = null;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    ctrl?.abort();
    out('Stopping the web console…');
    const state = readState();
    const alive = state ? await ping(state) : null;
    if (alive?.mode === 'foreground') {
      const busy = await quitConsole(state, alive);
      out(`Stopped.${busy ? ` ${busy} running task${busy > 1 ? 's were' : ' was'} interrupted; the sessions come back when it starts again.` : ''}`);
    }
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
  let pid = null;
  for (;;) {
    let mode = 'foreground';
    const state = readState();
    if (state && (await ping(state))) {
      ctrl = new AbortController();
      try {
        const res = await fetch(`http://127.0.0.1:${state.port}/api/attach`, { redirect: 'error', headers: bearer(state), signal: ctrl.signal });
        if (res.ok && res.body) {
          const decoder = new TextDecoder();
          let text = '';
          for await (const chunk of res.body) {
            text += decoder.decode(chunk, { stream: true });
            let end;
            while ((end = text.indexOf('\n\n')) >= 0) {
              const event = text.slice(0, end);
              text = text.slice(end + 2);
              const data = /^data: (.*)$/m.exec(event)?.[1];
              if (!data) continue;
              let info = {};
              try { info = JSON.parse(data); } catch { /* not ours */ }
              if (pid && info.pid && info.pid !== pid) out('The web console restarted with new code; still running here.');
              pid = info.pid || pid;
              mode = info.mode || mode;
              if (mode !== 'foreground') ctrl.abort();
            }
          }
        }
      } catch { /* it ended, restarts, or went to the background */ }
    }
    if (stopping) return new Promise(() => {}); // stop() ends the process
    if (mode !== 'foreground') { out('The web console runs in the background now (sev web stop ends it).'); return 0; }
    // gone: a restart on new code answers again within seconds
    let back = null;
    for (const until = Date.now() + 30_000; !back && Date.now() < until && !stopping;) {
      await sleep(500);
      const next = readState();
      back = next ? await ping(next) : null;
    }
    if (stopping) return new Promise(() => {});
    if (!back) { out('The web console has stopped.'); return 0; }
    if (back.mode !== 'foreground') { out('The web console runs in the background now (sev web stop ends it).'); return 0; }
  }
}

// sev web [-d] [--no-open | --app] | sev web stop
//   (none)  in the foreground: this terminal holds it, Ctrl+C stops it
//   -d      in the background, until `sev web stop` (autostart uses it)
//   --app   in a window of its own (the desktop shortcut of the install scripts): started as /web does, not held
// Without a terminal (a script, a shortcut, an older autostart entry) nothing holds it either: started as /web does.
export async function webCommand(argv = [], { interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY), out = (s) => process.stdout.write(`${s}\n`) } = {}) {
  if (argv[0] === 'stop') return stopConsole(out);
  const detach = argv.includes('-d') || argv.includes('--detach');
  const app = argv.includes('--app');
  const foreground = !detach && !app && interactive;
  try {
    const { url, port, started, mode, state } = await ensureWebServer({ mode: detach ? 'background' : foreground ? 'foreground' : 'auto' });
    let now = mode;
    if (detach && mode !== 'background') {
      const res = await fetch(`http://127.0.0.1:${port}/api/mode`, { method: 'POST', redirect: 'error', headers: { ...bearer(state), 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'background' }), signal: AbortSignal.timeout(3000) }).catch(() => null);
      if (res?.ok) now = 'background';
    }
    const open = !argv.includes('--no-open');
    if (open) await openBrowser(url, { app });
    const address = `http://127.0.0.1:${port}`;
    const link = `${open ? 'Opened it in your browser. ' : ''}Log-in link (keep it to yourself): ${url}`;
    if (foreground && started) {
      out(`Sev web console started in the foreground at ${address}`);
      out(link);
      out('Press Ctrl+C to stop it. To run it in the background instead: sev web -d');
      return await stayAttached(out);
    }
    if (foreground) out(`Sev web console is already running${now === 'foreground' ? ' (held by another terminal)' : ' in the background'} at ${address}`);
    else if (now === 'background') out(`Sev web console ${started ? 'started' : 'is running'} in the background at ${address}`);
    else out(`Sev web console ${started ? 'started' : 'is running'} at ${address}`);
    out(link);
    if (foreground || now === 'background') out('Stop it with: sev web stop');
    return 0;
  } catch (e) {
    process.stderr.write(`Could not start the web console: ${e.message}\n`);
    return 1;
  }
}

if (process.argv.includes('--serve') && process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  serve().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
}

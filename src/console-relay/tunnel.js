// A console dials OUT to this relay. Only authenticated computers are in groups; pending browser requests
// live on one particular connection (never migrate a request, session or stream to a replacement computer).
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { validHandle } from './registry.js';

const KiB = 1024, MiB = KiB * KiB;
const CHUNK = 256 * KiB, MAX_UPLOAD = 25 * MiB, MAX_DOWNLOAD = 64 * MiB;
const WS_BACKLOG = 8 * MiB, HTTP_BACKLOG = MiB, MAX_IN_FLIGHT = 64;
const ANSWER_MS = 60_000, IDLE_BODY_MS = 120_000;
const PC = /^[\w-]{6,64}$/, COOKIE = 'cp_pc';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameOwner = (a, b) => b && a.id === b.id && a.handle === b.handle && a.generation === b.generation;
class Refused extends Error {}

export function proxyHeader(name) {
  return /^(?:forwarded(?:$|-)|x-(?:forwarded|original-forwarded|proxy)(?:$|-)|via$|proxy(?:$|-)|cf-|x-accel-|x-envoy-|cdn-loop$|(?:x-real|x-client|true-client|client)-ip$|x-original-(?:host|url|uri)$|x-rewrite-url$)/i.test(name);
}
const hop = new Set(['host', 'connection', 'upgrade', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'expect']);
const connectionOptions = (v) => new Set(String(v || '').toLowerCase().split(',').map((s) => s.trim()));
const hidden = (k, options) => hop.has(k) || options.has(k) || proxyHeader(k) || k.startsWith('x-cpweb-') || k.startsWith('sec-websocket-');

// This is the web console, not a general reverse proxy. Don't give a PC Authorization, proxy metadata or
// unrecognized headers injected by other infrastructure. The client owns framing on its fresh local connection.
const browserHeaders = new Set(['accept', 'accept-language', 'content-type', 'cookie', 'if-none-match', 'last-event-id', 'origin', 'range', 'user-agent']);
function requestHeaders(req) {
  const out = Object.create(null), options = connectionOptions(req.headers.connection);
  for (const [k, v] of Object.entries(req.headers)) {
    if (!browserHeaders.has(k) || options.has(k)) continue;
    if (k === 'cookie') {
      // Cookie carries no Domain metadata. Only __Host- cookies are provably host-only in the browser
      // (the HTTPS console uses __Host-cpremote). Neither parent-domain cookies nor the relay's picker go to a PC.
      const safe = v.split(';').map((s) => s.trim()).filter((s) => s.startsWith('__Host-') && s.includes('='));
      if (safe.length) out.cookie = safe.join('; ');
    } else out[k] = v;
  }
  return out;
}

function responseHeaders(headers = {}) {
  if (!object(headers)) throw new Error('bad headers');
  const entries = Object.entries(headers);
  if (entries.length > 128) throw new Error('too many headers');
  const values = Object.create(null), out = Object.create(null);
  let bytes = 0, count = 0;
  for (const [name, value] of entries) {
    const k = name.toLowerCase();
    validateHeaderName(name);
    if (Object.hasOwn(values, k)) throw new Error('duplicate header');
    const list = Array.isArray(value) ? value : [value];
    if (Array.isArray(value) && (k !== 'set-cookie' || !list.length)) throw new Error('bad header array');
    for (const v of list) {
      if (typeof v !== 'string' || ++count > 128 || (bytes += k.length + v.length + 4) > 16 * KiB) throw new Error('bad header');
      validateHeaderValue(k, v);
    }
    values[k] = value;
  }
  const options = connectionOptions(values.connection);
  for (const [k, v] of Object.entries(values)) {
    if (hidden(k, options) || k === 'content-length' || k === 'set-cookie2' || k === 'clear-site-data') continue;
    if (k === 'set-cookie') {
      const safe = [].concat(v).filter((c) => !/;\s*domain\s*=/i.test(c) && !c.trimStart().startsWith(`${COOKIE}=`));
      if (safe.length) out[k] = safe;
    } else out[k] = v;
  }
  out['x-accel-buffering'] = 'no'; // in particular, flush SSE headers and events as they arrive
  const length = values['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) throw new Error('bad content length');
  return { headers: out, length: length === undefined ? null : Number(length) };
}

function decodeChunk(data) {
  if (typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(CHUNK / 3) || data.length % 4) throw new Error('bad chunk');
  const buf = Buffer.from(data, 'base64');
  // Buffer.from alone silently ignores invalid data and stray padding.
  if (buf.length > CHUNK || buf.toString('base64') !== data) throw new Error('bad base64');
  return buf;
}

function page(res, status, title, body = '') {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy(); // never signal successful EOF for an interrupted stream
  if (!res.req.complete) res.shouldKeepAlive = false;
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · claude-pro</title><style>:root{color-scheme:light dark}body{font:16px/1.6 system-ui,sans-serif;max-width:32em;margin:12vh auto;padding:1em}h1{font-size:1.4em}a{display:block;color:inherit;text-decoration:none;border:1px solid #8888;border-radius:.6em;margin:.6em 0;padding:.6em 1em}small{display:block;opacity:.75}</style><main><h1>${esc(title)}</h1>${body}</main></html>`);
}

function chooser(res, group, domain) {
  const pcs = [...group.computers.values()].map(({ computer, machine, version, since }) => `<a href="/__cp/use/${esc(computer)}"><strong>${esc(machine)}</strong><small>在线 · claude-pro ${esc(version)} · ${esc(new Date(since).toLocaleString('zh-CN', { hour12: false }))} 起</small></a>`);
  page(res, 200, '选择电脑', `<p>${esc(group.handle)}.${esc(domain)} 有 ${pcs.length} 台电脑在线：</p>${pcs.join('')}`);
}

function send(ws, msg, flushed) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const text = JSON.stringify(msg);
  if (ws.bufferedAmount + Buffer.byteLength(text) > WS_BACKLOG) { ws.terminate(); return false; }
  ws.send(text, (err) => { if (err) ws.terminate(); else flushed?.(); });
  return true;
}

// req, body*, end → PC; res, body*, end → browser. A browser disconnect, timeout or overflow cancels that id.
function forward(pc, req, res, ip, host) {
  if (pc.pending.size >= MAX_IN_FLIGHT) return page(res, 503, '这台电脑的请求太多，请稍后再试');
  if (Number(req.headers['content-length']) > MAX_UPLOAD) return page(res, 413, '请求内容太大');
  const id = pc.nextId++, ws = pc.ws, socket = req.socket;
  let uploaded = 0, downloaded = 0, expected = null, answered = false, sse = false, noBody = false, done = false;
  let timer = setTimeout(() => fail(504), ANSWER_MS).unref();

  function finish(abort) {
    if (done) return false;
    done = true;
    pc.pending.delete(id);
    clearTimeout(timer);
    req.off('data', upload).off('end', uploadEnd).off('error', gone);
    res.off('close', gone).off('error', gone);
    socket.off('close', gone);
    if (!req.readableEnded && !req.destroyed) {
      if (!req.complete) res.shouldKeepAlive = false;
      req.resume(); // stop forwarding an unfinished upload, even if the computer answered early
    }
    if (abort) send(ws, { t: 'abort', id });
    return true;
  }
  function fail(status, abort = true) {
    if (finish(abort)) page(res, status, status === 413 ? '请求内容太大' : status === 504 ? '这台电脑没有及时回应' : '与这台电脑的连接中断');
  }
  function gone() { finish(true); }
  function upload(chunk) {
    if ((uploaded += chunk.length) > MAX_UPLOAD) return fail(413);
    req.pause(); // no unbounded upload queue behind a slow WebSocket
    for (let i = 0; i < chunk.length; i += CHUNK) {
      const last = i + CHUNK >= chunk.length;
      if (!send(ws, { t: 'body', id, data: chunk.subarray(i, i + CHUNK).toString('base64') }, last ? () => { if (!done) req.resume(); } : undefined)) return fail(502, false);
    }
  }
  function uploadEnd() { if (!send(ws, { t: 'end', id })) fail(502, false); }
  function receive(msg) {
    if (msg.t === 'res') {
      if (answered || !Number.isInteger(msg.status) || msg.status < 200 || msg.status > 599) throw new Error('bad response head');
      const { headers, length } = responseHeaders(msg.headers);
      sse = /^text\/event-stream(?:\s*;|$)/i.test(headers['content-type'] || '');
      noBody = req.method === 'HEAD' || [204, 205, 304].includes(msg.status);
      expected = noBody ? 0 : length;
      if (!sse && expected > MAX_DOWNLOAD) return fail(502);
      res.writeHead(msg.status, headers);
      res.flushHeaders();
      answered = true;
      clearTimeout(timer);
      timer = setTimeout(() => fail(504), IDLE_BODY_MS).unref();
    } else if (!answered) throw new Error('missing response head');
    else if (msg.t === 'body') {
      if (noBody) throw new Error('unexpected body');
      const buf = decodeChunk(msg.data);
      downloaded += buf.length;
      if ((!sse && downloaded > MAX_DOWNLOAD) || (expected !== null && downloaded > expected) || res.writableLength + buf.length > HTTP_BACKLOG) return fail(502);
      res.write(buf);
      timer.refresh();
    } else if (expected !== null && expected !== downloaded) fail(502);
    else if (finish(!req.readableEnded)) res.end();
  }

  pc.pending.set(id, { receive, disconnected: () => fail(502, false) });
  // Pipelined ServerResponses need not have been assigned their socket yet when the browser disappears.
  socket.once('close', gone);
  req.once('error', gone);
  res.once('close', gone).once('error', gone);
  if (!send(ws, { t: 'req', id, method: req.method, path: req.url, headers: requestHeaders(req), ip, host, origin: `https://${host}` })) return fail(502, false);
  req.once('end', uploadEnd).on('data', upload);
}

export class ConsoleTunnels {
  constructor(registry, domain) {
    this.registry = registry;
    this.domain = domain;
    this.groups = new Map(); // authoritative handle -> immutable credential identity + online computers
    this.waiting = 0;
    this.waitingByIp = new Map();
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 384 * KiB, maxFragments: 1024, maxBufferedChunks: 4096, closeTimeout: 1000, allowSynchronousEvents: false });
    this.reaper = setInterval(() => {
      for (const handle of this.groups.keys()) {
        try { this.checkedGroup(handle); } catch { /* checkedGroup drops the group on lookup failure */ }
      }
    }, 5000).unref();
    this.heartbeat = setInterval(() => {
      for (const group of this.groups.values()) for (const pc of group.computers.values()) {
        if (!pc.alive || pc.ws.readyState !== WebSocket.OPEN) { pc.ws.terminate(); this.drop(pc); }
        else { pc.alive = false; pc.ws.ping(); }
      }
    }, 25_000).unref();
  }

  upgrade(req, socket, head, ip) {
    if (this.wss.clients.size >= 256 || this.waiting >= 32 || (this.waitingByIp.get(ip) || 0) >= 8) return false;
    // No asynchronous verifyClient: the limit check and reservation happen in the same turn.
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, ip));
    return true;
  }

  accept(ws, ip) {
    let pc = null, waiting = true;
    this.waiting++;
    this.waitingByIp.set(ip, 1 + (this.waitingByIp.get(ip) || 0));
    const hello = setTimeout(() => ws.close(4001, 'no hello'), 10_000).unref();
    const release = () => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(hello);
      this.waiting--;
      const n = this.waitingByIp.get(ip) - 1;
      if (n) this.waitingByIp.set(ip, n); else this.waitingByIp.delete(ip);
    };
    const reject = (code, reason) => { if (pc) this.disconnect(pc, code, reason); else ws.close(code, reason); };
    ws.on('error', () => { if (pc) this.drop(pc); ws.terminate(); });
    ws.on('close', () => { release(); if (pc) this.drop(pc); });
    ws.on('pong', () => { if (pc) pc.alive = true; });
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary || (!pc && data.length > 2048)) return reject(1008, 'invalid message');
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return reject(1007, 'invalid JSON'); }
      if (!object(msg)) return reject(1008, 'invalid message');
      if (!pc) {
        if (msg.t !== 'hello') return ws.close(4002, 'hello first');
        try { pc = this.register(ws, msg); } catch (e) {
          send(ws, { t: 'error', message: e instanceof Refused ? e.message : '中继暂时不可用' });
          return ws.close(e instanceof Refused ? 4003 : 1011, 'refused');
        }
        release();
        send(ws, { t: 'ready', host: `${pc.group.handle}.${this.domain}` });
        return;
      }
      try {
        if (!['res', 'body', 'end'].includes(msg.t) || !Number.isSafeInteger(msg.id) || msg.id < 1) throw new Error('invalid frame');
        pc.pending.get(msg.id)?.receive(msg); // a late answer after browser cancellation is normal
      } catch { this.disconnect(pc, 1008, 'invalid response'); }
    });
  }

  register(ws, msg) {
    const owner = typeof msg.token === 'string' && msg.token.length <= 256 && this.registry.getByToken(msg.token);
    if (!owner || typeof owner.id !== 'string' || !Number.isSafeInteger(owner.generation) || !validHandle(owner.handle)) throw new Refused('中继凭据无效或已停用');
    if (typeof msg.computer !== 'string' || !PC.test(msg.computer) || (msg.machine !== undefined && typeof msg.machine !== 'string') || (msg.version !== undefined && typeof msg.version !== 'string')) throw new Refused('电脑标识无效');
    for (const g of this.groups.values()) if ((g.handle === owner.handle || g.id === owner.id) && !sameOwner(g, owner)) this.retire(g, owner);
    const group = this.groups.get(owner.handle) || { id: owner.id, generation: owner.generation, handle: owner.handle, computers: new Map() };
    const previous = group.computers.get(msg.computer);
    if (!previous && group.computers.size >= 10) throw new Refused('最多 10 台电脑同时开启远程访问');
    this.registry.markSeen(group.id);
    if (!sameOwner(group, this.registry.getById(group.id))) throw new Refused('中继凭据或地址已更改');
    if (previous) this.disconnect(previous, 4004, 'computer replaced');
    const machine = (msg.machine || '').replace(/[^\p{L}\p{M}\p{N}_. -]/gu, '').slice(0, 40) || 'computer';
    const pc = { ws, group, computer: msg.computer, machine, version: (msg.version || '').slice(0, 40), since: Date.now(), alive: true, pending: new Map(), nextId: 1 };
    group.computers.set(pc.computer, pc);
    this.groups.set(group.handle, group);
    return pc;
  }

  drop(pc) {
    const g = pc.group;
    if (g.computers.get(pc.computer) === pc) g.computers.delete(pc.computer);
    if (!g.computers.size && this.groups.get(g.handle) === g) this.groups.delete(g.handle);
    for (const stream of pc.pending.values()) stream.disconnected();
  }
  disconnect(pc, code, reason) { this.drop(pc); pc.ws.close(code, reason); }
  retire(group, owner) {
    // On a rename the token still works: other PCs should rediscover the name on the normal (short) retry.
    const renamed = owner?.id === group.id && owner.handle !== group.handle;
    for (const pc of group.computers.values()) this.disconnect(pc, renamed ? 4006 : 4005, renamed ? 'handle changed' : 'credential changed');
  }

  checkedGroup(handle) {
    const group = this.groups.get(handle);
    if (!group) return null;
    let owner;
    try { owner = this.registry.getById(group.id); } finally {
      if (!sameOwner(group, owner)) this.retire(group, owner);
    }
    return sameOwner(group, owner) ? group : null;
  }

  serve(req, res, handle, path, ip) {
    // Fresh generation check immediately before *each* dispatch, not just at hello or on a timer.
    let group = this.checkedGroup(handle);
    const owner = this.registry.getByHandle(handle);
    if (group && !sameOwner(group, owner)) { this.retire(group, owner); group = null; }
    if (!owner || owner.handle !== handle) return page(res, 404, '没有这个控制台地址');
    const host = `${handle}.${this.domain}`;
    if (!group) return page(res, 503, '这台电脑不在线', `<p>${esc(host)} 现在没有电脑开启远程访问。</p>`);
    const pick = /^\/__cp\/use\/([\w-]{6,64})$/.exec(path);
    if (path === '/__cp/computers' || pick) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return page(res, 405, '不支持此请求方法');
      if (!pick || !group.computers.has(pick[1])) return chooser(res, group, this.domain);
      res.writeHead(302, { location: '/', 'set-cookie': `${COOKIE}=${pick[1]}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`, 'cache-control': 'no-store' });
      return res.end();
    }
    const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
    let pc = group.computers.get(cookie?.slice(COOKIE.length + 1));
    if (!pc) {
      if (group.computers.size > 1) return chooser(res, group, this.domain);
      pc = group.computers.values().next().value;
    }
    forward(pc, req, res, ip, host);
  }

  close() {
    if (!this.closing) {
      clearInterval(this.reaper);
      clearInterval(this.heartbeat);
      this.closing = new Promise((resolve) => this.wss.close(resolve));
      for (const group of this.groups.values()) for (const pc of group.computers.values()) this.drop(pc);
      for (const ws of this.wss.clients) ws.close(1001, 'relay stopping'); // includes pre-hello sockets
    }
    return this.closing;
  }
}

// 远程访问: a dedicated relay forwards browser traffic over an outbound WebSocket to this console. The relay is
// trusted with that traffic, but the password check, sessions and rate limits stay here (web-remote.json).
// Its operator-issued credential is separate from those settings and from all model provider credentials.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { CONFIG_DIR, VERSION, envSetting } from '../config.js';
import { writeJson } from '../utils/jsonfile.js';

export const remoteFile = () => path.join(CONFIG_DIR, 'web-remote.json');
export const relayFile = () => path.join(CONFIG_DIR, 'web-remote-relay.json');
export const NEEDS_RELAY = '需要配置独立中继';
export const MIN_PASSWORD = 10;
const SESSION_DAYS = 30;
const LOGINS_KEPT = 30;

export function readRemote() {
  try {
    const data = JSON.parse(fs.readFileSync(remoteFile(), 'utf8').replace(/^\uFEFF/, ''));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

export function writeRemote(mutate) {
  const data = readRemote();
  mutate(data);
  writeJson(remoteFile(), data, { pretty: true, mode: 0o600 });
  return data;
}

const scrypt = (password, salt) => crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('base64');

// A new password logs every device out.
export function setPassword(password) {
  if (String(password || '').length < MIN_PASSWORD) throw new Error(`密码至少 ${MIN_PASSWORD} 位`);
  const salt = crypto.randomBytes(16).toString('base64');
  return writeRemote((d) => { d.salt = salt; d.hash = scrypt(password, salt); d.sessions = {}; });
}

export function hasPassword(data = readRemote()) { return Boolean(data.salt && data.hash); }

export function checkPassword(password, data = readRemote()) {
  if (!hasPassword(data)) return false;
  const got = Buffer.from(scrypt(password, data.salt), 'base64');
  const want = Buffer.from(data.hash, 'base64');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// This computer's stable id in the relay's computer chooser.
export function computerId() {
  const data = readRemote();
  if (/^[\w-]{6,64}$/.test(data.computer || '')) return data.computer;
  const id = crypto.randomBytes(8).toString('hex');
  writeRemote((d) => { d.computer = id; });
  return id;
}

// Only ever parse an explicit origin. Do not let URL turn credentials, a path (even /..), escaped characters or
// a non-literal spelling of a loopback address into something that looks safe after normalization.
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const dnsLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const dnsName = (s) => typeof s === 'string' && s.length <= 253 && s.split('.').every((part) => dnsLabel.test(part));
const handleRule = /^[a-z][a-z0-9-]{1,18}[a-z0-9]$/;
function validIssuedHost(handle, domain) {
  if (typeof handle !== 'string' || !handleRule.test(handle) || !dnsName(domain) || !domain.includes('.') || isIP(domain)) return false;
  const host = `${handle}.${domain.toLowerCase()}`;
  // Also reject names that browsers cannot use as written (e.g. ambiguous numeric TLDs or invalid IDNA).
  try { return host.length <= 253 && new URL(`https://${host}`).hostname === host; } catch { return false; }
}
export const validRelayToken = (s) => typeof s === 'string' && s.length === 47 && /^cpr_[A-Za-z0-9_-]{43}$/.test(s);
export function normalizeRelayUrl(value) {
  const bad = () => problem('中继地址须为 HTTPS 源地址，不能包含账号、路径、查询或片段；开发时 HTTP 仅限回环 IP 字面量');
  if (typeof value !== 'string' || value.length > 512 || /\s/.test(value)) throw bad();
  const m = /^(https?):\/\/(\[[a-f\d:]+\]|[a-z\d.-]+)(?::(\d{1,5}))?\/?$/i.exec(value);
  if (!m || (m[3] && (+m[3] < 1 || +m[3] > 65535))) throw bad();
  const host = m[2].toLowerCase();
  if (host.startsWith('[') ? isIP(host.slice(1, -1)) !== 6 : !dnsName(host)) throw bad();
  let url;
  try { url = new URL(value); } catch { throw bad(); }
  const loopback = (isIP(host) === 4 && host.startsWith('127.')) || (host.startsWith('[') && url.hostname === '[::1]');
  if (url.protocol === 'http:' && !loopback) throw bad();
  if (!host.startsWith('[') && host !== url.hostname) throw bad();
  return url.origin;
}

// Private process-to-process configuration: a single atomic record, never included in an API response.
export function readRelay() {
  try {
    const { url, token } = JSON.parse(fs.readFileSync(relayFile(), 'utf8').replace(/^\uFEFF/, ''));
    return validRelayToken(token) ? { relayUrl: normalizeRelayUrl(url), token } : null;
  } catch { return null; }
}
export const sameRelay = (a, b) => a?.relayUrl === b?.relayUrl && a?.token === b?.token;
const assertCurrent = (relay) => { if (!sameRelay(relay, readRelay())) throw problem('中继配置已更改，请重新确认', 409); };

// Never surface upstream bodies, exception messages or redirect targets: even an error page may echo the bearer.
export async function addressPrefix(relay, handle = null, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (!relay || !validRelayToken(relay.token)) throw problem(NEEDS_RELAY, 409);
  const url = `${normalizeRelayUrl(relay.relayUrl)}/v1/console/handle`;
  if (handle !== null && (typeof handle !== 'string' || !handleRule.test(handle))) throw problem('域名前缀须为 3–20 个小写字母、数字或 -，字母开头且不以 - 结尾');
  let r;
  try {
    const timeout = AbortSignal.timeout(15_000);
    r = await fetchImpl(url, {
      method: handle === null ? 'GET' : 'POST', redirect: 'error', credentials: 'omit',
      headers: { authorization: `Bearer ${relay.token}`, ...(handle === null ? {} : { 'content-type': 'application/json' }) },
      ...(handle === null ? {} : { body: JSON.stringify({ handle }) }), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch { throw problem('连接独立中继失败（不接受重定向）', 502); }
  if (!r.ok) {
    r.body?.cancel().catch(() => {});
    if (r.status === 401 || r.status === 403) throw problem('中继拒绝授权，请检查专用令牌和操作权限', 403);
    if (r.status === 409) throw problem('域名前缀不可用', 409);
    if (r.status === 400) throw problem('中继拒绝了这个请求，请检查域名前缀', 400);
    throw problem('独立中继暂时不可用', 502);
  }
  const j = await r.json().catch(() => null);
  // The control origin and the public DNS zone need not be the same. Only take an issued DNS name, never a URL.
  if (!j || !validIssuedHost(j.handle, j.domain) || j.auto !== false || typeof j.canRename !== 'boolean' || (handle !== null && j.handle !== handle)) {
    throw problem('中继返回了无效的域名前缀或域名', 502);
  }
  return { handle: j.handle, domain: j.domain.toLowerCase(), auto: false, canRename: j.canRename };
}

export async function configureRelay({ url, token } = {}, options) {
  if (!validRelayToken(token)) throw problem('请填写运营方签发的专用中继令牌（不是模型 API Key）');
  const relayUrl = normalizeRelayUrl(url);
  const before = readRelay();
  if (before && before.relayUrl !== relayUrl && before.token === token) throw problem('更换中继地址须使用新中继签发的令牌，旧令牌不会发送', 409);
  const prefix = await addressPrefix({ relayUrl, token }, null, options);
  assertCurrent(before);
  writeJson(relayFile(), { url: relayUrl, token }, { pretty: true, mode: 0o600 });
  return prefix;
}

export async function renameHandle(handle) {
  const relay = readRelay();
  const prefix = await addressPrefix(relay);
  if (prefix.handle === handle) return prefix;
  if (!prefix.canRename) throw problem('运营方未允许修改域名前缀', 403);
  assertCurrent(relay);
  const next = await addressPrefix(relay, handle);
  assertCurrent(relay);
  return next;
}

export function setEnabled(on) {
  writeRemote((d) => {
    if (on && !readRelay()) throw problem(NEEDS_RELAY, 409);
    if (on && !hasPassword(d)) throw problem('先设一个远程访问密码');
    d.enabled = Boolean(on);
  });
}

// ---------------------------------------------------------------- logged-in devices

const hashToken = (secret) => crypto.createHash('sha256').update(secret).digest('base64url');

// A device that typed the password: the cookie's value ("<id>.<secret>"; only the secret's hash is kept).
export function newSession({ remember, ip, ua }) {
  const id = crypto.randomBytes(9).toString('base64url');
  const secret = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  writeRemote((d) => {
    d.sessions = Object.fromEntries(Object.entries(d.sessions || {}).filter(([, s]) => s.expires > now));
    d.sessions[id] = { hash: hashToken(secret), created: now, expires: now + (remember ? SESSION_DAYS : 1) * 86_400_000, remember: Boolean(remember), ip, ua: String(ua || '').slice(0, 200), lastSeen: now };
  });
  return { token: `${id}.${secret}`, maxAge: remember ? SESSION_DAYS * 86400 : null };
}

const seenWritten = new Map(); // id -> when lastSeen was last written (at most every 10 minutes)
export function validSession(token) {
  const [id, secret] = String(token || '').split('.');
  if (!id || !secret) return null;
  const s = readRemote().sessions?.[id];
  if (!s || s.expires < Date.now()) return null;
  const a = Buffer.from(hashToken(secret)), b = Buffer.from(String(s.hash || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() - (seenWritten.get(id) || 0) > 600_000) {
    seenWritten.set(id, Date.now());
    try { writeRemote((d) => { if (d.sessions?.[id]) d.sessions[id].lastSeen = Date.now(); }); } catch { /* next time */ }
  }
  return { id, ...s };
}

export function endSession(token) {
  const [id] = String(token || '').split('.');
  if (id) writeRemote((d) => { if (d.sessions) delete d.sessions[id]; });
}

export function endAllSessions() { writeRemote((d) => { d.sessions = {}; }); }

export function noteLogin({ ip, ua, ok }) {
  try {
    writeRemote((d) => {
      d.logins = [{ at: Date.now(), ip, ua: String(ua || '').slice(0, 200), ok: Boolean(ok) }, ...(d.logins || [])].slice(0, LOGINS_KEPT);
    });
  } catch { /* not recorded */ }
}

// Brute force: 5 wrong passwords from an address lock it for 15 minutes; 20 in an hour from anywhere lock all logins
// for the rest of that hour.
// An attempt counts while it is being made too (loginBegin): many requests opened together, their bodies held back,
// are not each a guess beyond the limit.
const failures = new Map(); // ip -> {count, until}
const pending = new Map(); // ip -> attempts being made
let pendingAll = 0;
let hourly = { start: Date.now(), count: 0 };
export function loginBlocked(ip) {
  const now = Date.now();
  if (now - hourly.start > 3600_000) hourly = { start: now, count: 0 };
  if (hourly.count + pendingAll >= 20) return Math.max(1, Math.ceil((hourly.start + 3600_000 - now) / 60_000));
  const f = failures.get(ip);
  if (f && f.until > now) return Math.ceil((f.until - now) / 60_000);
  if ((f?.count || 0) + (pending.get(ip) || 0) >= 5) return 1;
  return 0;
}
// An attempt of `ip` starts; call what it returns when it is over (after loginFailed or loginPassed).
export function loginBegin(ip) {
  pending.set(ip, (pending.get(ip) || 0) + 1);
  pendingAll++;
  let over = false;
  return () => {
    if (over) return;
    over = true;
    pendingAll--;
    const left = (pending.get(ip) || 1) - 1;
    if (left > 0) pending.set(ip, left); else pending.delete(ip);
  };
}
export function loginFailed(ip) {
  hourly.count++;
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count++;
  if (f.count >= 5) { f.until = Date.now() + 15 * 60_000; f.count = 0; }
  failures.set(ip, f);
  if (failures.size > 2000) for (const [k, v] of failures) { if (v.until < Date.now() && failures.size > 1000) failures.delete(k); }
}
export function loginPassed(ip) { failures.delete(ip); }

// ---------------------------------------------------------------- the tunnel to the independent relay

// Forward browser data, never proxy, framing, authorization or internal x-cpweb-* headers. Node owns framing on a
// fresh loopback connection per request; the untrusted path must be origin-form, never another authority.
const browserHeaders = new Set(['accept', 'accept-language', 'content-type', 'cookie', 'if-none-match', 'last-event-id', 'origin', 'range', 'user-agent']);
const bodyMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
function localPath(p) {
  if (typeof p !== 'string' || p.length > 8192 || !/^\/(?!\/)/.test(p) || /[\\#\x00-\x20\x7f-\uffff]|%(?![\da-f]{2})/i.test(p)) return false;
  try {
    const url = new URL(p, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    return url.origin === 'http://127.0.0.1' && !pathname.startsWith('//') && !/[\\\x00-\x1f\x7f]/.test(pathname);
  } catch { return false; }
}

export class TunnelClient {
  #relay;
  #secret;
  #stop = new AbortController();

  constructor({ relayUrl, token, localPort, secret, onState = () => {} }) {
    this.#relay = { relayUrl: normalizeRelayUrl(relayUrl), token };
    if (!validRelayToken(token)) throw problem('无效的专用中继令牌');
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || typeof secret !== 'string' || !secret) throw problem('无效的本机控制台配置');
    this.localPort = localPort;
    this.#secret = secret;
    this.onState = onState;
    this.state = { status: 'connecting', host: null, error: null, since: null };
    this.local = new Map();
    this.wait = 1000;
    this.#open();
  }

  set(status, error = null, host = null) {
    this.state = { status, error, host, since: status === 'online' ? Date.now() : null };
    try { this.onState(this.state); } catch { /* observer */ }
  }

  async #open() {
    if (this.#stop.signal.aborted) return;
    const { relayUrl, token } = this.#relay;
    const wsUrl = `${relayUrl.replace(/^http/, 'ws')}/v1/console/tunnel`;
    let host, ws;
    try {
      const prefix = await addressPrefix(this.#relay, null, { signal: this.#stop.signal });
      if (this.#stop.signal.aborted) return;
      host = `${prefix.handle}.${prefix.domain}`;
      // The WHATWG WebSocket handshake refuses redirects. No credential in its URL, headers or subprotocol.
      ws = new WebSocket(wsUrl);
    } catch (e) {
      if (!this.#stop.signal.aborted) this.retry(e.status ? e.message : '连接独立中继失败', e.status === 403);
      return;
    }
    this.ws = ws;
    const current = () => this.ws === ws && !this.#stop.signal.aborted;
    let ready = false, refused = false;
    const refuse = () => { ready = false; refused = true; ws.close(); };
    this.handshake = setTimeout(() => { if (current()) ws.close(); }, 15_000);
    this.handshake.unref?.();
    ws.onopen = () => {
      if (!current()) return;
      if (ws.url !== wsUrl) return refuse();
      try { ws.send(JSON.stringify({ t: 'hello', token, computer: computerId(), machine: machineLabel(), version: VERSION })); }
      catch { ws.close(); }
    };
    ws.onmessage = ({ data }) => {
      if (!current() || refused) return;
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'ready') {
        if (typeof msg.host !== 'string' || msg.host.toLowerCase() !== host) return refuse();
        clearTimeout(this.handshake);
        ready = true; this.wait = 1000;
        this.set('online', null, host);
      } else if (msg.t === 'error') refuse(); // never expose the relay's diagnostic (may contain the token)
      else if (ready) this.fromRelay(ws, msg, host);
    };
    ws.onclose = (event) => {
      if (!current()) return;
      this.dropSocket();
      // A newer connection for this computer owns its slot. Do not have the two clients evict each other forever.
      if (event.code === 4004 || /replaced/i.test(event.reason)) { this.set('error', '本机连接已被新的控制台接替'); return; }
      if (refused || event.code === 4003) this.retry('独立中继拒绝了这台电脑或访问域名不匹配', true);
      // 4005 can be a rename on another computer: look up the new prefix promptly. A revoked token will fail GET.
      else this.retry('与独立中继断开，正在重试');
    };
    ws.onerror = () => {}; // followed by close
  }

  retry(message, slow = false) {
    if (this.#stop.signal.aborted) return;
    this.set('error', message);
    if (this.#stop.signal.aborted) return; // the observer can close this client
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#open(), slow ? 300_000 : this.wait);
    this.timer.unref?.();
    this.wait = Math.min(this.wait * 2, 60_000);
  }

  send(ws, msg) { if (this.ws === ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

  fromRelay(ws, msg, host) {
    if (!((typeof msg.id === 'string' && msg.id.length > 0 && msg.id.length <= 128) || Number.isSafeInteger(msg.id))) return;
    if (msg.t === 'req') {
      if (this.local.has(msg.id)) return;
      try { this.start(ws, msg, host); } catch {
        this.send(ws, { t: 'res', id: msg.id, status: 400, headers: {} });
        this.send(ws, { t: 'end', id: msg.id });
      }
      return;
    }
    const req = this.local.get(msg.id);
    if (!req) return;
    if (msg.t === 'abort') { this.local.delete(msg.id); req.destroy(); }
    else if (!req.writableEnded && !req.destroyed) {
      if (msg.t === 'body' && bodyMethods.has(req.method) && typeof msg.data === 'string') req.write(Buffer.from(msg.data, 'base64'));
      else if (msg.t === 'end') req.end();
    }
  }

  start(ws, { id, method, path: target, headers: incoming, host: claimed, origin = `https://${this.state.host}`, ip }, host) {
    // `origin` describes where the *browser* is, not a target to request. It must name this credential's issued host;
    // plain browser HTTP is only used with an explicitly loopback development control origin.
    if ((claimed !== undefined && claimed !== host) || (origin !== `https://${host}` && !(this.#relay.relayUrl.startsWith('http:') && origin === `http://${host}`)) ||
        !localPath(target) || !(method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || bodyMethods.has(method))) throw problem('bad request');
    const headers = Object.create(null);
    for (const [k, v] of Object.entries(incoming || {})) if (browserHeaders.has(k.toLowerCase()) && typeof v === 'string') headers[k.toLowerCase()] = v;
    headers.host = `127.0.0.1:${this.localPort}`;
    headers['x-cpweb-tunnel'] = this.#secret;
    headers['x-cpweb-ip'] = typeof ip === 'string' && !ip.includes('%') && isIP(ip) ? ip : 'unknown';
    headers['x-cpweb-host'] = host;
    headers['x-cpweb-origin'] = origin;
    if (bodyMethods.has(method)) headers['transfer-encoding'] = 'chunked';
    // Late data, errors or completion from an aborted request cannot address even a reused id on a new socket.
    const reply = (frame) => { if (this.local.get(id) === req) this.send(ws, { ...frame, id }); };
    const end = () => { if (this.local.get(id) === req) { reply({ t: 'end' }); this.local.delete(id); } };
    const req = http.request({ hostname: '127.0.0.1', port: this.localPort, agent: false, method, path: target, headers }, (res) => {
      reply({ t: 'res', status: res.statusCode, headers: res.headers });
      res.on('data', (chunk) => {
        for (let i = 0; i < chunk.length; i += 256 * 1024) reply({ t: 'body', data: chunk.subarray(i, i + 256 * 1024).toString('base64') });
      });
      res.on('end', end); res.on('error', end);
    });
    req.on('error', () => { if (!req.res) reply({ t: 'res', status: 502, headers: {} }); end(); });
    this.local.set(id, req);
  }

  dropSocket() {
    this.ws = null;
    clearTimeout(this.handshake);
    for (const req of this.local.values()) req.destroy();
    this.local.clear();
  }

  close() {
    this.#stop.abort();
    clearTimeout(this.timer);
    const ws = this.ws;
    this.dropSocket();
    try { ws?.close(); } catch { /* gone */ }
    this.set('off');
  }
}

function machineLabel() {
  const raw = envSetting(process.env, 'SEV_MACHINE_NAME') || os.hostname() || 'computer';
  return String(raw).replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'computer';
}

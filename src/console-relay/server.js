// Stand-alone HTTP entry point. The caller supplies the address book and owns its lifetime and the listener.
import http from 'node:http';
import { isIP } from 'node:net';
import { validDomain, validHandle } from './registry.js';
import { ConsoleTunnels, proxyHeader } from './tunnel.js';

const HANDLE = '/v1/console/handle';
const TUNNEL = '/v1/console/tunnel';
const ASK = '/internal/tunnel-ask';
const JSON_LIMIT = 1024;
const MAX_HEADERS = 128;
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
class PublicError extends Error {}
const error = (status, message = http.STATUS_CODES[status]) => Object.assign(new PublicError(message), { status });

// Host, not X-Forwarded-Host. In particular neither an address that resolves to loopback nor a duplicate Host
// gets the development exception. A proxy marker counts even when its value is empty.
function address(req) {
  const raw = req.headers.host;
  const match = req.headersDistinct.host?.length === 1 && /^([a-z0-9.-]{1,253})(?::([1-9]\d{0,4}))?$/i.exec(raw);
  if (!match || Number(match[2]) > 65535) return null;
  const host = match[1].toLowerCase(), port = match[2];
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:(?=\d+\.)/i, '');
  const loopback = peer === '::1' || (isIP(peer) === 4 && peer.startsWith('127.'));
  const local = loopback && (host === '127.0.0.1' || host === 'localhost') && !Object.keys(req.headers).some(proxyHeader);
  // Caddy on loopback overwrites XFF with ONE actual address. Chains, invalid values and non-loopback
  // senders get no say in the IP used by the computer's password rate limiter.
  const xff = req.headers['x-forwarded-for'];
  const ip = loopback && typeof xff === 'string' && isIP(xff) && !xff.includes('%') ? xff : peer;
  const origin = local ? `http://${host}${port && port !== '80' ? `:${port}` : ''}` : `https://${host}`;
  return { host, local, ip, origin };
}

// Only origin-form is ever given to the console's local http.request. Keep the original escaped path/query;
// don't resolve an absolute URL, network-path reference or backslash against a caller-supplied authority.
function target(raw) {
  if (!raw?.startsWith('/') || raw.startsWith('//') || raw.length > 8192 || /[\\#\x00-\x20\x7f-\uffff]|%(?![\da-f]{2})/i.test(raw)) throw error(400);
  let url, path;
  try { url = new URL(raw, 'https://relay.invalid'); path = decodeURIComponent(url.pathname); } catch { throw error(400); }
  if (url.origin !== 'https://relay.invalid' || /^\/[\/\\]/.test(path) || /[\x00-\x1f\x7f]/.test(path)) throw error(400);
  return url;
}

function handleOf(host, domain) {
  if (!host?.endsWith(`.${domain}`)) return null;
  const label = host.slice(0, -domain.length - 1);
  return validHandle(label) ? label : null;
}

function tokenOf(req) {
  if (req.headersDistinct.authorization?.length !== 1) return null;
  return /^Bearer ([a-z0-9._~+\/-]{1,256}={0,2})$/i.exec(req.headers.authorization)?.[1] || null;
}

function hasBody(req) {
  return req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
}

function reply(res, status, value) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  if (hasBody(res.req) && !res.req.readableEnded) res.shouldKeepAlive = false;
  const text = typeof value === 'string';
  res.writeHead(status, { 'content-type': `${text ? 'text/plain' : 'application/json'}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(text ? value : JSON.stringify(value));
}

async function readHandle(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type']) || req.headers['content-encoding'] !== undefined) throw error(415, '需要 UTF-8 JSON');
  if (Number(req.headers['content-length']) > JSON_LIMIT) throw error(413);
  const chunks = [];
  let size = 0;
  // Don't destroy the socket on exceeding the limit: send 413 with Connection: close first.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > JSON_LIMIT) throw error(413);
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
    const data = JSON.parse(text);
    // A one-field object containing a DNS label cannot contain a comma. Reject duplicate keys too.
    if (!text.includes(',') && data && Object.keys(data).length === 1 && Object.hasOwn(data, 'handle') && validHandle(data.handle)) return data.handle;
  } catch { /* malformed input */ }
  throw error(400, '只接受一个有效的域名前缀：{"handle":"..."}');
}

function denyUpgrade(socket, status) {
  socket.on('error', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

export function createConsoleRelay({ registry, domain, allowRename = false }) {
  if (!validDomain(domain)) throw new TypeError('Invalid console relay domain');
  if (typeof allowRename !== 'boolean') throw new TypeError('allowRename must be a boolean');
  const control = `remote.${domain}`;
  const tunnels = new ConsoleTunnels(registry, domain);
  let stopping = false, shutdown;

  async function handle(req, res) {
    if (stopping) throw error(503);
    if (req.rawHeaders.length > 2 * MAX_HEADERS) throw error(431);
    const addr = address(req);
    if (!addr) throw error(404);
    const url = target(req.url);
    if (req.headers['transfer-encoding'] !== undefined && req.headers['transfer-encoding'].toLowerCase() !== 'chunked') throw error(400);
    if (url.pathname === ASK) {
      if (!addr.local || req.method !== 'GET' || hasBody(req)) throw error(404);
      const names = url.searchParams.getAll('domain');
      const label = names.length === 1 && handleOf(names[0].toLowerCase(), domain);
      const owner = label && registry.getByHandle(label);
      const allowed = owner?.handle === label && owner?.seen === true;
      return reply(res, allowed ? 200 : 404, allowed ? 'ok' : 'no');
    }
    if (addr.local || addr.host === control) {
      if (req.headers.origin !== undefined && req.headers.origin !== addr.origin) throw error(403);
      if (req.url === '/healthz' && req.method === 'GET' && !hasBody(req)) return reply(res, 200, { ok: true });
      if (req.url !== HANDLE) throw error(404);
      if (req.method !== 'GET' && req.method !== 'POST') throw error(405);
      const token = tokenOf(req);
      const owner = token && registry.getByToken(token);
      if (!owner) throw error(401, '中继凭据无效或已停用');
      let handle = owner.handle;
      if (req.method === 'POST') {
        if (!allowRename) throw error(403, '此中继未开放改名');
        const principal = { ...owner }; // snapshot BEFORE awaiting untrusted input; registry.rename checks the generation atomically
        handle = await readHandle(req);
        if (stopping) throw error(503);
        registry.rename(principal, handle);
        tunnels.checkedGroup(principal.handle); // cut off old requests/SSEs before acknowledging a rename
      } else if (hasBody(req)) throw error(400);
      return reply(res, 200, { handle, domain, auto: false, canRename: allowRename });
    }
    const label = handleOf(addr.host, domain);
    if (!label || url.pathname === HANDLE || url.pathname === TUNNEL || url.pathname === '/healthz') throw error(404);
    if (!methods.has(req.method)) throw error(405);
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) && hasBody(req)) throw error(400);
    tunnels.serve(req, res, label, url.pathname, addr.ip);
  }

  // A slow first response (notably SSE) must not accumulate unbounded completed responses behind it on
  // one pipelined HTTP/1 connection. A normal sequential keep-alive connection doesn't use these slots up.
  const outstanding = new WeakMap();
  const server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 60_000, connectionsCheckingInterval: 2000 }, (req, res) => {
    const socket = req.socket, n = outstanding.get(socket) || 0;
    if (n >= 8) return socket.destroy();
    outstanding.set(socket, n + 1);
    res.once('finish', () => outstanding.set(socket, outstanding.get(socket) - 1));
    handle(req, res).catch((e) => {
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599 ? e.status : 500;
      // Preserve registry error statuses, not arbitrary storage diagnostics or credentials in messages.
      reply(res, status, { error: { message: e instanceof PublicError ? e.message : (http.STATUS_CODES[status] || 'Request failed') } });
    });
  });
  server.maxConnections = 1024;
  server.maxRequestsPerSocket = 256;
  server.setTimeout(120_000); // also bound a stuck final write after the tunnel has sent end
  server.on('upgrade', (req, socket, head) => {
    if (stopping) return denyUpgrade(socket, 503);
    if (req.rawHeaders.length > 2 * MAX_HEADERS) return denyUpgrade(socket, 431);
    const addr = address(req);
    if (!addr || (!addr.local && addr.host !== control) || req.url !== TUNNEL || req.method !== 'GET') return denyUpgrade(socket, 404);
    if (req.headers.origin !== undefined && req.headers.origin !== addr.origin) return denyUpgrade(socket, 403);
    if (hasBody(req) || req.headers['sec-websocket-protocol'] !== undefined) return denyUpgrade(socket, 400);
    if (!tunnels.upgrade(req, socket, head, addr.ip)) denyUpgrade(socket, 429);
  });
  server.once('close', () => { tunnels.close(); });
  server.shutdown = () => {
    if (!shutdown) {
      stopping = true;
      shutdown = Promise.all([tunnels.close(), new Promise((resolve, reject) => {
        server.close((err) => err && err.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(err) : resolve());
        server.closeAllConnections(); // includes slow uploads and live browser streams, but NOT upgraded sockets
      })]).then(() => {});
    }
    return shutdown;
  };
  return server;
}

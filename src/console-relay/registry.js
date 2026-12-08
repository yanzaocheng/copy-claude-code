// The relay's own address book. No accounts from a model provider: an operator grants a random credential for
// one group of computers. Names are never recycled across groups (old links, cookies and installed web apps).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

const RESERVED = new Set(('www api admin gw mail smtp imap pop ftp ns1 ns2 x app status docs blog cdn static assets dev test staging console dashboard support help billing pay login auth account sub2api cfg remote relay tunnel').split(' '));
const LABEL = /^[a-z][a-z0-9-]{1,18}[a-z0-9]$/;
export const validHandle = (name) => typeof name === 'string' && LABEL.test(name) && !RESERVED.has(name);
export const validDomain = (domain) => typeof domain === 'string' && domain.length <= 232 && !isIP(domain) && domain.includes('.') && /[a-z]$/.test(domain) && domain.split('.').every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
export const newToken = () => `cpr_${crypto.randomBytes(32).toString('base64url')}`;
const tokenHash = (token) => typeof token === 'string' && /^cpr_[A-Za-z0-9_-]{43}$/.test(token) ? crypto.createHash('sha256').update(token).digest('hex') : null;
const error = (status, message) => Object.assign(new Error(message), { status });
function checkName(name) {
  if (!validHandle(name)) throw error(400, '域名前缀无效或已保留：用 3–20 个小写字母、数字或 -，字母开头且不以 - 结尾');
}
const databasePath = (dir) => path.join(path.resolve(dir), 'console-relay.sqlite');
const ownerView = (row) => row ? { id: row.id, handle: row.handle, generation: row.generation, seen: Boolean(row.seen) } : null;
const schema = `
  CREATE TABLE settings(domain TEXT NOT NULL);
  CREATE TABLE owners(id TEXT PRIMARY KEY NOT NULL, handle TEXT NOT NULL UNIQUE,
    secret_hash TEXT UNIQUE, generation INTEGER NOT NULL DEFAULT 1, seen INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE names(handle TEXT PRIMARY KEY NOT NULL, owner_id TEXT REFERENCES owners(id));
  PRAGMA application_id=1129337420;
  PRAGMA user_version=1;`;

export class Registry {
  // init is explicit: a missing/wrong mount must not start a relay with a fresh, claimable namespace.
  static create(dir, domain) {
    if (!validDomain(domain)) throw error(400, '需要控制台的根域名，例如 example.org（不含协议、端口和通配符）');
    const file = databasePath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, 'wx', 0o600)); // never reinitialize another registry
    const db = new DatabaseSync(file);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(schema);
      db.prepare('INSERT INTO settings(domain) VALUES (?)').run(domain);
      db.exec('COMMIT');
    } catch (e) {
      db.close();
      fs.unlinkSync(file);
      throw e;
    }
    db.close();
  }

  constructor(dir) {
    const file = databasePath(dir);
    if (!fs.lstatSync(file).isFile()) throw new Error('不是已初始化的中继数据库');
    this.db = new DatabaseSync(file);
    try {
      if (this.db.prepare('PRAGMA application_id').get().application_id !== 1129337420 || this.db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('无法识别的中继数据库或版本');
      this.domain = this.db.prepare('SELECT domain FROM settings').get()?.domain;
      if (!validDomain(this.domain)) throw new Error('中继数据库的域名无效');
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
      this.queries = new Map();
    } catch (e) { this.db.close(); throw e; }
  }
  close() { this.db.close(); }
  q(sql) {
    if (!this.queries.has(sql)) this.queries.set(sql, this.db.prepare(sql));
    return this.queries.get(sql);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  getByHandle(handle) { return ownerView(this.q('SELECT id,handle,generation,seen FROM owners WHERE handle=? AND secret_hash IS NOT NULL').get(handle)); }
  getById(id) { return ownerView(this.q('SELECT id,handle,generation,seen FROM owners WHERE id=? AND secret_hash IS NOT NULL').get(id)); }
  getByToken(token) {
    const hash = tokenHash(token);
    return hash ? ownerView(this.q('SELECT id,handle,generation,seen FROM owners WHERE secret_hash=?').get(hash)) : null;
  }
  markSeen(id) { this.q('UPDATE owners SET seen=1 WHERE id=? AND seen=0 AND secret_hash IS NOT NULL').run(id); }

  // Reserve *all* old names before any public cutover. No private customer data or gateway keys are imported.
  reserve(names) {
    return this.transaction(() => {
      let added = 0;
      for (const handle of names) { checkName(handle); added += this.q('INSERT OR IGNORE INTO names(handle) VALUES (?)').run(handle).changes; }
      return added;
    });
  }
  issue(handle, token, { claim = false } = {}) {
    checkName(handle);
    const hash = tokenHash(token);
    if (!hash) throw new Error('无效的中继凭据');
    return this.transaction(() => {
      const taken = this.q('SELECT owner_id FROM names WHERE handle=?').get(handle);
      if (claim ? (!taken || taken.owner_id !== null) : Boolean(taken)) throw error(409, claim ? '只能向已核实的原用户交付尚未认领的预留前缀' : '这个前缀已经使用或预留');
      const id = crypto.randomUUID();
      this.q('INSERT INTO owners(id,handle,secret_hash) VALUES (?,?,?)').run(id, handle, hash);
      if (claim) this.q('UPDATE names SET owner_id=? WHERE handle=?').run(id, handle);
      else this.q('INSERT INTO names(handle,owner_id) VALUES (?,?)').run(handle, id);
      return this.getById(id);
    });
  }
  rename(owner, handle) {
    checkName(handle);
    return this.transaction(() => {
      const now = this.getById(owner.id);
      if (!now || now.generation !== owner.generation) throw error(401, '中继凭据或地址已更改，请重新连接');
      if (handle === now.handle) return now;
      const name = this.q('SELECT owner_id FROM names WHERE handle=?').get(handle);
      if (name && name.owner_id !== now.id) throw error(409, '这个域名前缀已经使用或预留');
      if (!name) this.q('INSERT INTO names(handle,owner_id) VALUES (?,?)').run(handle, now.id);
      this.q('UPDATE owners SET handle=?, generation=generation+1, seen=0 WHERE id=?').run(handle, now.id);
      return this.getById(now.id);
    });
  }
  // Revoke and rotate keep the group *and* its reserved names; the old token never works again.
  changeToken(handle, token) {
    checkName(handle);
    const hash = token === null ? null : tokenHash(token);
    if (token !== null && !hash) throw new Error('无效的中继凭据');
    if (!this.q('UPDATE owners SET secret_hash=?, generation=generation+1, seen=0 WHERE handle=?').run(hash, handle).changes) throw error(404, '没有这个已签发的前缀');
  }
}

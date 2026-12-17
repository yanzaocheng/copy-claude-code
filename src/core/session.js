// Transcript persistence: ~/.claude-pro/projects/<project>/<session-id>.jsonl
// Each line is {type:'message', message} or {type:'reset', messages} (after /clear or compaction)
// or {type:'meta', ...}.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { CONFIG_DIR } from '../config.js';
import { promptCodeVersion } from './prompts.js';
import { processAlive } from '../utils/shell.js';
import { writeJson } from '../utils/jsonfile.js';
import { listPeers } from '../remote/peers.js';
import { firstUserText, parseRecord, readLines, readLinesSync } from './session-reader.js';
import { listProject, listProjectSync } from './session-index.js';
import { recoveredBatch, toolStep } from './tool-journal.js';

export { firstUserText };

// The directory of a project's state (conversations, memory, checkpoints, traces): its path with every character
// but a-z, A-Z and 0-9 made '-', as Claude Code names it. A path with characters beyond ASCII in it also gets a hash
// of the whole path: those all became '-', so that D:\d\node\聊天 and D:\d\node\共享 were one directory, their
// conversations and memory shared. The directory such a project had before is taken over the first time (adoptOldDir).
export function projectDir(cwd) {
  const abs = path.resolve(cwd);
  const name = abs.replace(/[^a-zA-Z0-9]/g, '-');
  const base = path.join(CONFIG_DIR, 'projects');
  if (!/[^\x00-\x7f]/.test(abs)) return path.join(base, name);
  return adoptOldDir(abs, path.join(base, name), path.join(base, `${name}-${pathHash(abs)}`));
}

// A path as the file system tells paths apart: in any case on Windows, and in one Unicode form (macOS gives NFD).
function pathKey(p) {
  const key = path.resolve(p).normalize('NFC');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function pathHash(abs) {
  return crypto.createHash('sha256').update(pathKey(abs)).digest('hex').slice(0, 8);
}

const adopted = new Map(); // a project's new directory -> the directory this process uses for it

// The directory to use for `abs` (see projectDir): `dir`, after what was this project's in `oldDir` (the name from
// before the hash) has moved there. Its conversations say which directory they ran in (their first line). When they
// are all this project's, so is the rest: the directory is renamed. Else it was shared: this project's conversations
// (with their traces) move, its memory is copied (it cannot be told apart), and the rest stays for the other
// project, which takes the directory over in its turn. With no conversation to tell, the memory is copied and the
// directory left. Once per process; when the rename is refused (a file in it held open on Windows), the old
// directory is used as it is, and moved another time.
function adoptOldDir(abs, oldDir, dir) {
  if (adopted.has(dir)) return adopted.get(dir);
  let use = dir;
  try {
    if (!fs.existsSync(dir) && fs.existsSync(oldDir)) {
      const key = pathKey(abs);
      const sessions = fs.readdirSync(oldDir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ f, cwd: sessionCwd(path.join(oldDir, f)) }));
      const mine = sessions.filter((s) => s.cwd && pathKey(s.cwd) === key);
      const others = sessions.filter((s) => s.cwd && pathKey(s.cwd) !== key);
      if (mine.length && !others.length) {
        try { fs.renameSync(oldDir, dir); } catch { use = fs.existsSync(dir) ? dir : oldDir; } // moved by another process first, or held open
      } else {
        fs.mkdirSync(dir, { recursive: true });
        const memory = path.join(oldDir, 'memory');
        if ((mine.length || !others.length) && fs.existsSync(memory)) fs.cpSync(memory, path.join(dir, 'memory'), { recursive: true });
        for (const { f } of mine) {
          const id = f.slice(0, -'.jsonl'.length);
          const moves = [[f, f], [path.join('traces', `${id}.jsonl`), path.join('traces', `${id}.jsonl`)], [path.join('traces', `${id}.jsonl.1`), path.join('traces', `${id}.jsonl.1`)]];
          for (const [from, to] of moves) {
            if (!fs.existsSync(path.join(oldDir, from))) continue;
            fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
            try { fs.renameSync(path.join(oldDir, from), path.join(dir, to)); } catch { /* left where it was */ }
          }
        }
      }
    }
  } catch { /* the new directory, as it is */ }
  adopted.set(dir, use);
  return use;
}

// The directory a conversation file ran in, from its first line (a meta line with cwd), or null.
function sessionCwd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString('utf8').split('\n')[0];
    const meta = JSON.parse(first);
    return meta?.type === 'meta' && typeof meta.cwd === 'string' ? meta.cwd : null;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

// Where oversized tool output is saved (see persistLargeOutput in agent.js).
export function toolResultsDir(cwd) {
  return path.join(projectDir(cwd), 'tool-results');
}

// Where /rewind keeps file snapshots: one sub-directory per run of the program.
export function checkpointsDir(cwd) {
  return path.join(projectDir(cwd), 'checkpoints');
}

// 归档 (archived) conversations: put away from the web console's workspace, kept whole, and never deleted by age
// (sweepOldData). A mark in CONFIG_DIR/archived.json ({id: {at}}); the conversation's file stays where it is, so
// /resume and --resume still find it.
const archivedFile = () => path.join(CONFIG_DIR, 'archived.json');
export function archivedSessions() {
  try {
    const data = JSON.parse(fs.readFileSync(archivedFile(), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}
export function setArchived(ids, archived = true) {
  const data = archivedSessions();
  const at = Date.now();
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue;
    if (archived) data[id] = { at };
    else delete data[id];
  }
  writeJson(archivedFile(), data);
  return data;
}

// Ownership is independent of peer servers: even --print and CLAUDE_PRO_PEERS=0 can own a transcript.
// Both sides publish their intent before checking the other's marks. If a sweep got there first, the resume
// must not read the transcript until it can claim it; if the owner got there first, the sweep leaves it alone.
function markSession(id, kind) {
  const key = crypto.createHash('sha256').update(process.platform === 'win32' ? id.toLowerCase() : id).digest('hex');
  const dir = path.join(CONFIG_DIR, 'session-owners', key);
  const file = path.join(dir, `${kind}-${process.pid}-${crypto.randomUUID()}`);
  const create = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, '', { flag: 'wx' }); };
  try { create(); } catch (e) { if (e.code !== 'ENOENT') throw e; create(); } // a concurrent release removed the empty dir
  return {
    dir,
    close() {
      try { fs.unlinkSync(file); } catch { /* already gone, or still protected */ }
      try { fs.rmdirSync(dir); } catch { /* still in use */ }
    },
  };
}

function hasSessionMark(dir, kind) {
  return fs.readdirSync(dir).some((name) => {
    const [, type, pid] = /^(owner|sweep)-(\d+)-/.exec(name) || [];
    if (!type) return false;
    if (processAlive(Number(pid))) return type === kind;
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* already gone */ }
    return false;
  });
}

// The process that has the conversation `id` open (its pid), or 0. Asked before a conversation is opened because
// the user said so (--continue, --resume, /resume): two processes appending to one file leave a conversation that
// loads as neither's (messages interleaved, one's reset line dropping the other's). Not asked by claimSession
// itself: a restart hands a conversation from one process to the next while the first still runs.
export function sessionOpenIn(id) {
  const key = crypto.createHash('sha256').update(process.platform === 'win32' ? id.toLowerCase() : id).digest('hex');
  let names;
  try { names = fs.readdirSync(path.join(CONFIG_DIR, 'session-owners', key)); } catch { return 0; }
  for (const name of names) {
    const pid = Number(/^owner-(\d+)-/.exec(name)?.[1]);
    if (pid && processAlive(pid)) return pid;
  }
  return 0;
}
export const openElsewhere = (id) => {
  const pid = sessionOpenIn(id);
  return pid ? `That conversation is open in another ${pid === process.pid ? 'session of the web console' : `window (process ${pid})`}: go on with it there, or close it there first.` : '';
};

export function claimSession(id) {
  const mark = markSession(id, 'owner');
  try {
    if (hasSessionMark(mark.dir, 'sweep')) throw new Error(`Session ${id} is being checked for expiration; try again.`);
    return mark.close;
  } catch (e) {
    mark.close();
    throw e;
  }
}

// During an upgrade an older process may not publish ownership marks yet. Peer IDs aren't transcript IDs,
// and /status can time out or change after a /resume. Conservatively keep its project's transcripts and traces.
// (A process of this version says so in its peer file and is covered by its marks.)
function foreignPeerIn(dir) {
  return listPeers().some(({ pid, cwd, sessionClaims }) => {
    if (pid === process.pid || sessionClaims) return false;
    if (typeof cwd !== 'string' || !cwd) return true;
    const abs = path.resolve(cwd);
    const name = abs.replace(/[^a-zA-Z0-9]/g, '-');
    const key = pathKey(dir);
    const legacy = path.join(path.dirname(dir), name);
    return key === pathKey(legacy) || key === pathKey(`${legacy}-${pathHash(abs)}`);
  });
}

// Delete what is older than `days` (the cleanupPeriodDays setting, as in Claude Code: 30 by default), in every
// project: conversations not written to since (they no longer appear in /resume), their traces, saved tool outputs
// (at most 7 days) and /rewind snapshots (at most 14 days). The memory is never touched. Conversations were kept
// for good before: 646 MB in 176 files in a month (2026-11-11), of which only the current project's tool outputs,
// snapshots and traces were deleted, and only when a session started there. Runs in the background, at most once
// an hour on the machine (`marker`); `keep`: conversation ids not to delete whatever their age (and the archived
// ones are never deleted). `isOwned` is a synchronous fallback for owners without a claim. Returns what went.
export async function sweepOldData({ days, keep = [], isOwned = () => false, root = path.join(CONFIG_DIR, 'projects'), now = Date.now() } = {}) {
  const done = { conversations: 0, files: 0, bytes: 0 };
  if (!(days >= 1)) return done;
  const marker = path.join(root, '.last-sweep');
  try { if (now - fs.statSync(marker).mtimeMs < 3600_000) return done; } catch { /* never swept */ }
  try { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(marker, ''); } catch { return done; }
  const day = 24 * 3600_000;
  const keepIds = new Set([...keep.filter(Boolean), ...Object.keys(archivedSessions())]);
  const fsp = fs.promises;
  const list = async (dir) => { try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; } };
  const old = async (file, maxAgeMs) => { try { return now - (await fsp.stat(file)).mtimeMs > maxAgeMs; } catch { return false; } };
  const removeSessionFile = (file, id, dir) => {
    let mark;
    try {
      mark = markSession(id, 'sweep');
      // Check after the async age test, then keep the ownership check, final stat and unlink together.
      if (hasSessionMark(mark.dir, 'owner') || isOwned(id, dir) || foreignPeerIn(dir) || Object.hasOwn(archivedSessions(), id)) return false;
      const stats = fs.statSync(file);
      if (now - stats.mtimeMs <= days * day) return false;
      fs.unlinkSync(file);
      done.files++;
      done.bytes += stats.size;
      if (file.endsWith('.jsonl')) try { done.bytes += fs.statSync(historyFile(file)).size; fs.rmSync(historyFile(file), { force: true }); } catch { /* none */ }
      return true;
    } catch { return false; } finally { mark?.close(); }
  };
  const remove = async (file, isDir = false) => {
    try {
      const size = isDir ? 0 : (await fsp.stat(file)).size;
      await fsp.rm(file, { recursive: isDir, force: true });
      done.files++;
      done.bytes += size;
      return true;
    } catch { return false; }
  };
  // marks left by processes that ended without releasing them (a crash): nothing else removes them
  const owners = path.join(CONFIG_DIR, 'session-owners');
  for (const d of await list(owners)) {
    if (!d.isDirectory()) continue;
    try { hasSessionMark(path.join(owners, d.name), 'owner'); } catch { /* gone meanwhile */ }
    try { fs.rmdirSync(path.join(owners, d.name)); } catch { /* still in use */ }
  }
  for (const project of await list(root)) {
    if (!project.isDirectory()) continue;
    const dir = path.join(root, project.name);
    for (const e of await list(dir)) {
      const id = e.name.replace(/\.jsonl$/, '');
      if (!e.isFile() || id === e.name || keepIds.has(id)) continue;
      const f = path.join(dir, e.name);
      if (await old(f, days * day) && removeSessionFile(f, id, dir)) done.conversations++;
    }
    for (const e of await list(path.join(dir, 'traces'))) { // a conversation's trace is written with it
      const f = path.join(dir, 'traces', e.name);
      const id = e.name.replace(/\.jsonl(\.\d+)?$/, '');
      if (!keepIds.has(id) && (await old(f, days * day))) removeSessionFile(f, id, dir);
    }
    for (const e of await list(path.join(dir, 'tool-results'))) {
      const f = path.join(dir, 'tool-results', e.name);
      if (await old(f, Math.min(days, 7) * day)) await remove(f);
    }
    for (const e of await list(path.join(dir, 'checkpoints'))) { // one directory per run of the program
      const f = path.join(dir, 'checkpoints', e.name);
      if (await old(f, Math.min(days, 14) * day)) await remove(f, true);
    }
  }
  return done;
}

// Persistent, model-maintained memory for this project (MEMORY.md + topic files).
export function autoMemoryDir(cwd) {
  return path.join(projectDir(cwd), 'memory');
}

// /cd: the conversation in `file` goes on in another working directory, so its file goes to that directory's project
// (where /resume there finds it, and where a SessionStore(cwd, id) appends), with the new directory in its first
// line. The copy is written now; commit() removes the old file, undo() the copy. {file, commit, undo}.
export function moveSession(file, id, cwd) {
  const target = path.join(projectDir(cwd), `${id}.jsonl`);
  const none = { file: target, commit() {}, undo() {} };
  if (path.resolve(target) === path.resolve(file)) return none;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return none; throw e; } // nothing written yet
  const nl = text.indexOf('\n');
  let first = nl >= 0 ? text.slice(0, nl) : text;
  try {
    const meta = JSON.parse(first);
    if (meta?.type === 'meta') first = JSON.stringify({ ...meta, cwd });
  } catch { /* not a meta line: kept as it is */ }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, first + (nl >= 0 ? text.slice(nl) : '\n'));
  return {
    file: target,
    commit() {
      try { fs.rmSync(file, { force: true }); } catch { /* two copies: /resume shows it in both places */ }
      try { fs.renameSync(historyFile(file), historyFile(target)); } catch { /* none, or left with the old directory */ }
    },
    undo() { try { fs.rmSync(target, { force: true }); } catch { /* left behind */ } },
  };
}

// ---------------------------------------------------------------- compaction
//
// A conversation file grows by a whole copy of the conversation at every reset (a compaction, a rewind, cleared tool
// results) and keeps every message before it, though loading reads only from the last reset on: on 2026-11-24, 614
// MB of files, of which loading used 157 MB (a 77.5 MB file for a 1.0 MB conversation). When what precedes the last
// reset is worth it, the file is rewritten as: the meta lines merged into its first line (with the first prompt, the
// title of the list, whose message goes), then the last reset and what follows, byte for byte. What goes is appended
// to <id>.history.jsonl.gz, one gzip member each time; it moves, goes to the trash and is swept with the conversation.
export const historyFile = (file) => file.replace(/\.jsonl$/, '.history.jsonl.gz');
const COMPACT_MIN = 256 * 1024; // what goes must be worth a rewrite
const gzip = promisify(zlib.gzip);
const startsWith = (buf, at, prefix) => buf.toString('utf8', at, at + prefix.length) === prefix;

// {keep, gone} of a file's bytes, or null when there is not enough to compact
function planCompaction(buf) {
  const lines = []; // [start, end) of each line, without its newline
  for (let s = 0; s < buf.length;) {
    let e = buf.indexOf(10, s);
    if (e < 0) e = buf.length;
    if (e > s) lines.push([s, e]);
    s = e + 1;
  }
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (startsWith(buf, lines[i][0], '{"type":"reset"')) { last = i; break; }
  if (last <= 0 || lines[last][0] < COMPACT_MIN) return null;
  let meta = {};
  let firstPrompt = null;
  for (let i = 0; i < last; i++) {
    const [s, e] = lines[i];
    if (startsWith(buf, s, '{"type":"meta"')) {
      try { meta = { ...meta, ...JSON.parse(buf.toString('utf8', s, e)) }; } catch { /* a damaged line: it goes */ }
    } else if (!firstPrompt && startsWith(buf, s, '{"type":"message"')) {
      const line = buf.toString('utf8', s, e);
      if (line.includes('"role":"user"')) try { firstPrompt = firstUserText(JSON.parse(line).message); } catch { /* skip */ }
    } else if (!firstPrompt && startsWith(buf, s, '{"type":"reset"')) {
      try { for (const m of JSON.parse(buf.toString('utf8', s, e)).messages) if (m.role === 'user' && (firstPrompt = firstUserText(m))) break; } catch { /* skip */ }
    }
  }
  const { type, ...rest } = meta; // ('type' first: readers recognize a meta line by its start)
  const merged = { type: 'meta', ...rest };
  if (!merged.firstPrompt && firstPrompt) merged.firstPrompt = firstPrompt;
  const cut = lines[last][0];
  return { keep: Buffer.concat([Buffer.from(`${JSON.stringify(merged)}\n`), buf.subarray(cut)]), gone: buf.subarray(0, cut) };
}

// Compacts one conversation file. `owned`: by the process that writes it (what it appended meanwhile is kept);
// else only when no process owns it and nothing changed meanwhile. The slow part (reading, gzip) is asynchronous;
// the rewrite is synchronous, so that this process cannot append in between. Resolves {before, after} or false.
const writing = new Set();
export async function compactSession(file, { owned = false, isOwned = () => false } = {}) {
  let st, buf;
  try {
    st = await fs.promises.stat(file);
    if (st.size < COMPACT_MIN) return false;
    buf = await fs.promises.readFile(file);
  } catch { return false; }
  const plan = planCompaction(buf);
  if (!plan) return false;
  const gz = await gzip(plan.gone);
  const id = path.basename(file, '.jsonl');
  let mark = null;
  try {
    if (!owned) {
      mark = markSession(id, 'sweep');
      if (hasSessionMark(mark.dir, 'owner') || isOwned(id) || foreignPeerIn(path.dirname(file))) return false;
    }
    // Never replace a transcript while an async append can still target its old inode.
    if (writing.has(file)) return false;
    const now = fs.statSync(file);
    let tail = Buffer.alloc(0);
    if (now.size !== buf.length || now.mtimeMs !== st.mtimeMs) {
      if (!owned || now.size < buf.length) return false; // written by another hand meanwhile
      tail = Buffer.alloc(now.size - buf.length);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, tail, 0, tail.length, buf.length); } finally { fs.closeSync(fd); }
    }
    const hist = historyFile(file);
    let histSize = 0;
    try { histSize = fs.statSync(hist).size; } catch { /* the first time */ }
    fs.appendFileSync(hist, gz);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      // (on the disk before it takes the file's place: a power cut right after the rename would leave an empty file)
      const fd = fs.openSync(tmp, 'w');
      try { fs.writeSync(fd, Buffer.concat([plan.keep, tail])); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch {
      // (the file is held open elsewhere, on Windows: as it was, and the history as it was, tried again next time)
      try { fs.rmSync(tmp, { force: true }); } catch { /* none */ }
      try { if (histSize) fs.truncateSync(hist, histSize); else fs.rmSync(hist, { force: true }); } catch { /* none */ }
      return false;
    }
    return { before: now.size, after: plan.keep.length + tail.length };
  } catch { return false; } finally { mark?.close(); }
}

// The files of every project that grew (see compactSession), when not written for 10 minutes and owned by no
// process; and the histories whose conversation is gone. In the background, at most once an hour on the machine.
export async function compactSessions({ isOwned = () => false, root = path.join(CONFIG_DIR, 'projects'), now = Date.now() } = {}) {
  const done = { files: 0, before: 0, after: 0 };
  const marker = path.join(root, '.last-compact');
  try { if (now - fs.statSync(marker).mtimeMs < 3600_000) return done; } catch { /* never */ }
  try { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(marker, ''); } catch { return done; }
  let projects = [];
  try { projects = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return done; }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    let names = [];
    try { names = await fs.promises.readdir(dir); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      if (name.endsWith('.history.jsonl.gz')) {
        const conv = file.replace(/\.history\.jsonl\.gz$/, '.jsonl');
        try { if (!fs.existsSync(conv) && now - fs.statSync(file).mtimeMs > 86_400_000) fs.rmSync(file, { force: true }); } catch { /* next time */ }
        continue;
      }
      if (!name.endsWith('.jsonl')) continue;
      try { if (now - fs.statSync(file).mtimeMs < 600_000) continue; } catch { continue; }
      const r = await compactSession(file, { isOwned });
      if (r) { done.files++; done.before += r.before; done.after += r.after; }
    }
  }
  return done;
}

// The model and effort a conversation runs with. Kept in its own file, so that opening it again continues with
// them, not with what another conversation picked in the meantime.
export function sessionChoices(config) {
  return config ? { modelChoice: config.modelSpec || null, effortChoice: config.effortOverride ?? null } : null;
}

export class SessionStore {
  static onError = null; // (error, store): a write of the conversation failed (the first time for a store)
  onError = null; // the same for this store alone (its session's: the web console runs several in one process)

  constructor(cwd, id = crypto.randomUUID()) {
    this.cwd = cwd;
    this.id = id;
    this.dir = projectDir(cwd);
    this.file = path.join(this.dir, `${id}.jsonl`);
    this.started = false;
  }

  append(entry, ordered = false) {
    try {
      if (!this.started) {
        fs.mkdirSync(this.dir, { recursive: true });
        this.started = true;
        if (!fs.existsSync(this.file)) fs.appendFileSync(this.file, JSON.stringify({ type: 'meta', cwd: this.cwd, created: new Date().toISOString() }) + '\n');
        else this.torn = true; // (a process that ended in the middle of a write)
      }
      const line = JSON.stringify(entry) + '\n';
      if (ordered || this.drain) {
        (this.lines ??= []).push(line);
        this.drain ??= this.writeQueued();
        return this.drain;
      }
      if (this.torn) { this.endLine(); this.torn = false; }
      fs.appendFileSync(this.file, line);
    } catch (e) { this.writeError(e); }
  }

  writeError(e) {
    this.lost = true;
    this.torn = true;
    if (!this.warned) { this.warned = true; try { (this.onError || SessionStore.onError)?.(e, this); } catch { /* ignore */ } }
  }

  // The caller waits at each tool boundary. Parallel intents arriving together share a write;
  // incidental metadata must queue behind it, never interleave with a large JSONL record.
  async writeQueued() {
    writing.add(this.file);
    await Promise.resolve();
    try {
      while (this.lines.length) {
        const chunk = this.lines.join('');
        this.lines = [];
        try {
          if (this.torn) { this.endLine(); this.torn = false; }
          await fs.promises.appendFile(this.file, chunk);
        } catch (e) { this.writeError(e); }
      }
    } finally {
      writing.delete(this.file);
      this.drain = null;
    }
  }

  flush() { return this.drain || Promise.resolve(); }

  // The file ends with a line break: what follows is a line of its own, not the end of a torn one (which would make
  // both one line that does not parse, and loading skip the one that came after too).
  endLine() { SessionStore.endLine(this.file); }
  static endLine(file) {
    const fd = fs.openSync(file, 'r+');
    try {
      const size = fs.fstatSync(fd).size;
      if (!size) return;
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) fs.writeSync(fd, '\n', size);
    } finally { fs.closeSync(fd); }
  }

  message(message, ordered = false) {
    this.noteChoices(ordered);
    return this.append({ type: 'message', message, at: Date.now() }, ordered);
  }
  // `choicesOf()` gives the conversation's current choices (sessionChoices); written when they differ from what the
  // file holds: before the next message, or at once (saveChoices) when the conversation has a file already.
  noteChoices(ordered = false) {
    const now = this.choicesOf?.();
    if (!now) return;
    const json = JSON.stringify(now);
    if (json === this.choicesJson) return;
    this.choicesJson = json;
    this.append({ type: 'meta', ...now, at: Date.now() }, ordered);
  }
  saveChoices() { if (this.started) this.noteChoices(); }
  toolStep(index, id, result, ordered = false) {
    const write = this.append(toolStep(index, id, result), ordered);
    return write ? write.then(() => !this.lost) : !this.lost;
  }
  // What the conversation is about now (the tab title); the newest one wins when the session is loaded.
  setTopic(topic) { this.append({ type: 'meta', topic, at: Date.now() }); }
  // The name the user gave the conversation with /rename (null: none again); it wins over the topic.
  setName(name) { this.append({ type: 'meta', name, at: Date.now() }); }
  // (the file is then compacted in the background: what precedes this reset is no longer loaded, see compactSession)
  reset(messages) {
    this.append({ type: 'reset', messages, at: Date.now() });
    clearTimeout(this.compactTimer);
    this.compactTimer = setTimeout(() => { compactSession(this.file, { owned: true }).catch(() => {}); }, 3000);
    this.compactTimer.unref?.();
  }
  // Where a turn ended (after how many messages) and the line shown then ("✻ Done at 14:05 · worked 1m 3s · …"):
  // the web console's view is rebuilt from the conversation (a reload, a restart) and puts it back under the answer.
  turnEnd(after, text) { this.append({ type: 'turn', after, text, at: Date.now() }); }
  // All of them again after the messages were replaced: a reset drops those before it (see App.messagesReplaced).
  setTurns(marks) { this.append({ type: 'turns', marks: marks.map(({ after, text }) => ({ after, text })), at: Date.now() }); }
  // What the conversation's requests have cost so far (USD, see pricing.js), written after each one; the newest wins.
  setCost(usd) { this.append({ type: 'meta', cost: usd, at: Date.now() }); }
  // Until when the conversation's prompt cache lasts (ms since epoch; 0: cold), for the footer's clock of a
  // resumed conversation (see CacheStats.clock), and what the cache holds (Agent.cacheState; null: nothing warm),
  // so that a restarted conversation knows it is warm. Written after each of its requests and compactions.
  setCacheUntil(until, state = null) {
    const json = JSON.stringify(state);
    const clock = until != null && until !== this.cacheUntil;
    if (!clock && json === (this.cacheStateJson ?? 'null')) return;
    if (clock) this.cacheUntil = until;
    this.cacheStateJson = json;
    this.append({ type: 'meta', ...(clock ? { cacheUntil: until } : {}), cacheState: state, at: Date.now() });
  }
  // The system prompt this conversation runs behind, kept so that a resumed one continues behind the same prompt
  // and so with the prompt cache it already has (see runtime.resumeSystemPrompt). Written when it first appears
  // and whenever it changes (after a compaction); the newest one wins when the session is loaded. With it goes the
  // fingerprint of the code that built it: after that code changes, a resumed conversation gets a new prompt.
  setSystemPrompt(text, promptCode = promptCodeVersion(this.cwd)) {
    if (!text || (text === this.systemPrompt && promptCode === this.promptCode)) return;
    this.systemPrompt = text;
    this.promptCode = promptCode;
    this.append({ type: 'meta', systemPrompt: text, promptCode, at: Date.now() });
  }

  static load(file) {
    const t = transcript();
    const fd = fs.openSync(file, 'r');
    try { readLinesSync(fd, 0, fs.fstatSync(fd).size, t.visit); } finally { fs.closeSync(fd); }
    return t.result();
  }

  // Same result as load, never shared with another caller. The web view can note the byte
  // ranges of pictures and tool results while reading, without keeping their contents.
  static async loadAsync(file, onRecord) {
    const t = transcript(onRecord);
    const handle = await fs.promises.open(file, 'r');
    try { await readLines(handle, 0, (await handle.stat()).size, t.visit); } finally { await handle.close(); }
    return t.result();
  }

  static list(cwd) { return resumeRows(listProjectSync(projectDir(cwd))); }
  static async listAsync(cwd) { return resumeRows(await listProject(projectDir(cwd))); }
}

function resumeRows(rows) {
  return rows.map(({ id, file, mtime, title, count }) => ({ id, file, mtime, title, count })).sort((a, b) => b.mtime - a.mtime);
}

function transcript(onRecord) {
  let messages = [], times = [], turns = [];
  let meta = {}, title = null, lastAt = 0;
  const steps = new Map();
  function recover() {
    if (!steps.size) return;
    const batch = recoveredBatch(messages.at(-1), steps);
    if (batch) {
      messages.push(batch);
      times.push(0); // don't grant file-write permission from a partial or reconstructed Read
    }
    steps.clear();
  }
  function visit(line, offset) {
    const e = parseRecord(line);
    if (!e) return;
    if (e.type === 'tool_step' && Number.isSafeInteger(e.index) && e.index >= 0) {
      steps.set(e.index, e);
      return;
    }
    if (e.type === 'meta') meta = { ...meta, ...e };
    else if (e.type === 'turn') turns.push({ after: e.after, text: e.text });
    else if (e.type === 'turns') turns = Array.isArray(e.marks) ? e.marks : [];
    else if (e.type === 'message' || e.type === 'reset') {
      lastAt = Math.max(lastAt, e.at || 0);
      // A normal batch's final message is authoritative. If we crashed before it arrived,
      // preserve receipts on subsequent resumes too, even after a new prompt was appended.
      if (e.type === 'reset' || (e.message.role === 'user' && Array.isArray(e.message.content) && e.message.content.some((b) => b?.type === 'tool_result'))) steps.clear();
      else recover();
      if (e.type === 'message') {
        messages.push(e.message);
        times.push(e.at || 0);
        if (!title && e.message.role === 'user') title = firstUserText(e.message);
      } else {
        meta = { ...meta, cacheState: null }; // no longer the cached prefix
        messages = e.messages;
        if (!title) for (const m of messages) if (m?.role === 'user' && (title = firstUserText(m))) break;
        times = new Array(messages.length).fill(0); // individual times unknown
        turns = [];
      }
      onRecord?.(e, offset, line.length);
    }
  }
  function result() {
    recover();
    turns = turns.filter((t) => Number.isInteger(t?.after) && t.after >= 1 && t.after <= messages.length && typeof t.text === 'string' && t.text)
      .sort((a, b) => a.after - b.after);
    if (typeof meta.firstPrompt === 'string' && meta.firstPrompt) title = meta.firstPrompt;
    return {
      messages, times, lastAt, meta, title, turns,
      topic: typeof meta.topic === 'string' && meta.topic.trim() ? meta.topic : null,
      name: typeof meta.name === 'string' && meta.name.trim() ? meta.name : null,
      systemPrompt: typeof meta.systemPrompt === 'string' && meta.systemPrompt.trim() ? meta.systemPrompt : null,
      promptCode: typeof meta.promptCode === 'string' ? meta.promptCode : null,
      cost: Number(meta.cost) > 0 ? Number(meta.cost) : 0,
      cacheUntil: Number.isFinite(meta.cacheUntil) && meta.cacheUntil >= 0 ? meta.cacheUntil : null,
      cacheState: meta.cacheState && typeof meta.cacheState === 'object' ? meta.cacheState : null,
      choices: typeof meta.modelChoice === 'string' && meta.modelChoice
        ? { modelChoice: meta.modelChoice, effortChoice: typeof meta.effortChoice === 'string' && meta.effortChoice ? meta.effortChoice : null }
        : null,
    };
  }
  return { visit, result };
}

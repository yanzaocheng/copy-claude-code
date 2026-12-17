// Background shells (Bash run_in_background) that outlive the process that started them.
//
// A background command (a dev server, a watcher) is not this program's work: a restart of the program (an update,
// the Restart tool, the web console taking up new code) must not stop it. So it does not hang on the process by pipes:
// its output goes to a file and its exit code to another, and a record of it is kept on disk, CONFIG_DIR/shells:
//
//   <uid>.json  {uid, id, owner, ownerPid, sessionId, command, description, cwd, startedAt, status, exitCode,
//                endedAt, released, seen, readPos, taskId, notified, winpid, msysPid, msysWinpid, pid, startKey, kind}
//   <uid>.log   what it printed (stdout and stderr)
//   <uid>.exit  its exit code, written by the shell when the command ends (bash only)
//   <uid>.pid   on Windows, the MSYS process id of the shell (how its tree is found, see utils/shell.js)
//
// Ownership: the process that runs the session (`ownerPid`, and `owner`, the session's id in a process that runs
// several, the web console). When the session ends (/exit, closed in the console), its shells are killed. When the
// process restarts for the session to go on, they are `released` instead, under the conversation's id, and the next
// process takes them up (adopt) when it loads that conversation: same ids, the output not yet read still to read.
// What nobody takes up (a crash, a conversation never opened again) is killed after a while (sweep).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from '../utils/proc.js';
import { CONFIG_DIR } from '../config.js';
import { spawnShell, findPs, parsePsRows, msysTree, killTree, killTreeSync, processAlive, runAsync } from '../utils/shell.js';
import { OutputDecoder } from '../utils/encoding.js';
import { writeJson } from '../utils/jsonfile.js';
import { stripAnsi } from '../ui/ansi.js';

const isWin = process.platform === 'win32';
export const shellTiming = {
  orphanMs: 10 * 60_000, // a shell nobody took up after its process went away: killed (sweep)
  keepEndedMs: 24 * 3600_000, // an ended one's files, left by a process that is gone
  heartbeatMs: 60_000,
  adoptedCheckMs: 1000, // no ChildProcess after a handover: check the local exit file even with no page open
};
export const MAX_SHELL_WAIT_MS = 600_000;
const MAX_ENDED = 50; // ended shells kept listed per session (their unread output with them)
const READ_MAX = 5_000_000; // new output past this is read from its last READ_KEEP bytes
const READ_KEEP = 2_000_000;

export const shellsDir = () => path.join(CONFIG_DIR, 'shells');
const fileOf = (uid, ext) => path.join(shellsDir(), `${uid}.${ext}`);

// uid -> {rec, child, timer?, waiters?}: child when we started it; null when we took it up
const shells = new Map();
const listeners = new Map(); // runtime owner -> wake its session (never an agent or a paid request)
let counter = 0;
let heartbeat = null;

const ownedBy = (rec, owner) => rec.owner === (owner ?? null);
const owns = (rec) => shells.get(rec.uid)?.rec === rec;

function save(rec) {
  try {
    writeJson(fileOf(rec.uid, 'json'), rec);
  } catch { /* the shell runs all the same; only taking it up after a restart needs this */ }
}

function readRec(file) {
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    return rec && typeof rec.uid === 'string' && `${rec.uid}.json` === path.basename(file)
      && typeof rec.id === 'string' && /^bash_\d+$/.test(rec.id)
      && ['running', 'completed', 'failed', 'killed'].includes(rec.status) ? rec : null;
  } catch { return null; }
}

function removeFiles(uid) {
  for (const ext of ['json', 'log', 'exit', 'pid']) {
    try { fs.rmSync(fileOf(uid, ext), { force: true }); } catch { /* still open (Windows): the sweep tries again */ }
  }
}

function startHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    const now = Date.now();
    for (const { rec } of shells.values()) {
      if (rec.status !== 'running') continue;
      learnMsysSoon(rec, 1, 0);
      rec.seen = now;
      save(rec);
    }
  }, shellTiming.heartbeatMs);
  heartbeat.unref?.();
}

// The terminal record itself is the pending event. Reading the final result, explicitly stopping a shell or
// taking its notification consumes it, including across restarts. A notification never consumes the output.
export function onShellDone(owner, wake) {
  listeners.set(owner, wake);
  return () => { if (listeners.get(owner) === wake) listeners.delete(owner); };
}

export function takeShellEvents(owner, sessionId, accept = () => true) {
  const events = [];
  for (const { rec } of shells.values()) {
    if (!ownedBy(rec, owner) || rec.sessionId !== sessionId || rec.status === 'running' || rec.notified || !accept(rec.taskId)) continue;
    rec.notified = true;
    save(rec);
    // Do not promote command lines, descriptions or log text (even a single line) into harness messages.
    const { id, status, exitCode, startedAt, endedAt } = rec;
    let unread = 0;
    try { unread = Math.max(0, fs.statSync(fileOf(rec.uid, 'log')).size - rec.readPos); } catch { /* gone */ }
    events.push({ id, status, exitCode: Number.isInteger(exitCode) ? exitCode : null, duration: Math.max(0, endedAt - startedAt), unread });
  }
  return events;
}

function ended(s) {
  clearInterval(s.timer);
  for (const wake of s.waiters || []) wake();
  const { rec } = s;
  // Let BashOutput (including a wait just woken, or a read which discovered the exit) acknowledge it first.
  if (!rec.notified) setImmediate(() => {
    if (owns(rec) && !rec.notified) listeners.get(rec.owner)?.();
  }).unref();
}

function finish(rec, status, exitCode = null) {
  if (rec.status !== 'running') return rec;
  Object.assign(rec, { status, exitCode, endedAt: Date.now() });
  save(rec);
  if (owns(rec)) ended(shells.get(rec.uid));
  return rec;
}

function detach(s) {
  shells.delete(s.rec.uid);
  clearInterval(s.timer);
  for (const wake of s.waiters || []) wake();
  if (!shells.size) { clearInterval(heartbeat); heartbeat = null; }
}

// ---------------------------------------------------------------- who a shell is (so as not to kill another process)

// POSIX: when a process started (/proc on Linux, ps elsewhere): with its pid, what tells it from a later process that
// got the same number.
function startKey(pid) {
  if (isWin || !pid) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null; // (field 22, after the name)
  } catch { /* not Linux */ }
  try {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 ? r.stdout.trim() || null : null;
  } catch { return null; }
}

let psRows = null;
// MSYS's process list (`ps -W`), null when there is none; the last one is used for 2 seconds. msysRows blocks (for
// the exit, after which nothing would finish a kill); msysRowsAsync does not (the web console's process runs every
// session: `ps -W` takes up to seconds, and all of them would stop for it).
function msysRows() {
  if (psRows && Date.now() - psRows.at < 2000) return psRows.rows;
  const ps = findPs();
  let rows = null;
  if (ps) {
    try {
      const r = spawnSync(ps, ['-W'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      if (r.status === 0) rows = parsePsRows(r.stdout);
    } catch { /* no ps */ }
  }
  psRows = { at: Date.now(), rows };
  return rows;
}
let psLoading = null; // the listing on its way, shared by those who ask meanwhile
function msysRowsAsync() {
  if (psRows && Date.now() - psRows.at < 2000) return Promise.resolve(psRows.rows);
  psLoading ??= (async () => {
    const ps = findPs();
    const r = ps ? await runAsync(ps, ['-W'], { timeout: 5000 }) : null;
    const rows = r?.code === 0 ? parsePsRows(r.out) : null;
    psRows = { at: Date.now(), rows };
    return rows;
  })().finally(() => { psLoading = null; });
  return psLoading;
}

// Windows: the shell's MSYS id (it writes it at its start) and the Windows id of that process, once known.
function learnMsys(rec, rows) {
  if (!isWin || rec.kind !== 'bash' || (rec.msysPid && rec.msysWinpid)) return;
  if (!rec.msysPid) {
    const n = parseInt(String(readFile(fileOf(rec.uid, 'pid')) || ''), 10);
    if (Number.isFinite(n)) rec.msysPid = n;
  }
  if (rec.msysPid && !rec.msysWinpid) {
    const row = rows?.find((r) => r.pid === rec.msysPid);
    if (row) rec.msysWinpid = row.winpid;
  }
}

function readFile(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }

// The same without blocking: right after the start (Node puts the shell it starts, Git Bash's launcher, in a job
// object killed when Node exits, the real bash under it and what it starts not; once this process is gone, only the
// real bash's id tells whether the command still runs), and for a status asked of a shell taken up without it.
// Tried a few times: the shell writes its id as it starts. Not in ps any more (the listing worked): `msysGone`.
const looking = new WeakSet(); // the records a lookup runs for
function learnMsysSoon(rec, tries = 5, delay = 700) {
  if (!isWin || rec.kind !== 'bash' || tries <= 0 || looking.has(rec)) return;
  looking.add(rec);
  const again = () => { looking.delete(rec); learnMsysSoon(rec, tries - 1); };
  const timer = setTimeout(() => {
    if (!owns(rec) || rec.msysWinpid || rec.msysGone || rec.status !== 'running') { looking.delete(rec); return; }
    const n = rec.msysPid || parseInt(String(readFile(fileOf(rec.uid, 'pid')) || ''), 10);
    const ps = findPs();
    if (!Number.isFinite(n) || !ps) { again(); return; }
    rec.msysPid = n;
    let out = '';
    let child;
    try { child = spawn(ps, ['-W'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { looking.delete(rec); return; }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => looking.delete(rec));
    child.on('close', (code) => {
      looking.delete(rec);
      if (!owns(rec) || rec.status !== 'running') return;
      const rows = code === 0 ? parsePsRows(out) : [];
      const row = rows.find((r) => r.pid === n);
      if (row) { rec.msysWinpid = row.winpid; save(rec); } else if (rows.length) rec.msysGone = true; else learnMsysSoon(rec, tries - 1);
    });
    child.unref();
  }, delay);
  timer.unref?.();
}

// Whether the command still runs, for a shell this process did not start (it has no child object to ask). Asked
// twice a second while a page shows the session: nothing here blocks on another program.
const keyChecked = new WeakMap(); // record -> when its process's start time was last compared
function stillRunning(rec) {
  if (isWin) {
    if (rec.msysWinpid) return processAlive(rec.msysWinpid);
    if (rec.msysGone) return false;
    if (!rec.msysPid) {
      const n = parseInt(String(readFile(fileOf(rec.uid, 'pid')) || ''), 10);
      if (Number.isFinite(n)) rec.msysPid = n;
    }
    // (an adopted shell whose process did not get to know it: looked up in the background, running until then)
    if (rec.msysPid && rec.kind === 'bash') { learnMsysSoon(rec, 1, 0); return true; }
    return processAlive(rec.winpid);
  }
  if (!rec.pid) return false;
  if (processAlive(rec.pid)) {
    // another process may have its number by now: its start time tells (ps on macOS: once a minute is enough)
    if (rec.startKey && !rec.pidReused && Date.now() - (keyChecked.get(rec) || 0) > 60_000) {
      keyChecked.set(rec, Date.now());
      const key = startKey(rec.pid);
      if (key && key !== rec.startKey) rec.pidReused = true;
    }
    return !rec.pidReused;
  }
  // the shell has ended; what it left running in its process group is its
  try { process.kill(-rec.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// What the files say of a shell that was running: ended with a code, ended otherwise (killed), or still running.
function refresh(rec) {
  if (rec.status !== 'running') return rec;
  const code = readFile(fileOf(rec.uid, 'exit'));
  if (code !== null && code.trim() !== '') {
    const exitCode = parseInt(code, 10);
    return finish(rec, 'completed', Number.isFinite(exitCode) ? exitCode : null);
  }
  return stillRunning(rec) ? rec : finish(rec, 'killed');
}

// The processes of a recorded shell, killed: on Windows everything MSYS says is under it or in its group, with its
// launcher (only while the shell is known to be the same process); elsewhere its process group.
// `rows`: MSYS's process list (msysRows).
function treeOf(rec, rows) {
  if (!isWin) return null;
  learnMsys(rec, rows);
  const pids = new Set();
  const own = rows && rec.msysPid ? rows.find((r) => r.pid === rec.msysPid) : null;
  const same = own && (!rec.msysWinpid || own.winpid === rec.msysWinpid);
  if (rows && rec.msysPid) for (const p of msysTree(rows, same || !own ? rec.msysPid : -1)) pids.add(p);
  if (same || (!rows && processAlive(rec.winpid))) pids.add(rec.winpid);
  return [...pids].filter(Boolean);
}

function killRecordedSync(rec) {
  if (isWin) {
    const pids = treeOf(rec, msysRows());
    if (!pids.length) return;
    const args = ['/F', '/T'];
    for (const pid of pids) args.push('/PID', String(pid));
    try { spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore', timeout: 10_000 }); } catch { /* gone */ }
    return;
  }
  if (stillRunning(rec)) { try { process.kill(-rec.pid, 'SIGKILL'); } catch { /* gone */ } }
}

async function killRecorded(rec) {
  if (!isWin) { killRecordedSync(rec); return; }
  const pids = treeOf(rec, await msysRowsAsync());
  if (!pids.length) return;
  const args = ['/F', '/T'];
  for (const pid of pids) args.push('/PID', String(pid));
  await runAsync('taskkill', args, { timeout: 10_000 });
}

// ---------------------------------------------------------------- the shells of this process

// A background command: started with its output into a file. Returns its id (bash_N).
export function startShell({ shell, command, cwd, env, stdin, owner = null, sessionId = null, taskId = null, description = '' }) {
  fs.mkdirSync(shellsDir(), { recursive: true });
  const uid = crypto.randomUUID();
  // (not 'a': on Windows that is append-only access, to which MSYS programs, bash's own echo included, cannot write;
  // the processes of the command share this one handle, and its position)
  const out = fs.openSync(fileOf(uid, 'log'), 'w');
  let child;
  try {
    child = spawnShell(shell, command, {
      cwd, env, stdin, out,
      exitFile: shell.kind === 'bash' ? fileOf(uid, 'exit') : null,
      pidFile: isWin && shell.kind === 'bash' ? fileOf(uid, 'pid') : null,
    });
  } finally {
    try { fs.closeSync(out); } catch { /* the child has its own */ }
  }
  const rec = {
    uid, id: `bash_${++counter}`, owner, ownerPid: process.pid, sessionId, taskId, notified: false, command, description: String(description || ''),
    cwd, startedAt: Date.now(), status: 'running', exitCode: null, endedAt: null, released: null, seen: Date.now(), readPos: 0,
    kind: shell.kind, winpid: isWin ? child.pid : null, pid: isWin ? null : child.pid, startKey: isWin ? null : startKey(child.pid),
    msysPid: null, msysWinpid: null,
  };
  shells.set(uid, { rec, child });
  // not this process's to wait for: it would keep a process that is done (a restart) from exiting
  child.unref();
  child.stdin?.unref?.();
  child.on('exit', (code, signal) => {
    // A released child can still fire in the old host. Never overwrite its new owner or resurrect deleted files.
    if (owns(rec)) finish(rec, signal ? 'killed' : 'completed', code);
  });
  child.on('error', (e) => {
    if (!owns(rec) || rec.status !== 'running') return;
    try { fs.appendFileSync(fileOf(uid, 'log'), `\n${e.message}\n`); } catch { /* none */ }
    finish(rec, 'failed');
  });
  save(rec);
  learnMsysSoon(rec);
  // Keep pending events through this batch, even for a long build that started before all the short ones.
  const history = [...shells.values()].filter(({ rec: r }) => r.owner === owner && r.status !== 'running' && (r.notified || !listeners.has(owner)));
  history.sort((a, b) => a.rec.endedAt - b.rec.endedAt);
  for (const s of history.slice(0, -MAX_ENDED)) { detach(s); removeFiles(s.rec.uid); }
  startHeartbeat();
  return rec.id;
}

function entryOf(id, owner) {
  for (const s of shells.values()) if (s.rec.id === id && ownedBy(s.rec, owner)) return s;
  return null;
}

function current(s) { return s.child ? s.rec : refresh(s.rec); }

export function listShells(owner) {
  return [...shells.values()].filter((s) => ownedBy(s.rec, owner)).map(current).sort((a, b) => a.startedAt - b.startedAt)
    .map((r) => ({ id: r.id, command: r.command, description: r.description || '', status: r.status, exitCode: r.exitCode, startedAt: r.startedAt }));
}

export const hasShell = (id, owner) => Boolean(entryOf(id, owner));

// Only an explicit wait keeps the event loop alive. Abort, release and close cancel the wait, not the shell.
export async function waitShell(id, owner, ms, signal) {
  signal?.throwIfAborted();
  const s = entryOf(id, owner);
  if (!s || current(s).status !== 'running' || !(ms > 0)) return;
  await new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      s.waiters.delete(done);
      signal?.removeEventListener('abort', done);
      if (signal?.aborted || !owns(s.rec)) reject(Object.assign(new Error('Shell wait cancelled'), { name: 'AbortError' }));
      else resolve();
    };
    const timer = setTimeout(done, Math.min(ms, MAX_SHELL_WAIT_MS));
    (s.waiters ??= new Set()).add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// The output a shell printed since it was last read: {status, exitCode, text, skipped (bytes not read: too much)}.
export function readShell(id, owner) {
  const s = entryOf(id, owner);
  if (!s) return null;
  const rec = current(s);
  const final = rec.status !== 'running';
  let changed = final && !rec.notified;
  if (final) rec.notified = true;
  let text = '';
  let skipped = 0;
  try {
    const size = fs.statSync(fileOf(rec.uid, 'log')).size;
    if (size < rec.readPos) rec.readPos = 0; // (cut down meanwhile)
    let start = rec.readPos;
    if (size - start > READ_MAX) { skipped = size - READ_KEEP - start; start = size - READ_KEEP; }
    const len = size - start;
    if (len > 0) {
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(fileOf(rec.uid, 'log'), 'r');
      let n;
      try { n = fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
      // whole lines (a line still being written may end inside a character): its end is read next time
      const decoder = new OutputDecoder();
      text = decoder.write(buf.subarray(0, n));
      let consumed = n - (decoder.pending?.length || 0);
      if (final) { text += decoder.end(); consumed = n; }
      rec.readPos = start + consumed;
      changed = true;
    }
  } catch { /* no output file (yet) */ }
  if (changed) save(rec);
  return { status: rec.status, exitCode: rec.exitCode, text: stripAnsi(text), skipped, log: fileOf(rec.uid, 'log') };
}

export async function killShell(id, owner) {
  const s = entryOf(id, owner);
  if (!s) return { found: false };
  const rec = current(s);
  if (rec.status !== 'running') {
    if (!rec.notified) { rec.notified = true; save(rec); }
    return { found: true, status: rec.status, command: rec.command };
  }
  rec.notified = true; // KillShell itself reports the cancellation
  finish(rec, 'killed');
  if (s.child) await killTree(s.child, { orphans: true }); // still running: the shell, or what it left running
  else await killRecorded(rec);
  return { found: true, killed: true, command: rec.command };
}

// The session ends (every session of the process when `owner` is not given): its shells are killed, their files go.
// `sync`: done before it returns, for a process that exits next; else without blocking (the web console's process
// goes on, with its other sessions), the files removed once the kill is done.
export function endShells(owner, { sync = true } = {}) {
  for (const [uid, s] of shells) {
    if (owner !== undefined && !ownedBy(s.rec, owner)) continue;
    detach(s);
    if (s.rec.status !== 'running') { removeFiles(uid); continue; }
    if (sync) {
      if (s.child) killTreeSync(s.child, { orphans: true });
      else killRecordedSync(s.rec);
      removeFiles(uid);
    } else {
      // (its record goes first: a session taking up the conversation meanwhile must not take up a shell being killed)
      try { fs.rmSync(fileOf(uid, 'json'), { force: true }); } catch { /* gone */ }
      (s.child ? killTree(s.child, { orphans: true }) : killRecorded(s.rec)).catch(() => {}).finally(() => removeFiles(uid));
    }
  }
}

// The process restarts and the session goes on in the next one (conversation `sessionId`): the shells keep running,
// left for it to take up. Ended ones go along (their output may not have been read).
export function releaseShells(owner, sessionId) {
  const now = Date.now();
  for (const s of shells.values()) {
    if (owner !== undefined && !ownedBy(s.rec, owner)) continue;
    const rec = current(s);
    if (rec.status === 'running') learnMsys(rec, isWin && rec.kind === 'bash' && !rec.msysWinpid ? msysRows() : null);
    Object.assign(rec, { released: now, seen: now, sessionId: rec.sessionId || sessionId, owner: null });
    save(rec);
    detach(s);
  }
}

// The conversation `sessionId` is loaded in this process (`owner`): the shells a process before it left for it are
// this one's now. Returns {adopted, waiting}: `waiting`, those still held by a process that runs (it is handing the
// session over and has not let go yet: ask again).
export function adoptShells({ owner = null, sessionId }) {
  let adopted = 0;
  let waiting = 0;
  if (!sessionId) return { adopted, waiting };
  let names = [];
  try { names = fs.readdirSync(shellsDir()).filter((n) => n.endsWith('.json')); } catch { return { adopted, waiting }; }
  for (const name of names) {
    const rec = readRec(path.join(shellsDir(), name));
    if (!rec || rec.sessionId !== sessionId || shells.has(rec.uid)) continue;
    const n = Number(rec.id.slice(5));
    if (Number.isSafeInteger(n) && n > counter) counter = n; // reserve ids even during a slow handover
    const held = !rec.released && rec.ownerPid && rec.ownerPid !== process.pid && processAlive(rec.ownerPid);
    if (held) { waiting++; continue; }
    Object.assign(rec, { owner, ownerPid: process.pid, released: null, seen: Date.now() });
    refresh(rec);
    save(rec);
    const s = { rec, child: null };
    shells.set(rec.uid, s);
    if (rec.status === 'running') {
      s.timer = setInterval(() => refresh(rec), shellTiming.adoptedCheckMs);
      s.timer.unref();
    } else ended(s);
    adopted++;
  }
  if (adopted) startHeartbeat();
  return { adopted, waiting };
}

// Shells nobody took up: a process that went away without a word (a crash) or released them for a next process that
// never loaded the conversation. Killed after shellTiming.orphanMs; the files of ended ones go after keepEndedMs.
let lastSweep = 0;
export async function sweepShells(now = Date.now(), { force = false } = {}) {
  if (!force && now - lastSweep < 5 * 60_000) return; // (every process of the program asks: once in a while is enough)
  lastSweep = now;
  let names = [];
  try { names = fs.readdirSync(shellsDir()); } catch { return; }
  for (const name of names) {
    if (/\.tmp$/.test(name)) {
      try { if (now - fs.statSync(path.join(shellsDir(), name)).mtimeMs > 60_000) fs.rmSync(path.join(shellsDir(), name), { force: true }); } catch { /* gone */ }
      continue;
    }
    if (!name.endsWith('.json')) continue;
    const rec = readRec(path.join(shellsDir(), name));
    if (!rec || shells.has(rec.uid)) continue;
    const ownerAlive = rec.ownerPid && rec.ownerPid !== process.pid && processAlive(rec.ownerPid);
    if (ownerAlive && !rec.released) continue; // its process has it
    const since = rec.released || rec.seen || rec.startedAt || 0;
    refresh(rec);
    if (rec.status === 'running') {
      if (now - since < shellTiming.orphanMs) continue;
      rec.status = 'killed';
      await killRecorded(rec);
      rec.endedAt = now;
      save(rec);
      continue;
    }
    if (now - (rec.endedAt || since) > shellTiming.keepEndedMs) removeFiles(rec.uid);
  }
}

// Shared helpers, host reference, workspace registry, path security guards, and workspace SSE hub for web API routes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from '../../utils/jsonfile.js';
import { CONFIG_DIR, configRoot, settingsFiles } from '../../config.js';
import { projectDir } from '../../core/session.js';
import { listAllSessions, invalidateSessionsCache, runningSessions, projectsRoot, httpError } from '../data.js';

export const isWin = process.platform === 'win32';
export const home = os.homedir();

export const mask = (key) => {
  const k = String(key || '');
  if (!k) return '';
  return k.length <= 10 ? `${k.slice(0, 2)}…` : `${k.slice(0, 6)}…${k.slice(-4)}`;
};
export const safe = (fn) => { try { return fn(); } catch { return null; } };
export const same = (a, b) => (isWin ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
export const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};
export const windowsDrivePath = (p) => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p);
export const explorerPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
export const isFile = (p) => { try { return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; } };
export const displayName = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40);

// The sessions the console runs in its own process (see host.js): set by the server.
let host = null;
export function useHost(h) { host = h; }
export function getHost() { return host; }

export function rememberedChoice() {
  try {
    const json = JSON.parse(fs.readFileSync(settingsFiles(home).user, 'utf8').replace(/^\uFEFF/, ''));
    return json?.remembered?.gateway || {};
  } catch { return {}; }
}

export function scopeFile(scope, project) {
  const cwd = project && fs.existsSync(project) ? project : null;
  if (scope === 'user') return settingsFiles(home).user;
  if (!cwd) throw httpError(400, '项目设置需要先选一个项目');
  const files = settingsFiles(cwd);
  if (!files[scope]) throw httpError(400, 'scope must be user, project or local');
  return files[scope];
}

// ---------------------------------------------------------------- projects and workspaces

// Whether a folder is there, without the request waiting for it: a folder on a network drive that is gone (a VPN that
// dropped) takes the system a long time to say so, and a synchronous look from the page's refresh every few seconds
// would stop every session of the console that long. What was found last is answered (a folder not looked at yet
// counts as there), and it is looked at again in the background, at most every 30 s and one look at a time.
const folders = new Map(); // path -> {there, at, looking}
export function folderThere(dir) {
  let e = folders.get(dir);
  if (!e) folders.set(dir, e = { there: true, at: 0, looking: false });
  if (!e.looking && Date.now() - e.at > 30_000) {
    e.looking = true;
    fs.promises.stat(dir).then((st) => st.isDirectory(), () => false).then((there) => Object.assign(e, { there, at: Date.now(), looking: false }));
  }
  return e.there;
}
// The same, waited for a moment (for a list the user asked for): false when it does not answer in time.
export const folderThereSoon = (dir, ms = 1500) => Promise.race([
  fs.promises.stat(dir).then((st) => st.isDirectory(), () => false),
  new Promise((resolve) => { setTimeout(resolve, ms, false).unref(); }),
]);

// 工作区: folders the user added to the sidebar (添加工作区), listed with the projects that have conversations, also
// before the first one runs there. CONFIG_DIR/workspaces.json, {dirs: [{cwd, added}]}, newest first.
const workspacesFile = () => path.join(CONFIG_DIR, 'workspaces.json');
export function addedWorkspaces() {
  let list = null;
  try { list = JSON.parse(fs.readFileSync(workspacesFile(), 'utf8'))?.dirs; } catch { /* none yet */ }
  return Array.isArray(list) ? list.filter((w) => typeof w?.cwd === 'string' && path.isAbsolute(w.cwd)) : [];
}
export function saveWorkspaces(dirs) {
  writeJson(workspacesFile(), { dirs }, { pretty: true });
  return dirs;
}
export function addWorkspace(body) {
  const raw = typeof body?.cwd === 'string' ? body.cwd.trim() : '';
  if (!raw || !path.isAbsolute(raw) || (isWin && !windowsDrivePath(raw))) throw httpError(400, '无效的目录');
  const cwd = path.resolve(raw);
  let st = null;
  try { st = fs.statSync(cwd); } catch { throw httpError(404, '目录不存在'); }
  if (!st.isDirectory()) throw httpError(400, '这不是一个目录');
  const rest = addedWorkspaces().filter((w) => !same(w.cwd, cwd));
  return { cwd, workspaces: saveWorkspaces([{ cwd, added: Date.now() }, ...rest]) };
}
export function removeWorkspace(body) {
  const cwd = typeof body?.cwd === 'string' ? body.cwd : '';
  if (!cwd) throw httpError(400, '无效的目录');
  return { workspaces: saveWorkspaces(addedWorkspaces().filter((w) => !same(w.cwd, cwd))) };
}

// The directories the conversations ran in (their projects), with their state directory: what the memory and
// extension pages list, and where their files may be edited.
export async function knownProjects() {
  const byCwd = new Map();
  const keyOf = (cwd) => (isWin ? path.resolve(cwd).toLowerCase() : path.resolve(cwd));
  for (const s of await listAllSessions()) {
    if (!s.cwd) continue;
    const key = keyOf(s.cwd);
    const p = byCwd.get(key);
    if (!p) byCwd.set(key, { cwd: s.cwd, dir: s.dir, sessions: 1, lastUsed: s.mtime });
    else { p.sessions++; p.lastUsed = Math.max(p.lastUsed, s.mtime); }
  }
  // the folders added to the 工作区, also before a conversation ran there
  for (const w of addedWorkspaces()) {
    if (!byCwd.has(keyOf(w.cwd)) && folderThere(w.cwd)) byCwd.set(keyOf(w.cwd), { cwd: w.cwd, dir: path.basename(projectDir(w.cwd)), sessions: 0, lastUsed: w.added || 0 });
  }
  return [...byCwd.values()].sort((a, b) => b.lastUsed - a.lastUsed);
}

export function vscodePath() {
  if (!isWin) return null;
  const editions = [['Microsoft VS Code', 'Code.exe'], ['Microsoft VS Code Insiders', 'Code - Insiders.exe']];
  const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(windowsDrivePath);
  for (const [folder, exe] of editions) {
    for (const root of roots) {
      const file = path.join(root, folder, exe);
      if (isFile(file)) return file;
    }
  }
  // A non-default install can be on PATH via its executable directory or via VS Code's bin directory.
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!windowsDrivePath(dir)) continue;
    for (const root of path.basename(dir).toLowerCase() === 'bin' ? [dir, path.dirname(dir)] : [dir]) {
      for (const [, exe] of editions) {
        const file = path.join(root, exe);
        if (isFile(file)) return file;
      }
    }
  }
  return null;
}

let vscodeCache;
export function vscodeAvailable() {
  if (!vscodeCache || Date.now() >= vscodeCache.until) vscodeCache = { found: Boolean(vscodePath()), until: Date.now() + 60_000 };
  return vscodeCache.found;
}

// ---------------------------------------------------------------- editable file security guards

// Whether the console may read and write `file`: instructions, memory, settings and extensions, of the user and of
// the known projects. Never the keys (gateway.json, providers.json), the conversations or anything else.
export async function editable(file) {
  const f = path.resolve(file);
  const ext = path.extname(f).toLowerCase();
  const extDirs = (root) => ['skills', 'agents', 'prompts'].some((d) => inside(f, path.join(root, d))) && ext === '.md';
  if (['SEV.md', 'CLAUDE.md', 'settings.json', 'system-prompt.md'].some((n) => same(f, path.join(CONFIG_DIR, n)))) return true;
  if (extDirs(CONFIG_DIR)) return true;
  if (inside(f, projectsRoot()) && ext === '.md' && path.basename(path.dirname(f)) === 'memory' && same(path.dirname(path.dirname(path.dirname(f))), projectsRoot())) return true;
  for (const p of await knownProjects()) {
    const cwd = p.cwd;
    if (!inside(f, cwd)) continue;
    const names = ['SEV.md', 'SEV.local.md', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json', path.join('.claude', 'CLAUDE.md')];
    if (names.some((n) => same(f, path.join(cwd, n)))) return true;
    const root = configRoot(cwd);
    if (['settings.json', 'settings.local.json', 'system-prompt.md', 'system-prompt.local.md'].some((n) => same(f, path.join(root, n)))) return true;
    if (extDirs(path.join(cwd, '.claude')) || extDirs(root)) return true;
  }
  return false;
}

export async function checkedPath(p) {
  if (typeof p !== 'string' || !p.trim()) throw httpError(400, 'path is required');
  const file = path.resolve(p);
  if (!(await editable(file))) throw httpError(403, '这个文件不能在控制台里打开');
  return file;
}

export async function checkedProject(project) {
  if (!project || !(await knownProjects()).some((p) => same(p.cwd, project)) || !fs.existsSync(project)) throw httpError(400, '请选择一个已知的项目');
  return path.resolve(project);
}

export function readFileInfo(file) {
  let text = null;
  let mtime = null;
  try { text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { /* not there yet */ }
  return { path: file, exists: text !== null, text: text ?? '', mtime };
}

// ---------------------------------------------------------------- workspace payload & SSE hub

export const running = async () => {
  const list = await runningSessions();
  return new Map(list.filter((r) => r.status?.sessionId).map((r) => [r.status.sessionId, r]));
};

export async function workspacePayload({ fresh = false } = {}) {
  const [live, list] = await Promise.all([runningSessions(), listAllSessions({ fresh })]);
  const peersById = new Map(live.filter((r) => r.status?.sessionId).map((r) => [r.status.sessionId, r.peerId]));
  return {
    sessions: list.map(({ file, ...s }) => ({ ...s, running: peersById.get(s.id) ?? null })),
    live,
    projectOpen: { explorer: isWin, vscode: vscodeAvailable() },
    workspaces: addedWorkspaces().filter((w) => folderThere(w.cwd)),
  };
}

// Global sidebar SSE hub (/api/workspace/events): replaces every open browser tab polling /api/sessions every 5s.
// One shared async check broadcasts only when the serialized payload changes, and stops completely when no tab listens.
const wsClients = new Map(); // res -> when this page subscribed
const recentFinishIds = new Set();
let wsLastJson = '';
let wsPollTimer = null;
let wsPingTimer = null;
let wsNotifyTimer = null;
let wsSending = false;

// Hosted tasks push immediately. For CLI processes, pick up actual finish records
// from the existing peer snapshot; never infer a finish from a disappearing peer.
export function publishTaskFinish(event) {
  if (!wsClients.size || !event?.id || recentFinishIds.has(event.id)) return;
  recentFinishIds.add(event.id);
  if (recentFinishIds.size > 256) recentFinishIds.delete(recentFinishIds.values().next().value);
  const frame = `event: task-finished\ndata: ${JSON.stringify(event)}\n\n`;
  for (const [res, since] of wsClients) {
    if (event.at < since || res.destroyed || res.writableEnded) continue;
    try { res.write(frame); } catch { wsClients.delete(res); }
  }
}

async function broadcastWorkspace({ fresh = false, force = false } = {}) {
  if (!wsClients.size || wsSending) return;
  wsSending = true;
  try {
    const payload = await workspacePayload({ fresh });
    for (const { status } of payload.live) {
      if (Array.isArray(status?.recentFinishes)) for (const event of status.recentFinishes) publishTaskFinish(event);
    }
    const json = JSON.stringify(payload);
    if (!force && json === wsLastJson) return;
    wsLastJson = json;
    const frame = `event: workspace\ndata: ${json}\n\n`;
    for (const res of wsClients.keys()) {
      try { if (!res.destroyed && !res.writableEnded) res.write(frame); } catch { wsClients.delete(res); }
    }
  } catch { /* next tick */ } finally { wsSending = false; }
}

export function notifyWorkspace({ invalidate = false } = {}) {
  if (invalidate) invalidateSessionsCache();
  if (!wsClients.size) return;
  if (wsNotifyTimer) return;
  wsNotifyTimer = setTimeout(() => {
    wsNotifyTimer = null;
    broadcastWorkspace({ fresh: invalidate });
  }, 200);
  wsNotifyTimer.unref?.();
}

export function subscribeWorkspace(res, { opened = () => {}, closed = () => {} } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write('retry: 3000\n\n');
  wsClients.set(res, Date.now());
  opened();
  if (!wsPollTimer) {
    wsPollTimer = setInterval(() => broadcastWorkspace(), 4000);
    wsPollTimer.unref?.();
  }
  if (!wsPingTimer) {
    wsPingTimer = setInterval(() => {
      for (const c of wsClients.keys()) {
        try { if (!c.destroyed && !c.writableEnded) c.write(': ping\n\n'); } catch { wsClients.delete(c); }
      }
    }, 25_000);
    wsPingTimer.unref?.();
  }
  res.once('close', () => {
    wsClients.delete(res);
    closed();
    if (!wsClients.size) {
      clearInterval(wsPollTimer); wsPollTimer = null;
      clearInterval(wsPingTimer); wsPingTimer = null;
      clearTimeout(wsNotifyTimer); wsNotifyTimer = null;
      wsLastJson = '';
    }
  });
  workspacePayload().then((payload) => {
    if (res.destroyed || res.writableEnded) return;
    const json = JSON.stringify(payload);
    wsLastJson = json;
    res.write(`event: workspace\ndata: ${json}\n\n`);
  }).catch(() => {});
}

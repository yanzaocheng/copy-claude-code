// The local web console's API (see server.js): each route is [method, pattern, handler(req, params, body, url)]
// answering with a value (sent as JSON) or {raw: {type, data, name?}} for a file, or throwing httpError.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from '../utils/proc.js';
import { readJson, writeJson } from '../utils/jsonfile.js';
import {
  CONFIG_DIR, INSTALL_DIR, SOURCE_CHECKOUT, VERSION, BASIC_SETTINGS, KNOWN_KEYS, loadConfig, settingsFiles,
  writeConfigSetting, unsetConfigSetting, rememberChoice, updateSettingsFile, applyRememberedChoices, pickedModels, savePickedModels,
  projectRisk, projectTrusted, trustProject,
} from '../config.js';
import {
  PRESETS, GATEWAY_PROVIDER, readConnections, saveConnection, removeConnection, providerInfo, connectedProviders,
  listProviderModels, testProviderModel, modelsDevCatalogue, enrichModels, cleanProviderId, nextInstanceId,
  normalizeBaseUrl, validBaseUrl, parseEffortInfo, withKnownEffort,
} from '../providers/providers.js';
import { gatewayLogin, loginWithKey, clearGatewayLogin, fetchGatewayAccount, fetchGatewayModels, keptGatewayList } from '../providers/gateway.js';
import { effortSupported } from '../providers/api.js';
import { shownEffort } from '../session/page.js';
import { checkForUpdate, installUpdate, installTiming } from '../updater.js';
import { loadAgents, loadSkills } from '../core/agents.js';
import {
  DEFAULT_MAIN_PROMPT, VALID_PROMPT_ID, promptFiles, promptDirs, formatPromptFile,
  listPrompts, selectedPromptScopes, loadCustomPrompt, activePromptSummary, promptOptionsList,
} from '../core/prompts.js';
import { webModelChoices, effortChoices as sessionEfforts, refreshModelLists } from '../ui/commands.js';
import { setArchived, archivedSessions, projectDir, sessionOpenIn } from '../core/session.js';
import { deviceIdentity, readPaired, pairedIds, removePaired, setPairedMode, MODES } from '../remote/devices.js';
import { RelayClient } from '../remote/relay.js';
import { hostPairing, joinPairing, parseCode } from '../remote/pairing.js';
import { machineName } from '../remote/peers.js';
import {
  listAllSessions, invalidateSessionsCache, sessionDetail, sessionImage, sessionToolOutput, sessionMarkdown, renameSession, trashSession, listTrash, restoreSession,
  purgeTrash, runningSessions, findPeerById, peerRequest, usageReport, dirSize, projectsRoot, httpError, builtinTools, searchSessionContent, forkSession,
} from './data.js';
import { listDir, listDirs, statFile, readFile, writeFile, createEntry, renameEntry, trashEntry, rawFile, findFiles } from './files.js';
import { listTerminals, createTerminal, terminalInput, terminalResize, closeTerminal } from './pty.js';
import { gitStatus, gitDiff, gitStage, gitUnstage, gitDiscard, gitCommit, gitSync, gitBranches, gitCheckout, gitInit } from './git.js';

const mask = (key) => {
  const k = String(key || '');
  if (!k) return '';
  return k.length <= 10 ? `${k.slice(0, 2)}…` : `${k.slice(0, 6)}…${k.slice(-4)}`;
};
const isWin = process.platform === 'win32';
const home = os.homedir();

// ---------------------------------------------------------------- projects and files

// The directories the conversations ran in (their projects), with their state directory: what the memory and
// extension pages list, and where their files may be edited.
async function knownProjects() {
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

// Whether a folder is there, without the request waiting for it: a folder on a network drive that is gone (a VPN that
// dropped) takes the system a long time to say so, and a synchronous look from the page's refresh every few seconds
// would stop every session of the console that long. What was found last is answered (a folder not looked at yet
// counts as there), and it is looked at again in the background, at most every 30 s and one look at a time.
const folders = new Map(); // path -> {there, at, looking}
function folderThere(dir) {
  let e = folders.get(dir);
  if (!e) folders.set(dir, e = { there: true, at: 0, looking: false });
  if (!e.looking && Date.now() - e.at > 30_000) {
    e.looking = true;
    fs.promises.stat(dir).then((st) => st.isDirectory(), () => false).then((there) => Object.assign(e, { there, at: Date.now(), looking: false }));
  }
  return e.there;
}
// The same, waited for a moment (for a list the user asked for): false when it does not answer in time.
const folderThereSoon = (dir, ms = 1500) => Promise.race([
  fs.promises.stat(dir).then((st) => st.isDirectory(), () => false),
  new Promise((resolve) => { setTimeout(resolve, ms, false).unref(); }),
]);

// 工作区: folders the user added to the sidebar (添加工作区), listed with the projects that have conversations, also
// before the first one runs there. CONFIG_DIR/workspaces.json, {dirs: [{cwd, added}]}, newest first.
const workspacesFile = () => path.join(CONFIG_DIR, 'workspaces.json');
function addedWorkspaces() {
  let list = null;
  try { list = JSON.parse(fs.readFileSync(workspacesFile(), 'utf8'))?.dirs; } catch { /* none yet */ }
  return Array.isArray(list) ? list.filter((w) => typeof w?.cwd === 'string' && path.isAbsolute(w.cwd)) : [];
}
function saveWorkspaces(dirs) {
  writeJson(workspacesFile(), { dirs }, { pretty: true });
  return dirs;
}
function addWorkspace(body) {
  const raw = typeof body?.cwd === 'string' ? body.cwd.trim() : '';
  if (!raw || !path.isAbsolute(raw) || (isWin && !windowsDrivePath(raw))) throw httpError(400, '无效的目录');
  const cwd = path.resolve(raw);
  let st = null;
  try { st = fs.statSync(cwd); } catch { throw httpError(404, '目录不存在'); }
  if (!st.isDirectory()) throw httpError(400, '这不是一个目录');
  const rest = addedWorkspaces().filter((w) => !same(w.cwd, cwd));
  return { cwd, workspaces: saveWorkspaces([{ cwd, added: Date.now() }, ...rest]) };
}
function removeWorkspace(body) {
  const cwd = typeof body?.cwd === 'string' ? body.cwd : '';
  if (!cwd) throw httpError(400, '无效的目录');
  return { workspaces: saveWorkspaces(addedWorkspaces().filter((w) => !same(w.cwd, cwd))) };
}

const same = (a, b) => (isWin ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

const windowsDrivePath = (p) => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p);
const explorerPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
const isFile = (p) => { try { return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; } };

function vscodePath() {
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
function vscodeAvailable() {
  if (!vscodeCache || Date.now() >= vscodeCache.until) vscodeCache = { found: Boolean(vscodePath()), until: Date.now() + 60_000 };
  return vscodeCache.found;
}

async function openProject(body) {
  const { cwd, target } = body || {};
  if (!isWin) throw httpError(409, '当前主机不支持这个操作');
  if (target !== 'explorer' && target !== 'vscode') throw httpError(400, '不支持这个打开方式');
  if (!windowsDrivePath(cwd)) throw httpError(400, '项目必须是 Windows 本地目录');
  const known = (await knownProjects()).some((p) => same(p.cwd, cwd)) || (await runningSessions()).some((s) => {
    const dir = s.status?.cwd || s.cwd;
    return dir && same(dir, cwd);
  });
  if (!known) throw httpError(404, '工作区里没有这个项目');
  let dir;
  try {
    dir = fs.realpathSync.native(cwd);
    if (!windowsDrivePath(dir) || !fs.statSync(dir).isDirectory()) throw new Error();
  } catch { throw httpError(404, '项目目录不存在或不是本地文件夹'); }
  const label = target === 'explorer' ? '资源管理器' : 'VS Code';
  const exe = target === 'explorer' ? explorerPath() : vscodePath();
  if (!exe) throw httpError(409, '没有检测到已安装的 VS Code');
  // The browser never supplies the executable or a command line; only the checked directory is passed.
  await new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // (set, Code.exe runs as plain Node and takes the folder for a script)
    const child = spawn(exe, [dir], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', env });
    child.once('error', () => reject(httpError(500, `无法启动${label}`)));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  return { opened: true };
}

// The folder browser of 添加工作区 and 其他目录… (in the page, the same from a phone): without `cwd` the places to start
// from (home and its usual folders, the drives, the recent projects, and where to open: next to the latest project),
// else the folder's subfolders.
async function projectDirectories(cwd) {
  if (!cwd) {
    const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
    const firstDir = (...c) => c.find(isDir);
    const od = (n) => path.join(home, 'OneDrive', n);
    const places = [
      { name: '主目录', path: home, kind: 'home' },
      { name: '桌面', path: firstDir(path.join(home, 'Desktop'), od('Desktop'), od('桌面')), kind: 'desktop' },
      { name: '文档', path: firstDir(path.join(home, 'Documents'), od('Documents'), od('文档')), kind: 'documents' },
      { name: '下载', path: firstDir(path.join(home, 'Downloads')), kind: 'downloads' },
    ].filter((p) => p.path);
    // (A: and B: left out: an empty floppy drive answers slowly)
    // (looked at together and not waited for long: a network drive that is gone answers after many seconds)
    const present = async (list, of = (x) => x) => { const there = await Promise.all(list.map((x) => folderThereSoon(of(x)))); return list.filter((x, i) => there[i]); };
    const drives = isWin ? (await present([...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`))).map((p) => ({ name: p.slice(0, 2), path: p, kind: 'drive' })) : [{ name: '/', path: '/', kind: 'drive' }];
    const recent = (await present((await knownProjects()).slice(0, 24), (p) => p.cwd)).slice(0, 8).map((p) => ({ name: path.basename(p.cwd) || p.cwd, path: p.cwd, kind: 'project' }));
    return { cwd: null, places, drives, recent, start: recent[0] ? path.dirname(recent[0].path) : home };
  }
  if (!path.isAbsolute(cwd) || (isWin && !windowsDrivePath(cwd))) throw httpError(400, '不是本机目录');
  try {
    const dir = await fs.promises.realpath(cwd);
    if (isWin && !windowsDrivePath(dir)) throw httpError(400, '不是本机目录');
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    // hidden: .git, node_modules and the like, and what Windows keeps at a drive's root (shown dim, after the rest)
    const hidden = (n) => n.startsWith('.') || n.startsWith('$') || n === 'node_modules' || n === 'System Volume Information';
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, path: path.join(dir, e.name), hidden: hidden(e.name) }))
      .sort((a, b) => a.hidden - b.hidden || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { cwd: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), dirs };
  } catch (e) { throw httpError(e.status || 404, '无法读取这个目录，请选择其他目录'); }
}

// Whether a workspace's folder may be deleted with it: not a drive's root, not the home folder or one of its usual
// folders, not the system's, not claude-pro's own (its code, its configuration), nor a folder holding any of them.
function folderDeletable(dir) {
  const d = path.resolve(dir);
  let st = null;
  try { st = fs.statSync(d); } catch { throw httpError(404, '目录已经不在了'); }
  if (!st.isDirectory()) throw httpError(400, '这不是一个目录');
  if (path.dirname(d) === d) throw httpError(400, '不能删除磁盘的根目录');
  const kept = [home, ...['Desktop', 'Documents', 'Downloads', 'OneDrive'].map((n) => path.join(home, n)), CONFIG_DIR, INSTALL_DIR,
    process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, process.env.APPDATA, process.env.LOCALAPPDATA,
    ...(isWin ? [] : ['/usr', '/etc', '/var', '/opt', '/bin', '/lib', '/System', '/Applications'])].filter(Boolean);
  for (const k of kept) {
    if (same(d, k) || inside(k, d)) throw httpError(400, `这个目录不能整个删除（它是或包含 ${k}）`);
    if ((k === CONFIG_DIR || k === INSTALL_DIR) && inside(d, k)) throw httpError(400, `这个目录属于 claude-pro 自己（${k}），不能删除`);
  }
  return d;
}

// The folder of a workspace being deleted: its terminals in the panel closed (a shell's working directory keeps it
// from going), then to the recycle bin (files.js trashEntry), given the minutes a large one takes.
async function deleteWorkspaceFolder(cwd) {
  const d = folderDeletable(cwd);
  try {
    const { terminals } = await listTerminals();
    const here = terminals.filter((t) => [t.cwd, t.workspace].some((p) => p && (same(p, d) || inside(path.resolve(p), d))));
    for (const t of here) await closeTerminal(t.id).catch(() => {});
    if (here.length) await new Promise((r) => setTimeout(r, 800)); // (their processes let go of the folder)
  } catch { /* no terminal host */ }
  return trashEntry({ path: d }, { timeout: 15 * 60_000 });
}

const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// Whether the console may read and write `file`: instructions, memory, settings and extensions, of the user and of
// the known projects. Never the keys (gateway.json, providers.json), the conversations or anything else.
async function editable(file) {
  const f = path.resolve(file);
  const ext = path.extname(f).toLowerCase();
  const extDirs = (root) => ['skills', 'agents', 'prompts'].some((d) => inside(f, path.join(root, d))) && ext === '.md';
  if (same(f, path.join(CONFIG_DIR, 'CLAUDE.md')) || same(f, path.join(CONFIG_DIR, 'settings.json')) || same(f, path.join(CONFIG_DIR, 'system-prompt.md'))) return true;
  if (extDirs(CONFIG_DIR)) return true;
  if (inside(f, projectsRoot()) && ext === '.md' && path.basename(path.dirname(f)) === 'memory' && same(path.dirname(path.dirname(path.dirname(f))), projectsRoot())) return true;
  for (const p of await knownProjects()) {
    const cwd = p.cwd;
    if (!inside(f, cwd)) continue;
    const names = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json', path.join('.claude', 'CLAUDE.md'), path.join('.claude-pro', 'settings.json'), path.join('.claude-pro', 'settings.local.json'), path.join('.claude-pro', 'system-prompt.md'), path.join('.claude-pro', 'system-prompt.local.md')];
    if (names.some((n) => same(f, path.join(cwd, n)))) return true;
    if (extDirs(path.join(cwd, '.claude')) || extDirs(path.join(cwd, '.claude-pro'))) return true;
  }
  return false;
}

async function checkedPath(p) {
  if (typeof p !== 'string' || !p.trim()) throw httpError(400, 'path is required');
  const file = path.resolve(p);
  if (!(await editable(file))) throw httpError(403, '这个文件不能在控制台里打开');
  return file;
}

function readFileInfo(file) {
  let text = null;
  let mtime = null;
  try { text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { /* not there yet */ }
  return { path: file, exists: text !== null, text: text ?? '', mtime };
}

// ---------------------------------------------------------------- overview

async function overview() {
  const config = loadConfig({ cwd: home });
  const login = gatewayLogin(config.gatewayUrl);
  const [running, sessions, storage] = await Promise.all([runningSessions(), listAllSessions(), dirSize(projectsRoot())]);
  let account = null;
  let accountError = null;
  if (login) {
    try { account = await fetchGatewayAccount(login, { signal: AbortSignal.timeout(6000) }); } catch (e) { accountError = e.message; }
  }
  return {
    version: VERSION, installDir: INSTALL_DIR, sourceCheckout: SOURCE_CHECKOUT, configDir: CONFIG_DIR, node: process.version,
    platform: `${os.type()} ${os.release()}`, host: os.hostname(),
    model: config.setting('model'), modelLabel: safe(() => config.model.label), effort: config.setting('effort'),
    remembered: rememberedChoice(),
    providers: connectedProviders().map((p) => ({ id: p.id, name: p.name, models: p.connection.models?.length || 0 })),
    gateway: login ? { url: login.url, account: login.account || null, key: mask(login.apiKey), balance: account?.available_usd ?? account?.balance_usd ?? null, accountError } : null,
    running: running.length,
    busy: running.filter((r) => r.status?.turn).length,
    sessions: sessions.length,
    projects: new Set(sessions.map((s) => s.dir)).size,
    storage,
  };
}

const safe = (fn) => { try { return fn(); } catch { return null; } };

function rememberedChoice() {
  try {
    const json = JSON.parse(fs.readFileSync(settingsFiles(home).user, 'utf8').replace(/^\uFEFF/, ''));
    return json?.remembered?.gateway || {};
  } catch { return {}; }
}

// ---------------------------------------------------------------- settings

// Every setting with its value in effect, where that comes from, and what each settings file holds. `project`: the
// directory whose project settings count (default: none, the user's own).
// 我的电脑: this computer, the computers paired with it (devices.js), and which of them have sessions connected now
// (asked of the relay, which tells only the paired ones; null when it cannot be asked).
async function devicesView() {
  let me = null;
  try { me = deviceIdentity().id; } catch { /* a damaged device.json: shown without */ }
  const { devices } = readPaired();
  let online = null;
  if (Object.keys(devices).length) {
    try {
      const relay = new RelayClient({ session: null });
      await relay.request('POST', '/allow', { devices: pairedIds() }, { timeout: 4000 });
      online = {};
      for (const s of await relay.sessions()) if (s.session) online[s.device] = (online[s.device] || 0) + 1;
    } catch { /* not known now */ }
  }
  return {
    me: { id: me, name: machineName(loadConfig({ cwd: home }).env) },
    devices: Object.entries(devices).map(([id, d]) => ({ id, name: d.name, mode: d.mode, pairedAt: d.pairedAt, lastSeen: d.lastSeen, sessions: online ? online[id] || 0 : null }))
      .sort((x, y) => (y.lastSeen || 0) - (x.lastSeen || 0)),
    pairing: pairingView(),
  };
}

// The pairing code this console shows (one at a time): {state: waiting|paired|failed, code, expiresAt, device, error}.
let pairing = null;
const pairingView = () => (pairing ? { state: pairing.state, code: pairing.code, expiresAt: pairing.expiresAt, device: pairing.device || null, error: pairing.error || null } : null);
async function openPairing() {
  pairing?.ctrl.abort();
  const mine = { state: 'starting', ctrl: new AbortController() };
  pairing = mine;
  const shown = new Promise((resolve, reject) => {
    hostPairing({ name: machineName(loadConfig({ cwd: home }).env), signal: mine.ctrl.signal, onCode: (code, expiresAt) => { Object.assign(mine, { state: 'waiting', code, expiresAt }); resolve(); } })
      .then((d) => Object.assign(mine, { state: 'paired', device: { id: d.id, name: d.name } }),
        (e) => { Object.assign(mine, { state: e.name === 'AbortError' ? 'cancelled' : 'failed', error: e.message }); reject(e); });
  });
  try { await shown; } catch (e) { throw httpError(502, `没能生成配对码：${e.message}`); }
  return pairingView();
}

function settingsView(project) {
  const cwd = project && fs.existsSync(project) ? project : home;
  const config = loadConfig({ cwd });
  const all = settingsFiles(cwd);
  // without a project, only the user's file (the home directory's "project" settings would be the same file)
  const files = cwd === home ? { user: all.user } : all;
  const perFile = Object.fromEntries(Object.entries(files).map(([scope, file]) => [scope, { file, json: readJson(file) }]));
  const inFile = (json, key) => {
    if (!json) return undefined;
    if (Object.hasOwn(BASIC_SETTINGS, key)) return json[key] ?? (BASIC_SETTINGS[key].legacy ? json.env?.[BASIC_SETTINGS[key].legacy] : undefined);
    return json.env?.[key];
  };
  const entry = (key, basic) => ({
    key, basic,
    description: basic ? BASIC_SETTINGS[key].description : KNOWN_KEYS[key],
    default: basic ? BASIC_SETTINGS[key].default : null,
    userOnly: Boolean(basic && BASIC_SETTINGS[key].userOnly),
    value: safe(() => config.setting(key)) ?? null,
    source: config.sources[key] || 'default',
    scopes: Object.fromEntries(Object.entries(perFile).map(([scope, f]) => [scope, inFile(f.json, key) ?? null])),
  });
  return {
    project: project && cwd === project ? cwd : null,
    files,
    remembered: rememberedChoice(),
    entries: [...Object.keys(BASIC_SETTINGS).map((k) => entry(k, true)), ...Object.keys(KNOWN_KEYS).map((k) => entry(k, false))],
  };
}

function scopeFile(scope, project) {
  const cwd = project && fs.existsSync(project) ? project : null;
  if (scope === 'user') return settingsFiles(home).user;
  if (!cwd) throw httpError(400, '项目设置需要先选一个项目');
  const files = settingsFiles(cwd);
  if (!files[scope]) throw httpError(400, 'scope must be user, project or local');
  return files[scope];
}

async function refreshRunningPrompts({ scope = 'user', cwd = home, deletedId = null } = {}) {
  let applied = 0;
  const seen = new Set();
  for (const s of host?.sessions || []) {
    if (s.exiting || !s.runtime) continue;
    if (scope !== 'user' && !same(s.cwd, cwd)) continue;
    if (deletedId && s.config.promptOverride === deletedId) s.config.promptOverride = null;
    s.runtime.invalidateSystemPrompt();
    s.changed();
    applied++;
    if (s.peers?.id) seen.add(s.peers.id);
  }
  const peers = await runningSessions().catch(() => []);
  await Promise.all(peers.map(async (p) => {
    if (seen.has(p.peerId)) return;
    const pCwd = p.status?.cwd || p.cwd || '';
    if (scope !== 'user' && (!pCwd || !same(pCwd, cwd))) return;
    try {
      const r = await peerRequest(findPeerById(p.peerId), 'POST', '/command', { type: 'refreshPrompt', body: {} }, { timeout: 2000 });
      if (r?.body?.ok) applied++;
    } catch { /* older session or exited */ }
  }));
  return applied;
}

function makePromptId(name, dir) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const base = slug && slug !== 'default' && VALID_PROMPT_ID.test(slug) ? slug : `prompt-${Date.now().toString(36)}`;
  let id = base;
  for (let n = 2; fs.existsSync(path.join(dir, `${id}.md`)); n++) id = `${base}-${n}`;
  return id;
}

function promptView(project) {
  const cwd = project && fs.existsSync(project) ? project : home;
  const hasProject = cwd !== home;
  return {
    project: project && hasProject ? cwd : null,
    defaultText: DEFAULT_MAIN_PROMPT,
    active: loadCustomPrompt(cwd),
    selected: selectedPromptScopes(cwd),
    items: listPrompts(cwd),
    dirs: hasProject ? promptDirs(cwd) : { user: promptDirs(home).user },
  };
}

async function savePromptPreset(body) {
  const scope = body?.scope === 'project' ? 'project' : 'user';
  const cwd = scope === 'user' ? home : (body?.project && fs.existsSync(body.project) ? body.project : null);
  if (!cwd) throw httpError(400, '项目级提示词需要先选一个项目');
  const name = String(body?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) throw httpError(400, '请填写提示词名称');
  const text = String(body?.text ?? '').replace(/\r\n/g, '\n');
  if (!text.trim()) throw httpError(400, '请填写提示词内容');
  const mode = body?.mode === 'append' ? 'append' : 'replace';
  const dir = promptDirs(cwd)[scope];
  let id = typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : '';
  if (id) {
    if (!VALID_PROMPT_ID.test(id) || id.toLowerCase() === 'default') throw httpError(400, '无效的提示词 ID');
  } else {
    id = makePromptId(name, dir);
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.md`);
  fs.writeFileSync(file, formatPromptFile({ name, mode, text }));
  if (body?.activate) {
    const actScope = ['user', 'project', 'local'].includes(body.activateScope) ? body.activateScope : scope;
    const sFile = scopeFile(actScope, body?.project);
    updateSettingsFile(sFile, (json) => { json.systemPrompt = id; });
  }
  const applied = body?.applyRunning ? await refreshRunningPrompts({ scope, cwd }) : 0;
  return { ...promptView(body?.project), savedId: id, applied };
}

async function selectPromptPreset(body) {
  const scope = body?.scope || 'user';
  if (!['user', 'project', 'local'].includes(scope)) throw httpError(400, 'scope must be user, project or local');
  const cwd = scope === 'user' ? home : (body?.project && fs.existsSync(body.project) ? body.project : null);
  if (!cwd) throw httpError(400, '项目设置需要先选一个项目');
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (id && id !== 'default') {
    const exists = listPrompts(cwd).some((p) => p.id === id);
    if (!exists) throw httpError(404, '找不到这份提示词');
  }
  const sFile = scopeFile(scope, body?.project);
  const hasLegacy = fs.existsSync(promptFiles(cwd)[scope]);
  if (!id || (id === 'default' && scope === 'user' && !hasLegacy)) {
    if (fs.existsSync(sFile) && readJson(sFile)?.systemPrompt !== undefined) {
      updateSettingsFile(sFile, (json) => { delete json.systemPrompt; });
    }
  } else {
    updateSettingsFile(sFile, (json) => { json.systemPrompt = id; });
  }
  const applied = body?.applyRunning ? await refreshRunningPrompts({ scope, cwd }) : 0;
  return { ...promptView(body?.project), applied };
}

async function deletePromptPreset(id, url) {
  if (!VALID_PROMPT_ID.test(id) || id.toLowerCase() === 'default') throw httpError(400, '无效的提示词 ID');
  const scope = url.searchParams.get('scope') === 'project' ? 'project' : 'user';
  const project = url.searchParams.get('project') || '';
  const cwd = scope === 'user' ? home : (project && fs.existsSync(project) ? project : null);
  if (!cwd) throw httpError(400, '项目级提示词需要先选一个项目');
  const file = path.join(promptDirs(cwd)[scope], `${id}.md`);
  if (!fs.existsSync(file)) throw httpError(404, '这份提示词不存在');
  fs.rmSync(file, { force: true });
  const files = settingsFiles(project && fs.existsSync(project) ? project : home);
  for (const sFile of new Set(Object.values(files))) {
    if (fs.existsSync(sFile) && readJson(sFile)?.systemPrompt === id) {
      updateSettingsFile(sFile, (json) => { delete json.systemPrompt; });
    }
  }
  const applyRunning = url.searchParams.get('applyRunning') !== '0';
  const applied = applyRunning ? await refreshRunningPrompts({ scope, cwd, deletedId: id }) : 0;
  return { ...promptView(project), applied };
}

// ---------------------------------------------------------------- providers

function providersView() {
  const connections = readConnections({ fresh: true });
  const config = loadConfig({ cwd: home });
  const login = gatewayLogin(config.gatewayUrl);
  const shown = (info) => {
    const c = info.connection;
    return {
      id: info.id, name: info.name, protocol: info.protocol, baseUrl: info.baseUrl, keyPage: info.keyPage || null, keyless: Boolean(info.keyless), custom: Boolean(info.custom), preset: info.preset || null,
      // (the provider's own name, whatever the user called this connection: what 添加供应商 lists)
      providerName: PRESETS.find((p) => p.id === (info.preset || info.id))?.name || (info.preset === GATEWAY_PROVIDER ? '7bit.fun' : info.name),
      connected: Boolean(c && (c.apiKey || info.keyless || info.custom)),
      key: c ? mask(c.apiKey) : '', model: c?.model || null, savedAt: c?.savedAt || null,
      models: (c?.models || []).map((m) => ({ id: m.id, name: m.name || null, window: m.window || null, price: m.price || null })),
    };
  };
  const custom = Object.keys(connections).filter((id) => !PRESETS.some((p) => p.id === id)).map((id) => providerInfo(id, connections)).filter(Boolean);
  return {
    gateway: { id: GATEWAY_PROVIDER, name: gatewayName(connections), url: config.gatewayUrl, connected: Boolean(login), key: login ? mask(login.apiKey) : '', account: login?.account || null, keyPage: `${config.gatewayUrl.replace(/\/+$/, '')}/user#keys` },
    presets: PRESETS.map((p) => shown(providerInfo(p.id, connections))),
    custom: custom.map(shown),
    model: config.setting('model'),
    effort: config.setting('effort'),
    remembered: rememberedChoice(),
  };
}

// What the gateway's own login is called in the console (名称, kept in providers.json under its id), else 7bit.fun.
const gatewayName = (connections = readConnections()) => (typeof connections[GATEWAY_PROVIDER]?.name === 'string' && connections[GATEWAY_PROVIDER].name.trim()) || '7bit.fun';
const displayName = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40);

// The provider a request names: a built-in one (or one already connected, by its id), another account of a built-in
// one or of 7bit.fun ({instanceOf}), or one of the user's own ({custom: {name, protocol, baseUrl}}). A new connection's
// id is chosen when it is saved (see connectProvider): `id` here is what it will likely be.
function requestedProvider(body) {
  const connections = readConnections({ fresh: true });
  if (body?.custom) {
    const name = displayName(body.custom.name);
    if (!name) throw httpError(400, '请填写名称');
    const protocol = body.custom.protocol === 'openai' ? 'openai' : 'anthropic';
    const baseUrl = normalizeBaseUrl(body.custom.baseUrl, protocol);
    if (!validBaseUrl(baseUrl)) throw httpError(400, '地址要以 http:// 或 https:// 开头');
    // (an English name is the models' prefix, myrelay/gpt-5; another one, or one taken, gets a free id)
    return { id: nextInstanceId(cleanProviderId(name) || 'custom', connections), name, protocol, baseUrl, custom: true, connection: null, isNew: true };
  }
  if (body?.instanceOf) {
    const base = String(body.instanceOf);
    const gatewayUrl = loadConfig({ cwd: home }).gatewayUrl.replace(/\/+$/, '');
    const template = base === GATEWAY_PROVIDER
      ? { name: '7bit.fun', protocol: 'anthropic', baseUrl: gatewayUrl, keyPage: `${gatewayUrl}/user#keys` }
      : PRESETS.find((p) => p.id === base);
    if (!template) throw httpError(404, '没有这个供应商');
    return { ...template, id: nextInstanceId(base, connections), preset: base, connection: null, isNew: true };
  }
  const info = providerInfo(String(body?.id || ''), connections);
  if (!info) throw httpError(404, '没有这个供应商');
  return info;
}

async function checkProvider(body) {
  const info = requestedProvider(body);
  const apiKey = String(body.apiKey || '').trim() || info.connection?.apiKey || '';
  if (!apiKey && !info.keyless) throw httpError(400, '请填写 API Key');
  let listed;
  try {
    listed = await listProviderModels({ ...info, apiKey }, { signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw httpError(e.refused ? 400 : 502, e.refused ? `${info.name} 拒绝了这个 Key：${e.message}` : `连不上 ${info.name}：${e.message}`);
  }
  const catalogue = info.modelsDev ? await modelsDevCatalogue().catch(() => null) : null;
  const models = enrichModels(listed.models, catalogue, info.modelsDev);
  return { id: info.id, name: info.name, authHeader: listed.authHeader, models, current: info.connection?.model || null };
}

// As /connect does: one request to the model chosen, then the connection is saved (nothing before it answers).
async function connectProvider(body) {
  const info = requestedProvider(body);
  const existing = info.connection;
  const apiKey = String(body.apiKey || '').trim() || existing?.apiKey || '';
  if (!apiKey && !info.keyless) throw httpError(400, '请填写 API Key');
  const model = String(body.model || '').trim();
  if (!model) throw httpError(400, '请选择一个模型');
  let authHeader = body.authHeader || existing?.authHeader || null;
  let quirks = {};
  try {
    ({ authHeader, quirks } = await testProviderModel({ ...info, apiKey, authHeader, model }, { signal: AbortSignal.timeout(60_000) }));
  } catch (e) {
    throw httpError(400, `${model} 没有通过测试：${e.message}`);
  }
  const models = Array.isArray(body.models) && body.models.length ? body.models.filter((m) => m && typeof m.id === 'string').slice(0, 2000) : [{ id: model }];
  // a new one's id taken now (the file as it is after the test, not before it)
  const fresh = readConnections({ fresh: true });
  const id = info.isNew ? nextInstanceId(info.custom ? (cleanProviderId(info.name) || 'custom') : info.preset, fresh) : info.id;
  const name = displayName(body.name) || info.name;
  const builtIn = PRESETS.find((p) => p.id === id);
  saveConnection(id, {
    ...(info.custom ? { custom: true, protocol: info.protocol, baseUrl: info.baseUrl } : {}),
    ...(info.preset ? { preset: info.preset, ...(info.preset === GATEWAY_PROVIDER ? { protocol: 'anthropic', baseUrl: info.baseUrl } : {}) } : {}),
    // (a built-in provider under its own name keeps none: it follows the provider's)
    ...(info.custom || !builtIn || name !== builtIn.name ? { name } : {}),
    apiKey,
    authHeader: info.protocol === 'openai' ? 'bearer' : authHeader || 'x-api-key',
    ...(Object.keys(quirks || {}).length ? { quirks } : {}),
    model,
    models,
  });
  if (body.useNow) rememberChoice({ model: `${id}/${model}` });
  return { ...providersView(), connected: id };
}

// The model lists kept for the console's 模型列表 (what the pickers offer), nothing asked: the gateway's (as fetched
// last, see keptGatewayList) and each connected provider's (as /connect or 刷新模型列表 kept it), with what is known
// of each model: window, output limit, effort levels, price per million tokens.
function keptModelLists() {
  const config = loadConfig({ cwd: home });
  const groups = [];
  const login = gatewayLogin(config.gatewayUrl);
  if (login) {
    const kept = keptGatewayList(login);
    groups.push({
      id: GATEWAY_PROVIDER, name: gatewayName(), at: kept?.at || null,
      models: (kept?.list || []).map((m) => {
        const eff = parseEffortInfo(withKnownEffort(m.id, m));
        return {
          ref: `${GATEWAY_PROVIDER}/${m.id}`, id: m.id, name: m.display_name || null, vendor: m.vendor || m.owned_by || null,
          window: m.max_input_tokens || null, maxOutput: m.max_tokens || null, efforts: eff.levels, effortSupported: eff.supported,
          price: m.pricing && Number.isFinite(m.pricing.input_per_million_usd) ? { input: m.pricing.input_per_million_usd, output: m.pricing.output_per_million_usd } : null,
        };
      }),
    });
  }
  for (const p of connectedProviders(readConnections({ fresh: true }))) {
    const at = Date.parse(p.connection.savedAt || '');
    groups.push({
      id: p.id, name: p.name, at: Number.isFinite(at) ? at : null,
      models: (p.connection.models || []).map((m) => {
        const eff = parseEffortInfo(withKnownEffort(m.id, m));
        return {
          ref: `${p.id}/${m.id}`, id: m.id, name: m.name || null, vendor: null, window: m.window || null, maxOutput: m.maxOutput || null, efforts: eff.levels, effortSupported: eff.supported,
          price: m.price ? { input: m.price.input, output: m.price.output } : null,
        };
      }),
    });
  }
  // (also as provider/model, which the lists use: the setting may be an alias, opus)
  const refOf = (spec) => { if (!spec) return null; try { const m = config.resolveModel(spec); return `${m.provider}/${m.id}`; } catch { return spec; } };
  const remembered = rememberedChoice();
  return { groups, picked: pickedModels(), current: config.setting('model'), remembered, currentRef: refOf(remembered.model || config.setting('model')) };
}

// The models the console offers for the default model: those of the connected providers and of the gateway.
async function modelChoices() {
  const config = loadConfig({ cwd: home });
  const out = [];
  for (const p of connectedProviders()) {
    for (const m of p.connection.models || []) out.push({ ref: `${p.id}/${m.id}`, provider: p.name, window: m.window || null });
  }
  const login = gatewayLogin(config.gatewayUrl);
  if (login) {
    try {
      const list = keptGatewayList(login)?.list || await fetchGatewayModels(login, { signal: AbortSignal.timeout(8000) });
      for (const m of list || []) out.push({ ref: `7bit/${m.id}`, provider: '7bit.fun', window: m.max_input_tokens || null, efforts: m.supported_reasoning_levels || null });
    } catch { /* the gateway's models are left out */ }
  }
  return { models: out, current: config.setting('model'), remembered: rememberedChoice() };
}

// ---------------------------------------------------------------- memory and extensions

async function memoryView() {
  const projects = (await knownProjects()).map((p) => {
    const memDir = path.join(projectsRoot(), p.dir, 'memory');
    let files = [];
    try { files = fs.readdirSync(memDir).filter((f) => f.endsWith('.md')).map((f) => ({ name: f, path: path.join(memDir, f), size: fs.statSync(path.join(memDir, f)).size })); } catch { /* none */ }
    // (the home directory's own CLAUDE.md is not read: there the user's ~/.claude-pro/CLAUDE.md stands for it)
    const instructions = same(p.cwd, home) ? [] : ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'AGENTS.md', 'CLAUDE.local.md'].map((n) => path.join(p.cwd, n))
      .map((f) => ({ path: f, name: path.relative(p.cwd, f), exists: fs.existsSync(f) }));
    return { ...p, exists: fs.existsSync(p.cwd), memoryDir: memDir, memory: files.sort((a, b) => (a.name === 'MEMORY.md' ? -1 : b.name === 'MEMORY.md' ? 1 : a.name.localeCompare(b.name))), instructions };
  });
  const user = path.join(CONFIG_DIR, 'CLAUDE.md');
  return { user: { path: user, exists: fs.existsSync(user) }, projects };
}

function extensionsView(project) {
  const cwd = project && fs.existsSync(project) ? project : home;
  const config = loadConfig({ cwd });
  const files = settingsFiles(cwd);
  const mcp = [];
  for (const [scope, file] of [...Object.entries(files), ['.mcp.json', path.join(cwd, '.mcp.json')]]) {
    if (scope !== 'user' && cwd === home) continue;
    const json = readJson(file);
    for (const [name, spec] of Object.entries(json?.mcpServers || {})) mcp.push({ name, scope, file, spec: redactSpec(spec) });
  }
  const hooks = [];
  for (const [scope, file] of Object.entries(files)) {
    if (scope !== 'user' && cwd === home) continue;
    const json = readJson(file);
    for (const [event, entries] of Object.entries(json?.hooks || {})) hooks.push({ event, scope, file, entries });
  }
  const scopeOf = (source) => (typeof source === 'string' && inside(path.resolve(source), CONFIG_DIR) ? 'user' : source === 'built-in' ? 'built-in' : 'project');
  return {
    project: cwd === home ? null : cwd,
    tools: builtinTools(cwd === home ? null : cwd),
    selfRestart: SOURCE_CHECKOUT, // (a source checkout's sessions have Restart too)
    skills: [...loadSkills(cwd).values()].map((s) => ({ name: s.name, description: s.description, scope: s.scope, path: s.file })),
    agents: [...loadAgents(cwd, { decision: Boolean(config.decisionModelSpec) }).values()].map((a) => ({ name: a.name, description: a.description, tools: a.tools, scope: scopeOf(a.source), path: a.source === 'built-in' ? null : a.source })),
    mcp, hooks, settingsFiles: files,
    mcpLoaded: Object.keys(config.settings.mcpServers || {}),
  };
}

// An MCP server's settings without the values of its environment and headers (tokens live there).
function redactSpec(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const out = { ...spec };
  for (const k of ['env', 'headers']) if (out[k] && typeof out[k] === 'object') out[k] = Object.fromEntries(Object.keys(out[k]).map((n) => [n, '•••']));
  return out;
}

// ---------------------------------------------------------------- opening a conversation in a terminal

let wtPath;
function windowsTerminal() {
  if (wtPath !== undefined) return wtPath;
  try { wtPath = execFileSync('where', ['wt.exe'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim() || null; } catch { wtPath = null; }
  return wtPath;
}

// The sessions the console runs in its own process (see host.js): set by the server.
let host = null;
export function useHost(h) { host = h; }

let updateCache, updateCheck, updateTask;
// The update under way, for the page's progress bar: its `stage` is prepare and install (installUpdate reports them,
// with the requests npm made, `fetched`, and the package of the last, `detail`), then, once the new version is on
// disk, wait (for sessions that are not idle: `waitingFor`), check (the new code's self-check) and restart (the hand-
// over to a new console, which this process does not see the end of). Times go out as how long ago (`elapsed`,
// `stageElapsed`): the page's clock may be another computer's. `expect`: how long the last install took ({ms, fetches}).
function setUpdateStage(stage) {
  if (updateTask && updateTask.stage !== stage) Object.assign(updateTask, { stage, stageAt: Date.now() });
}
function updateTaskView() {
  if (updateTask.status === 'restarting' && host) {
    const blockers = host.pendingUpdate()?.blockers || [];
    setUpdateStage(host.restarting ? 'restart' : host.checking ? 'check' : blockers.length ? 'wait' : 'check');
    updateTask.waitingFor = updateTask.stage === 'wait' ? blockers.map((b) => b.title) : [];
  }
  const { startedAt, stageAt, ...view } = updateTask;
  const now = Date.now();
  return { ...view, elapsed: now - startedAt, stageElapsed: now - stageAt, runningVersion: VERSION };
}
// What npm said when it failed, in one line: its error code, or else its first error line.
function npmFailure(output) {
  const lines = String(output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const code = lines.find((l) => /^npm (ERR!|error) code /.test(l));
  const first = lines.find((l) => /^npm (ERR!|error) /.test(l));
  return (code || first || lines.at(-1) || '').replace(/^npm ERR! /, 'npm error ').slice(0, 200);
}

async function webUpdateStatus({ fresh = false } = {}) {
  if (updateTask?.status === 'restarting' && host?.source && host.failed === host.source.key) {
    updateCache = { result: { status: 'installed', version: updateTask.version, error: '新版未能通过启动检查，控制台仍在运行旧版' }, until: Date.now() + 60_000 };
    updateTask = null;
  }
  if (updateTask) return updateTaskView();
  if (fresh || !updateCache || Date.now() >= updateCache.until) {
    updateCheck ||= checkForUpdate()
      .catch(() => ({ status: 'error', error: '暂时无法连接 npm 检查更新' }))
      .then((result) => { updateCache = { result, until: Date.now() + (result.status === 'error' ? 60_000 : 15 * 60_000) }; })
      .finally(() => { updateCheck = null; });
    await updateCheck;
  }
  if (updateTask) return updateTaskView();
  return { ...updateCache.result, runningVersion: VERSION };
}

async function startWebUpdate(expectedVersion) {
  let info = await webUpdateStatus();
  if (info.status === 'updating' || info.status === 'restarting') return info;
  if (info.status !== 'available' && info.status !== 'installed') info = await webUpdateStatus({ fresh: true });
  if (info.status !== 'available' && info.status !== 'installed') return info;
  if (info.version !== expectedVersion) throw httpError(409, '可用版本已变化，请重新检查更新');
  if (!host) throw httpError(503, '控制台还在启动，请稍后再试');
  const now = Date.now();
  if (info.status === 'installed') {
    updateTask = { status: 'restarting', version: info.version, installs: false, stage: 'check', startedAt: now, stageAt: now };
    host.requestHandover();
    return webUpdateStatus();
  }
  const peers = await runningSessions();
  if (updateTask) return webUpdateStatus();
  if (peers.some((p) => p.status?.busy || p.status?.turn || p.status?.dialog) || !host.beginUpdate()) {
    throw httpError(409, '还有会话正在工作，请等会话空闲后再更新');
  }
  const version = info.version;
  updateTask = { status: 'updating', version, installs: true, stage: 'prepare', startedAt: now, stageAt: now, fetched: 0, detail: '', expect: installTiming() };
  const onProgress = (p) => {
    if (updateTask?.status !== 'updating' || updateTask.version !== version) return;
    setUpdateStage(p.stage);
    if (Number.isInteger(p.fetched)) updateTask.fetched = p.fetched;
    if (p.detail) updateTask.detail = String(p.detail).slice(0, 120);
  };
  void (async () => {
    let r;
    try { r = await installUpdate(version, { onProgress }); } catch (e) { host.log(e, 'update'); }
    if (r?.status === 'updated' || r?.status === 'installed') {
      updateTask = { ...updateTask, status: 'restarting', version: r.version, detail: '' };
      host.endUpdate(true);
    } else {
      if (r?.error) host.log(r.error, 'update');
      const error = r?.status === 'locked' ? '另一个会话正在安装更新，请稍后重试' : 'npm 安装失败，可重试，或在终端运行 /update 查看详情';
      updateCache = { result: { status: 'available', version, error, errorDetail: r?.status === 'failed' ? npmFailure(r.error) : '' }, until: Date.now() + 60_000 };
      updateTask = null;
      host.endUpdate(false);
    }
  })();
  return webUpdateStatus();
}

// A session in `cwd` (a saved conversation: `resumeFile`, `resumeId`), run by the console itself: up in ~0.1 s.
async function launchSession(cwd, { resumeFile = null, resumeId = null, initialChoices = null } = {}) {
  if (!host) throw httpError(503, '控制台还在启动，请稍后再试');
  if (host.updating) throw httpError(409, '正在安装更新，请稍后再试');
  if (host.restarting || host.recovering) throw httpError(409, '控制台正在恢复会话，请稍后再试');
  const session = await host.launch({ cwd, resumeFile, resumeId, initialChoices });
  if (session.exiting || !session.runtime) throw httpError(500, '会话没能启动（详情在 ~/.claude-pro/web-errors.log）');
  return { opened: true, peerId: session.peers?.id || null, sessionId: session.store?.id || null };
}

// claude-pro in `cwd` in a new terminal tab (Windows Terminal when there is one, else a console window), with `args`
// (ids and flags only: nothing a shell would take apart). Elsewhere than Windows only the command to run is given.
function launchTerminal(cwd, args, title) {
  const bin = path.join(INSTALL_DIR, 'bin', 'claude-pro.js');
  const command = `cd "${cwd}" && claude-pro${args.length ? ` ${args.join(' ')}` : ''}`;
  if (!isWin) return { opened: false, command };
  const wt = windowsTerminal();
  const env = { ...process.env };
  const child = wt
    ? spawn(wt, ['-w', '0', 'new-tab', '-d', cwd, '--title', String(title || 'claude-pro').replace(/;/g, ',').slice(0, 40), process.execPath, bin, ...args], { detached: true, stdio: 'ignore', windowsHide: false, env })
    : spawn('cmd.exe', ['/c', 'start', '""', '/D', `"${cwd}"`, `"${process.execPath}"`, `"${bin}"`, ...args], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true, env });
  child.on('error', () => {});
  child.unref();
  return { opened: true, how: wt ? 'Windows Terminal' : 'cmd', command };
}

// A saved conversation goes on: in the console (`terminal` false), or in a terminal tab.
const pendingSessions = new Map();

function sessionOperation(id, kind, work) {
  const pending = pendingSessions.get(id);
  if (pending) {
    if (kind === 'open' && pending.kind === kind) return pending.promise;
    throw httpError(409, '会话正在执行另一个操作，请稍后再试');
  }
  const promise = Promise.resolve().then(work).finally(() => pendingSessions.delete(id));
  pendingSessions.set(id, { kind, promise });
  return promise;
}

async function openSession(dir, id, { terminal = false } = {}) {
  const session = (await listAllSessions()).find((s) => s.dir === dir && s.id === id);
  if (!session) throw httpError(404, '会话不存在');
  return sessionOperation(id, terminal ? 'terminal' : 'open', async () => {
    if (host?.recovering || host?.restarting) throw httpError(409, '控制台正在恢复会话，请稍后再试');
    const live = (await running()).get(id);
    if (live && !terminal) return { opened: true, peerId: live.peerId, sessionId: id };
    if (live) throw httpError(409, '这个会话已经在运行');
    // (a session too busy to answer is running all the same: its process holds the conversation)
    const pid = sessionOpenIn(id);
    if (pid) throw httpError(409, pid === process.pid ? '这个会话正在启动或结束，请稍后再试' : `这个会话正在另一个窗口里运行（进程 ${pid}），请在那里继续`);
    const cwd = session.cwd && fs.existsSync(session.cwd) ? session.cwd : home;
    if (!terminal) return launchSession(cwd, { resumeFile: session.file, resumeId: id });
    return launchTerminal(cwd, ['--resume', id], session.title);
  });
}

// A new session in `cwd` (its first message, if any, is sent by the page once the session is up: no quoting through
// a terminal's command line).
async function newSession(body) {
  let cwd = String(body?.cwd || '').trim().replace(/^~(?=$|[\\/])/, home);
  if (!cwd) throw httpError(400, '请填写目录');
  cwd = path.resolve(cwd);
  let st;
  try { st = fs.statSync(cwd); } catch { throw httpError(400, `目录不存在：${cwd}`); }
  if (!st.isDirectory()) throw httpError(400, `不是目录：${cwd}`);
  // A project whose hooks, MCP servers or env are not trusted yet: the page asks (409 with what), then sends again
  // with the answer, `trust` true (with the hash it showed) or false (the session starts without them).
  const risk = projectRisk(cwd);
  if (risk && !projectTrusted(cwd, risk)) {
    if (body?.trust === true) {
      if (!trustProject(cwd, body.trustHash)) throw Object.assign(httpError(409, '项目配置刚刚变了，请重新确认'), { data: { trust: { hash: risk.hash, items: risk.items } } });
    } else if (body?.trust !== false) {
      throw Object.assign(httpError(409, '这个项目的配置需要先确认信任'), { data: { trust: { hash: risk.hash, items: risk.items } } });
    }
  }
  return { ...(await launchSession(cwd, { initialChoices: readInitialChoices(body) })), cwd };
}

function readInitialChoices(values) {
  const choices = {};
  for (const key of ['model', 'effort']) {
    const value = values?.[key];
    if (value == null || value === '') continue;
    // (a provider's model id may hold @, as Cloudflare's @cf/...: only blanks and control characters are refused)
    if (typeof value !== 'string' || !/^[^\s\x00-\x1f\x7f]{1,200}$/.test(value)) throw httpError(400, '无效的模型或思考强度');
    choices[key] = value === 'default' ? null : value;
  }
  try { loadConfig({ cwd: home, flags: choices }); } catch { throw httpError(400, '无效的模型或思考强度'); }
  const prompt = values?.prompt;
  if (typeof prompt === 'string' && prompt.trim()) {
    const p = prompt.trim();
    if (p !== 'default' && !VALID_PROMPT_ID.test(p)) throw httpError(400, '无效的提示词');
    choices.prompt = p;
  }
  return choices;
}

async function newSessionOptions(url) {
  const cwd = url.searchParams.get('cwd') || home;
  if (!path.isAbsolute(cwd) || (isWin && !windowsDrivePath(cwd))) throw httpError(400, '无效的项目目录');
  const config = loadConfig({ cwd });
  applyRememberedChoices(config);
  const choices = readInitialChoices(Object.fromEntries(url.searchParams));
  if ('model' in choices) config.modelOverride = choices.model;
  if ('effort' in choices) config.effortOverride = choices.effort;
  if ('prompt' in choices) config.promptOverride = choices.prompt;
  const kind = url.searchParams.get('kind');
  // as a running session's box shows it (see shownEffort): the levels the model's provider lists, the one in effect
  const supported = effortSupported(config.model, config);
  const effort = supported ? shownEffort(config) : null;
  const prompt = activePromptSummary(cwd, { id: config.promptOverride });
  const base = { model: config.modelSpec, effort, effortSupported: supported, modelChoice: config.modelOverride || 'default', prompt };
  if (kind === 'models') return { ...base, models: await webModelChoices(config) };
  if (kind === 'efforts') return { ...base, efforts: (await sessionEfforts(config, { cached: true })).levels.map((e) => ({ value: e, label: e, current: e === effort })) };
  if (kind === 'prompts') return { ...base, prompts: promptOptionsList(cwd, { id: config.promptOverride }) };
  return base;
}

// ---------------------------------------------------------------- routes

const running = async () => {
  const list = await runningSessions();
  return new Map(list.filter((r) => r.status?.sessionId).map((r) => [r.status.sessionId, r]));
};

async function workspacePayload({ fresh = false } = {}) {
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
const wsClients = new Set();
let wsLastJson = '';
let wsPollTimer = null;
let wsPingTimer = null;
let wsNotifyTimer = null;
let wsSending = false;

async function broadcastWorkspace({ fresh = false, force = false } = {}) {
  if (!wsClients.size || wsSending) return;
  wsSending = true;
  try {
    const json = JSON.stringify(await workspacePayload({ fresh }));
    if (!force && json === wsLastJson) return;
    wsLastJson = json;
    const frame = `event: workspace\ndata: ${json}\n\n`;
    for (const res of [...wsClients]) {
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
  wsClients.add(res);
  opened();
  if (!wsPollTimer) {
    wsPollTimer = setInterval(() => broadcastWorkspace(), 4000);
    wsPollTimer.unref?.();
  }
  if (!wsPingTimer) {
    wsPingTimer = setInterval(() => {
      for (const c of [...wsClients]) {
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

export const routes = [
  ['GET', /^\/api\/overview$/, () => overview()],
  ['GET', /^\/api\/update$/, (req, m, body, url) => webUpdateStatus({ fresh: url.searchParams.get('check') === '1' })],
  // 结束后台程序并更新: new code waits for sessions whose background shells or agents never end by themselves
  ['POST', /^\/api\/update\/clear$/, async () => {
    if (!host) throw httpError(409, '控制台还在启动');
    return host.clearBlockers();
  }],
  ['POST', /^\/api\/update$/, (req, m, body) => startWebUpdate(body?.version)],

  // 在新对话中分支: a new conversation from one of a conversation's turns (data.js forkSession), run by the console at once
  ['POST', /^\/api\/sessions\/fork$/, async (req, m, body) => {
    const id = typeof body?.id === 'string' && /^[\w-]{8,80}$/.test(body.id) ? body.id : '';
    if (!id) throw httpError(400, '无效的会话');
    const fork = await forkSession(id, { turn: body.turn, nth: body.nth });
    const cwd = fs.existsSync(fork.cwd) ? fork.cwd : home;
    const res = { ...(await launchSession(cwd, { resumeFile: fork.file, resumeId: fork.id })), sessionId: fork.id, dir: fork.dir };
    notifyWorkspace({ invalidate: true });
    return res;
  }],
  // the sidebar's search, in what the conversations say (data.js searchSessionContent)
  ['GET', /^\/api\/sessions\/search$/, (req, m, b, url) => searchSessionContent(url.searchParams.get('q'))],
  ['GET', /^\/api\/sessions$/, () => workspacePayload()],
  ['POST', /^\/api\/workspaces$/, (req, m, body) => { const r = addWorkspace(body); notifyWorkspace({ invalidate: true }); return r; }],
  ['POST', /^\/api\/workspaces\/remove$/, (req, m, body) => { const r = removeWorkspace(body); notifyWorkspace({ invalidate: true }); return r; }],
  // 删除工作区: out of the sidebar, and its conversations (archived ones too) to the trash, kept 7 days. The page has
  // put away those the console ran; one still running (in a terminal) is left as it is and said. With `files`, the
  // folder itself goes too, to the system's recycle bin (deleteWorkspaceFolder): checked before anything is done.
  ['POST', /^\/api\/workspaces\/delete$/, async (req, m, body) => {
    const cwd = typeof body?.cwd === 'string' ? body.cwd : '';
    if (!cwd || !path.isAbsolute(cwd)) throw httpError(400, '无效的目录');
    if (host?.recovering || host?.restarting) throw httpError(409, '控制台正在恢复会话，请稍后再试');
    const live = await running();
    const mine = (await listAllSessions({ fresh: true })).filter((s) => s.cwd && same(s.cwd, cwd));
    const busy = (s) => live.has(s.id) || sessionOpenIn(s.id) || pendingSessions.has(s.id);
    if (body.files) {
      folderDeletable(cwd);
      const still = mine.filter(busy);
      if (still.length) throw httpError(409, `还有 ${still.length} 个会话在这个目录里运行（在终端窗口里）：先结束它们，再连目录一起删除`);
    }
    let trashed = 0;
    const kept = [];
    for (const s of mine) {
      if (busy(s)) { kept.push(s.title); continue; }
      try { trashSession(s.dir, s.id); trashed++; } catch { kept.push(s.title); }
    }
    saveWorkspaces(addedWorkspaces().filter((w) => !same(w.cwd, cwd)));
    let folder = null;
    if (body.files) folder = await deleteWorkspaceFolder(cwd);
    notifyWorkspace({ invalidate: true });
    return { trashed, kept, folder };
  }],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)$/, async (req, [dir, id]) => {
    const detail = sessionDetail(dir, id);
    const live = await running();
    return { ...detail, archived: Boolean(archivedSessions()[id]), running: live.has(id) ? live.get(id).peerId : null };
  }],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/image\/(\d+)$/, (req, [dir, id, n]) => {
    const image = sessionImage(dir, id, Number(n));
    if (!image) throw httpError(404, 'no such image');
    return { raw: { type: /^image\/(?:png|jpeg|gif|webp)$/.test(image.mediaType) ? image.mediaType : 'application/octet-stream', data: image.data } };
  }],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/output\/([\w-]+)$/, (req, [dir, id, tool]) => sessionToolOutput(dir, id, tool)],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/export$/, (req, [dir, id]) => ({ raw: { type: 'text/markdown; charset=utf-8', data: sessionMarkdown(dir, id), name: `claude-pro-${id.slice(0, 8)}.md` } })],
  ['POST', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/rename$/, async (req, [dir, id], body) => {
    if ((await running()).has(id) || sessionOpenIn(id)) throw httpError(409, '会话正在运行：请在它的终端里用 /rename，或在「运行中」里给它发 /rename');
    const name = renameSession(dir, id, body?.name);
    notifyWorkspace({ invalidate: true });
    return { name };
  }],
  ['POST', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/open$/, async (req, [dir, id], body) => {
    const r = await openSession(dir, id, { terminal: body?.terminal === true || body?.background === false });
    notifyWorkspace();
    return r;
  }],
  ['DELETE', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)$/, (req, [dir, id]) => sessionOperation(id, 'delete', async () => {
    if (host?.recovering || host?.restarting) throw httpError(409, '控制台正在恢复会话，请稍后再试');
    if ((await running()).has(id) || sessionOpenIn(id)) throw httpError(409, '会话正在运行，请先关闭它再删除');
    const r = trashSession(dir, id);
    notifyWorkspace({ invalidate: true });
    return r;
  })],
  // 归档: put conversations away from the workspace (or back), several at once (a whole project)
  ['POST', /^\/api\/sessions\/archive$/, (req, m, body) => {
    const ids = Array.isArray(body?.ids) ? body.ids.filter((id) => typeof id === 'string' && /^[\w-]{1,80}$/.test(id)) : [];
    if (!ids.length) throw httpError(400, 'ids required');
    setArchived(ids, body?.archived !== false);
    notifyWorkspace({ invalidate: true });
    return { ok: true, count: ids.length };
  }],
  ['GET', /^\/api\/trash$/, () => ({ items: listTrash() })],
  ['POST', /^\/api\/trash\/([\w.-]+)\/restore$/, (req, [trashId]) => { const r = restoreSession(trashId); notifyWorkspace({ invalidate: true }); return r; }],
  ['DELETE', /^\/api\/trash\/([\w.-]+)$/, (req, [trashId]) => ({ removed: purgeTrash({ trashId }) })],
  ['DELETE', /^\/api\/trash$/, () => ({ removed: purgeTrash({ all: true }) })],

  ['GET', /^\/api\/live$/, async () => ({ sessions: await runningSessions() })],
  ['GET', /^\/api\/live\/new\/options$/, (req, m, body, url) => newSessionOptions(url)],
  ['POST', /^\/api\/live\/new$/, async (req, m, body) => { const r = await newSession(body); notifyWorkspace({ invalidate: true }); return r; }],
  ['POST', /^\/api\/live\/([0-9a-f]{12})\/(send|interrupt|queue|prompt|dialog|options|suggest|list|output|end)$/, async (req, [peerId, type], body) => {
    if (host?.updating && type === 'send') throw httpError(409, '正在安装更新，请稍后再试');
    if (type === 'end' && ![...(host?.sessions || [])].some((s) => !s.exiting && s.peers?.id === peerId)) {
      throw httpError(409, '请在对应的终端结束这个会话');
    }
    const peer = findPeerById(peerId);
    const r = await peerRequest(peer, 'POST', '/command', { type, body: body || {} }, { timeout: type === 'options' ? 20_000 : 10_000 });
    if (r.status === 404) throw httpError(409, '这个会话的 claude-pro 版本较旧，不支持网页操作');
    if (!r.body?.ok) throw httpError(409, r.body?.error || '会话没有执行这个操作');
    if (type === 'end' || type === 'send' || type === 'interrupt') notifyWorkspace();
    return r.body;
  }],

  // 我的电脑: the computers paired with this one (see devices.js)
  ['GET', /^\/api\/devices$/, () => devicesView()],
  ['POST', /^\/api\/devices\/remove$/, async (req, m, body) => {
    if (!removePaired(String(body?.id || '')).length) throw httpError(404, '没有这台配对的电脑');
    // (it is told to forget this computer too, now if it can be reached, else when a session here connects)
    await new RelayClient({ session: null }).tellUnpaired().catch(() => {});
    return devicesView();
  }],
  ['POST', /^\/api\/devices\/mode$/, (req, m, body) => {
    if (!MODES.includes(body?.mode)) throw httpError(400, 'mode 是 run 或 ask');
    if (!setPairedMode(String(body?.id || ''), body.mode).length) throw httpError(404, '没有这台配对的电脑');
    return devicesView();
  }],
  // pairing: this console shows a code (open, then the page asks how it goes), or takes the code another one shows
  ['POST', /^\/api\/pair\/open$/, () => openPairing()],
  ['GET', /^\/api\/pair$/, () => ({ pairing: pairingView() })],
  ['POST', /^\/api\/pair\/cancel$/, () => { pairing?.ctrl.abort(); pairing = null; return { ok: true }; }],
  ['POST', /^\/api\/pair\/join$/, async (req, m, body) => {
    if (!parseCode(body?.code)) throw httpError(400, '配对码是 9 位数字（另一台电脑上显示的）');
    try {
      const d = await joinPairing({ code: String(body.code), name: machineName(loadConfig({ cwd: home }).env) });
      return { ok: true, device: { id: d.id, name: d.name } };
    } catch (e) { throw httpError(400, e.message); }
  }],

  ['GET', /^\/api\/settings$/, (req, m, b, url) => settingsView(url.searchParams.get('project'))],
  ['POST', /^\/api\/settings$/, (req, m, body) => {
    const file = scopeFile(body?.scope || 'user', body?.project);
    if (body?.unset) unsetConfigSetting(file, String(body.key));
    else {
      try { writeConfigSetting(file, String(body?.key), body?.value); } catch (e) { throw httpError(400, e.message); }
    }
    return settingsView(body?.project);
  }],
  ['POST', /^\/api\/remembered$/, (req, m, body) => {
    rememberChoice({ ...(body && 'model' in body ? { model: body.model || null } : {}), ...(body && 'effort' in body ? { effort: body.effort || null } : {}) });
    return { remembered: rememberedChoice() };
  }],
  ['GET', /^\/api\/prompts$/, (req, m, b, url) => promptView(url.searchParams.get('project'))],
  ['POST', /^\/api\/prompts$/, (req, m, body) => savePromptPreset(body)],
  ['POST', /^\/api\/prompts\/select$/, (req, m, body) => selectPromptPreset(body)],
  ['DELETE', /^\/api\/prompts\/([a-zA-Z0-9_-]+)$/, (req, [id], body, url) => deletePromptPreset(id, url)],

  ['GET', /^\/api\/providers$/, () => providersView()],
  ['GET', /^\/api\/models$/, () => modelChoices()],
  ['GET', /^\/api\/models\/kept$/, () => keptModelLists()],
  ['POST', /^\/api\/models\/picked$/, (req, m, body) => ({ picked: savePickedModels(body?.models) })],
  ['POST', /^\/api\/models\/refresh$/, async () => ({ ...(await refreshModelLists(loadConfig({ cwd: home }))), view: providersView() })],
  ['POST', /^\/api\/providers\/check$/, (req, m, body) => checkProvider(body)],
  ['POST', /^\/api\/providers\/connect$/, (req, m, body) => connectProvider(body)],
  ['DELETE', /^\/api\/providers\/([a-z0-9-]+)$/, (req, [id]) => {
    if (!removeConnection(id)) throw httpError(404, '这个供应商没有连接');
    return providersView();
  }],
  ['POST', /^\/api\/gateway$/, async (req, m, body) => {
    const config = loadConfig({ cwd: home });
    if (body?.apiKey) {
      try { await loginWithKey({ url: config.gatewayUrl, apiKey: body.apiKey, signal: AbortSignal.timeout(15_000) }); } catch (e) { throw httpError(e.status === 401 || e.status === 403 ? 400 : 502, e.message); }
    } else if (!gatewayLogin(config.gatewayUrl)) throw httpError(400, '请先粘贴 Key');
    // its name in the console (名称): 7bit.fun unless the user gave another
    if (body && 'name' in body) {
      const name = displayName(body.name);
      if (name && name !== '7bit.fun') saveConnection(GATEWAY_PROVIDER, { name }); else removeConnection(GATEWAY_PROVIDER);
    }
    // its model list at once (as /connect keeps a provider's): its tab in 模型列表 is not empty
    const login = gatewayLogin(config.gatewayUrl);
    if (login) await fetchGatewayModels(login, { fresh: true, timeoutMs: 10_000 }).catch(() => {});
    return providersView();
  }],
  // the account behind the gateway key: its balance, for the 7bit.fun tab
  ['GET', /^\/api\/gateway\/account$/, async () => {
    const login = gatewayLogin(loadConfig({ cwd: home }).gatewayUrl);
    if (!login) throw httpError(404, '没有连接 7bit.fun');
    try {
      const account = await fetchGatewayAccount(login, { signal: AbortSignal.timeout(6000) });
      return { balance: account?.available_usd ?? account?.balance_usd ?? null, email: account?.email || login.account?.email || null, name: account?.name || null };
    } catch (e) { return { balance: null, email: login.account?.email || null, error: e.message }; }
  }],
  ['DELETE', /^\/api\/gateway$/, () => { clearGatewayLogin(); return providersView(); }],

  ['GET', /^\/api\/memory$/, () => memoryView()],
  ['GET', /^\/api\/projects$/, async () => ({ projects: await knownProjects() })],
  ['POST', /^\/api\/projects\/open$/, (req, m, body) => openProject(body)],
  ['GET', /^\/api\/projects\/directories$/, (req, m, body, url) => projectDirectories(url.searchParams.get('cwd'))],
  ['GET', /^\/api\/file$/, async (req, m, b, url) => readFileInfo(await checkedPath(url.searchParams.get('path')))],
  ['PUT', /^\/api\/file$/, async (req, m, body) => {
    const file = await checkedPath(body?.path);
    const text = String(body?.text ?? '');
    if (/\.json$/i.test(file) && text.trim()) {
      try { JSON.parse(text); } catch (e) { throw httpError(400, `不是有效的 JSON：${e.message}`); }
    }
    if (body?.mtime && fs.existsSync(file) && Math.abs(fs.statSync(file).mtimeMs - body.mtime) > 1) throw httpError(409, '文件在你打开之后被别的程序改过了：请重新打开再改');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return readFileInfo(file);
  }],
  ['DELETE', /^\/api\/file$/, async (req, m, b, url) => {
    const file = await checkedPath(url.searchParams.get('path'));
    if (/settings(\.local)?\.json$/i.test(file)) throw httpError(400, '设置文件不能在这里删除');
    const trash = path.join(CONFIG_DIR, 'trash', 'files', `${Date.now()}__${path.basename(file)}`);
    fs.mkdirSync(path.dirname(trash), { recursive: true });
    try { fs.renameSync(file, trash); } catch (e) {
      if (e.code !== 'EXDEV') throw e; // (the project is on another drive than the configuration)
      fs.copyFileSync(file, trash);
      fs.rmSync(file);
    }
    return { trashed: trash };
  }],

  ['GET', /^\/api\/extensions$/, (req, m, b, url) => extensionsView(url.searchParams.get('project'))],
  ['POST', /^\/api\/mcp$/, async (req, m, body) => {
    // add, replace or remove one MCP server in a settings file (user, or a project's .mcp.json)
    const name = String(body?.name || '').trim();
    if (!/^[\w.-]{1,60}$/.test(name)) throw httpError(400, '名字只能用字母、数字、_ . -');
    const file = body?.scope === 'project' ? path.join(await checkedProject(body.project), '.mcp.json') : settingsFiles(home).user;
    updateSettingsFile(file, (json) => {
      json.mcpServers = json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : {};
      if (body.remove) delete json.mcpServers[name];
      else {
        if (!body.spec || typeof body.spec !== 'object' || Array.isArray(body.spec)) throw httpError(400, 'spec must be an object');
        const old = json.mcpServers[name] || {};
        const spec = { ...body.spec };
        // values left as ••• keep what was saved (the page never sees them)
        for (const k of ['env', 'headers']) {
          if (spec[k] && typeof spec[k] === 'object') spec[k] = Object.fromEntries(Object.entries(spec[k]).map(([n, v]) => [n, v === '•••' ? old[k]?.[n] ?? '' : v]));
        }
        json.mcpServers[name] = spec;
      }
      if (!Object.keys(json.mcpServers).length) delete json.mcpServers;
    });
    return extensionsView(body?.project);
  }],

  ['GET', /^\/api\/usage$/, (req, m, b, url) => usageReport({ days: Math.min(90, Math.max(1, Math.round(Number(url.searchParams.get('days'))) || 30)) })],

  // the panel beside a conversation: the workspace's files (files.js) and its terminals (pty.js; their screens'
  // streams are in server.js)
  ['GET', /^\/api\/fs\/list$/, (req, m, b, url) => listDir(url.searchParams.get('path'))],
  ['POST', /^\/api\/fs\/lists$/, (req, m, body) => listDirs(body?.paths)],
  ['GET', /^\/api\/fs\/stat$/, (req, m, b, url) => statFile(url.searchParams.get('path'))],
  ['GET', /^\/api\/fs\/read$/, (req, m, b, url) => readFile(url.searchParams.get('path'))],
  ['GET', /^\/api\/fs\/raw$/, (req, m, b, url) => rawFile(url.searchParams.get('path'), url.searchParams.get('cwd'))],
  ['PUT', /^\/api\/fs\/write$/, (req, m, body) => writeFile(body)],
  ['POST', /^\/api\/fs\/create$/, (req, m, body) => createEntry(body)],
  ['POST', /^\/api\/fs\/rename$/, (req, m, body) => renameEntry(body)],
  ['POST', /^\/api\/fs\/trash$/, (req, m, body) => trashEntry(body)],
  ['GET', /^\/api\/fs\/find$/, (req, m, b, url) => findFiles(url.searchParams.get('root'), url.searchParams.get('q'))],
  ['GET', /^\/api\/git\/status$/, (req, m, b, url) => gitStatus(url.searchParams.get('cwd'))],
  ['GET', /^\/api\/git\/diff$/, (req, m, b, url) => gitDiff(url.searchParams.get('cwd'), url.searchParams.get('rel'), url.searchParams.get('staged') === '1')],
  ['GET', /^\/api\/git\/branches$/, (req, m, b, url) => gitBranches(url.searchParams.get('cwd'))],
  ['POST', /^\/api\/git\/stage$/, (req, m, body) => gitStage(body)],
  ['POST', /^\/api\/git\/unstage$/, (req, m, body) => gitUnstage(body)],
  ['POST', /^\/api\/git\/discard$/, (req, m, body) => gitDiscard(body)],
  ['POST', /^\/api\/git\/commit$/, (req, m, body) => gitCommit(body)],
  ['POST', /^\/api\/git\/(fetch|pull|push)$/, (req, [what], body) => gitSync(body, what)],
  ['POST', /^\/api\/git\/checkout$/, (req, m, body) => gitCheckout(body)],
  ['POST', /^\/api\/git\/init$/, (req, m, body) => gitInit(body)],
  ['GET', /^\/api\/terminals$/, () => listTerminals()],
  ['POST', /^\/api\/terminals$/, (req, m, body) => createTerminal(body)],
  ['POST', /^\/api\/terminals\/([0-9a-f]{12})\/input$/, (req, [id], body) => terminalInput(id, body)],
  ['POST', /^\/api\/terminals\/([0-9a-f]{12})\/resize$/, (req, [id], body) => terminalResize(id, body)],
  ['DELETE', /^\/api\/terminals\/([0-9a-f]{12})$/, (req, [id]) => closeTerminal(id)],
];

async function checkedProject(project) {
  if (!project || !(await knownProjects()).some((p) => same(p.cwd, project)) || !fs.existsSync(project)) throw httpError(400, '请选择一个已知的项目');
  return path.resolve(project);
}

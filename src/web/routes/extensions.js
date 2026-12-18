// Paired devices, memory & instruction files, project browsing, extensions/MCP, and workbench fs/git/terminal routes.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from '../../utils/proc.js';
import { readJson } from '../../utils/jsonfile.js';
import { CONFIG_DIR, SOURCE_CHECKOUT, loadConfig, settingsFiles, updateSettingsFile } from '../../config.js';
import { instructionFile } from '../../core/context.js';
import { loadAgents, loadSkills } from '../../core/agents.js';
import { deviceIdentity, readPaired, pairedIds, removePaired, setPairedMode, MODES } from '../../remote/devices.js';
import { RelayClient } from '../../remote/relay.js';
import { hostPairing, joinPairing, parseCode } from '../../remote/pairing.js';
import { machineName } from '../../remote/peers.js';
import { runningSessions, projectsRoot, httpError, builtinTools } from '../data.js';
import { listDir, listDirs, statFile, readFile, writeFile, createEntry, renameEntry, trashEntry, rawFile, findFiles } from '../files.js';
import { listTerminals, createTerminal, terminalInput, terminalResize, closeTerminal } from '../pty.js';
import { gitStatus, gitDiff, gitStage, gitUnstage, gitDiscard, gitCommit, gitSync, gitBranches, gitCheckout, gitInit } from '../git.js';
import {
  isWin, home, same, inside, windowsDrivePath, explorerPath, vscodePath,
  folderThereSoon, knownProjects, checkedPath, checkedProject, readFileInfo,
} from './ctx.js';

// ---------------------------------------------------------------- paired devices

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

// ---------------------------------------------------------------- projects & directories

async function localWorkspace(cwd) {
  if (!isWin) throw httpError(409, '当前主机不支持这个操作');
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
  return dir;
}

async function openProject(body) {
  const { cwd, target } = body || {};
  if (target !== 'explorer' && target !== 'vscode') throw httpError(400, '不支持这个打开方式');
  const dir = await localWorkspace(cwd);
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

// Only a local workspace file, never a shell command, arguments, a shortcut or an arbitrary working directory.
async function runExecutable(body) {
  const { cwd, path: file } = body || {};
  if (!windowsDrivePath(file) || !windowsDrivePath(cwd) || path.extname(file).toLowerCase() !== '.exe' ||
      [cwd, file].some((p) => /[:\x00-\x1f]/.test(p.slice(2)) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) ||
      Object.keys(body).some((key) => key !== 'cwd' && key !== 'path')) throw httpError(400, '请选择工作区里的 Windows .exe 文件');
  if (!inside(file, cwd)) throw httpError(403, '只能运行工作区内的程序');
  const root = await localWorkspace(cwd);
  let exe, stat;
  try {
    stat = await fs.promises.lstat(file);
    exe = await fs.promises.realpath(file);
  } catch (e) {
    throw httpError(e.code === 'ENOENT' ? 404 : 403, e.code === 'ENOENT' ? '程序已不存在，请刷新文件树' : '无法访问这个程序');
  }
  // Resolve the root too: the workspace itself may have been moved behind a junction.
  if (!stat.isFile() || !windowsDrivePath(exe) || !inside(exe, root) || path.extname(exe).toLowerCase() !== '.exe' ||
      !same(exe, path.join(root, path.relative(cwd, file)))) throw httpError(403, '只能运行工作区内的普通 .exe 文件，不支持链接');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(exe, [], { cwd: path.dirname(exe), env, shell: false, detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve({ started: true, pid: child.pid }); });
    });
  } catch (e) {
    if (e.code === 'ENOENT') throw httpError(404, '程序已不存在，请刷新文件树');
    throw httpError(500, `无法启动 ${path.basename(exe)}（${e.code || 'Windows'}），请检查文件格式和运行权限`);
  }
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

// ---------------------------------------------------------------- memory & extensions

async function memoryView() {
  const projects = (await knownProjects()).map((p) => {
    const memDir = path.join(projectsRoot(), p.dir, 'memory');
    let files = [];
    try { files = fs.readdirSync(memDir).filter((f) => f.endsWith('.md')).map((f) => ({ name: f, path: path.join(memDir, f), size: fs.statSync(path.join(memDir, f)).size })); } catch { /* none */ }
    const instructions = same(p.cwd, home) ? [] : [instructionFile(p.cwd), path.join(p.cwd, '.claude', 'CLAUDE.md'), path.join(p.cwd, 'AGENTS.md'), instructionFile(p.cwd, true)]
      .map((f) => ({ path: f, name: path.relative(p.cwd, f), exists: fs.existsSync(f) }));
    return { ...p, exists: fs.existsSync(p.cwd), memoryDir: memDir, memory: files.sort((a, b) => (a.name === 'MEMORY.md' ? -1 : b.name === 'MEMORY.md' ? 1 : a.name.localeCompare(b.name))), instructions };
  });
  const user = instructionFile(CONFIG_DIR);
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

// ---------------------------------------------------------------- routes

export const extensionRoutes = [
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

  // the panel beside a conversation: the workspace's files (files.js) and its terminals (pty.js; their screens'
  // streams are in server.js)
  ['GET', /^\/api\/fs\/list$/, (req, m, b, url) => listDir(url.searchParams.get('path'))],
  ['POST', /^\/api\/fs\/lists$/, (req, m, body) => listDirs(body?.paths)],
  ['GET', /^\/api\/fs\/stat$/, (req, m, b, url) => statFile(url.searchParams.get('path'))],
  ['GET', /^\/api\/fs\/read$/, (req, m, b, url) => readFile(url.searchParams.get('path'))],
  ['GET', /^\/api\/fs\/raw$/, (req, m, b, url) => rawFile(url.searchParams.get('path'), url.searchParams.get('cwd'))],
  ['PUT', /^\/api\/fs\/write$/, (req, m, body) => writeFile(body)],
  ['POST', /^\/api\/fs\/run$/, (req, m, body) => runExecutable(body)],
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

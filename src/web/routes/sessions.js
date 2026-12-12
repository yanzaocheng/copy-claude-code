// Overview, update, workspaces, saved sessions, trash, live sessions, and usage routes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from '../../utils/proc.js';
import {
  CONFIG_DIR, INSTALL_DIR, SOURCE_CHECKOUT, VERSION, loadConfig, applyRememberedChoices,
  projectRisk, projectTrusted, trustProject,
} from '../../config.js';
import { connectedProviders } from '../../providers/providers.js';
import { gatewayLogin, fetchGatewayAccount } from '../../providers/gateway.js';
import { effortSupported } from '../../providers/api.js';
import { webModelChoices, effortChoices as sessionEfforts, shownEffort } from '../../providers/choices.js';
import { checkForUpdate, installUpdate, installTiming } from '../../updater.js';
import { VALID_PROMPT_ID, activePromptSummary, promptOptionsList } from '../../core/prompts.js';
import { setArchived, archivedSessions, sessionOpenIn } from '../../core/session.js';
import {
  listAllSessions, sessionDetail, sessionImage, sessionToolOutput, sessionMarkdown, renameSession, trashSession,
  listTrash, restoreSession, purgeTrash, runningSessions, findPeerById, peerRequest, usageReport, dirSize,
  projectsRoot, httpError, searchSessionContent, forkSession,
} from '../data.js';
import { trashEntry } from '../files.js';
import { listTerminals, closeTerminal } from '../pty.js';
import {
  isWin, home, mask, safe, same, inside, windowsDrivePath, getHost, rememberedChoice,
  addedWorkspaces, saveWorkspaces, addWorkspace, removeWorkspace, running, workspacePayload, notifyWorkspace,
} from './ctx.js';

// ---------------------------------------------------------------- overview

async function overview() {
  const config = loadConfig({ cwd: home });
  const login = gatewayLogin(config.gatewayUrl);
  const [live, sessions, storage] = await Promise.all([runningSessions(), listAllSessions(), dirSize(projectsRoot())]);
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
    running: live.length,
    busy: live.filter((r) => r.status?.turn).length,
    sessions: sessions.length,
    projects: new Set(sessions.map((s) => s.dir)).size,
    storage,
  };
}

// ---------------------------------------------------------------- updates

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
  const host = getHost();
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
  const host = getHost();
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
  const host = getHost();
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

// ---------------------------------------------------------------- workspace folder deletion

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

// ---------------------------------------------------------------- opening & launching sessions

let wtPath;
function windowsTerminal() {
  if (wtPath !== undefined) return wtPath;
  try { wtPath = execFileSync('where', ['wt.exe'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim() || null; } catch { wtPath = null; }
  return wtPath;
}

// A session in `cwd` (a saved conversation: `resumeFile`, `resumeId`), run by the console itself: up in ~0.1 s.
async function launchSession(cwd, { resumeFile = null, resumeId = null, initialChoices = null } = {}) {
  const host = getHost();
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
    const host = getHost();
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

export const sessionRoutes = [
  ['GET', /^\/api\/overview$/, () => overview()],
  ['GET', /^\/api\/update$/, (req, m, body, url) => webUpdateStatus({ fresh: url.searchParams.get('check') === '1' })],
  // 结束后台程序并更新: new code waits for sessions whose background shells or agents never end by themselves
  ['POST', /^\/api\/update\/clear$/, async () => {
    const host = getHost();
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
    const host = getHost();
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
    const detail = await sessionDetail(dir, id);
    const live = await running();
    return { ...detail, archived: Boolean(archivedSessions()[id]), running: live.has(id) ? live.get(id).peerId : null };
  }],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/image\/(\d+)$/, async (req, [dir, id, n]) => {
    const image = await sessionImage(dir, id, Number(n));
    if (!image) throw httpError(404, 'no such image');
    return { raw: { type: /^image\/(?:png|jpeg|gif|webp)$/.test(image.mediaType) ? image.mediaType : 'application/octet-stream', data: image.data } };
  }],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/output\/([\w-]+)$/, (req, [dir, id, tool]) => sessionToolOutput(dir, id, tool)],
  ['GET', /^\/api\/sessions\/([\w.-]+)\/([\w-]+)\/export$/, async (req, [dir, id]) => ({ raw: { type: 'text/markdown; charset=utf-8', data: await sessionMarkdown(dir, id), name: `claude-pro-${id.slice(0, 8)}.md` } })],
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
    const host = getHost();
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
    const host = getHost();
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

  ['GET', /^\/api\/usage$/, (req, m, b, url) => usageReport({ days: Math.min(90, Math.max(1, Math.round(Number(url.searchParams.get('days'))) || 30)) })],
];

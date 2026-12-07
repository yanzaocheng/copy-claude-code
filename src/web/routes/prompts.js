// Custom system prompt preset CRUD, selection, and live session refresh routes.

import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../../utils/jsonfile.js';
import { settingsFiles, updateSettingsFile } from '../../config.js';
import {
  DEFAULT_MAIN_PROMPT, VALID_PROMPT_ID, promptFiles, promptDirs, formatPromptFile,
  listPrompts, selectedPromptScopes, loadCustomPrompt,
} from '../../core/prompts.js';
import { runningSessions, findPeerById, peerRequest, httpError } from '../data.js';
import { home, same, getHost, scopeFile } from './ctx.js';

async function refreshRunningPrompts({ scope = 'user', cwd = home, deletedId = null } = {}) {
  const host = getHost();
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

export const promptRoutes = [
  ['GET', /^\/api\/prompts$/, (req, m, b, url) => promptView(url.searchParams.get('project'))],
  ['POST', /^\/api\/prompts$/, (req, m, body) => savePromptPreset(body)],
  ['POST', /^\/api\/prompts\/select$/, (req, m, body) => selectPromptPreset(body)],
  ['DELETE', /^\/api\/prompts\/([a-zA-Z0-9_-]+)$/, (req, [id], body, url) => deletePromptPreset(id, url)],
];

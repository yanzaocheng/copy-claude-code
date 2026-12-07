import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-api-cfg-'));
const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-api-proj-'));
process.env.CLAUDE_PRO_CONFIG_DIR = cfgDir;
process.env.CLAUDE_PRO_ONLINE = '0';

const { routes, useHost, subscribeWorkspace, notifyWorkspace } = await import('../src/web/api.js');
const { SessionStore } = await import('../src/core/session.js');
const { listAllSessions, invalidateSessionsCache, dirSize, usageReport } = await import('../src/web/data.js');

async function callRoute(method, urlStr, body = null) {
  const url = new URL(urlStr);
  for (const [m, re, fn] of routes) {
    if (m !== method) continue;
    const hit = re.exec(url.pathname);
    if (hit) return await fn({ method }, hit.slice(1), body, url);
  }
  throw new Error(`No route ${method} ${url.pathname}`);
}

after(() => {
  fs.rmSync(cfgDir, { recursive: true, force: true });
  fs.rmSync(projDir, { recursive: true, force: true });
});

describe('web API security boundaries & prompt CRUD', () => {
  it('blocks secret and arbitrary files in /api/file while allowing CLAUDE.md and prompts/*.md', async () => {
    const gatewayFile = path.join(cfgDir, 'gateway.json');
    const providersFile = path.join(cfgDir, 'providers.json');
    const outsideFile = path.join(projDir, 'secret.env');
    fs.writeFileSync(gatewayFile, '{"apiKey":"secret"}');
    fs.writeFileSync(providersFile, '{"openai":{"apiKey":"secret"}}');
    fs.writeFileSync(outsideFile, 'SECRET=1');

    for (const forbidden of [gatewayFile, providersFile, outsideFile, path.join(cfgDir, 'prompts', '..', 'gateway.json')]) {
      await assert.rejects(
        () => callRoute('GET', `http://localhost/api/file?path=${encodeURIComponent(forbidden)}`),
        (e) => e.status === 403,
      );
    }

    const claudeMd = path.join(cfgDir, 'CLAUDE.md');
    await callRoute('PUT', 'http://localhost/api/file', { path: claudeMd, text: '# rules\n' });
    const readBack = await callRoute('GET', `http://localhost/api/file?path=${encodeURIComponent(claudeMd)}`);
    assert.equal(readBack.exists, true);
    assert.equal(readBack.text, '# rules\n');
  });

  it('supports prompt preset CRUD, selection, validation, and session refresh', async () => {
    let refreshed = 0;
    const sess = {
      exiting: false,
      cwd: projDir,
      config: { promptOverride: null },
      peers: { id: 'cccccccccccc' },
      runtime: { invalidateSystemPrompt() { refreshed++; } },
      changed() {},
    };
    useHost({ sessions: new Set([sess]) });

    await assert.rejects(
      () => callRoute('POST', 'http://localhost/api/prompts', { id: '../evil', name: 'x', text: 'y' }),
      (e) => e.status === 400,
    );

    const created = await callRoute('POST', 'http://localhost/api/prompts', {
      name: '部署模式', scope: 'project', project: projDir, mode: 'append',
      text: '验证通过直接上线', activate: true, activateScope: 'project', applyRunning: true,
    });
    assert.equal(created.active.name, '部署模式');
    assert.equal(refreshed, 1);

    const selectedDef = await callRoute('POST', 'http://localhost/api/prompts/select', {
      id: 'default', scope: 'local', project: projDir, applyRunning: true,
    });
    assert.equal(selectedDef.active, null);
    assert.equal(refreshed, 2);

    sess.config.promptOverride = created.savedId;
    await callRoute('DELETE', `http://localhost/api/prompts/${encodeURIComponent(created.savedId)}?scope=project&project=${encodeURIComponent(projDir)}`);
    assert.equal(sess.config.promptOverride, null);
  });

  it('lists saved sessions, computes storage size, and aggregates usage report', async () => {
    const store = new SessionStore(projDir);
    store.message({ role: 'user', content: [{ type: 'text', text: 'hello test' }] });
    store.setCost(0.12);

    invalidateSessionsCache();
    const sessions = await listAllSessions();
    assert.ok(sessions.some((s) => s.id === store.id && s.firstPrompt === 'hello test'));
    const bytes = await dirSize(path.join(cfgDir, 'projects'));
    assert.ok(bytes > 0);
    const report = await usageReport({ days: 7 });
    assert.equal(report.days.length, 7);
    assert.ok(report.totalSessionCost >= 0.12);
  });

  it('pushes workspace snapshots over SSE and cleans up on disconnect', async () => {
    const chunks = [];
    let closedCount = 0;
    const listeners = new Map();
    const fakeRes = {
      destroyed: false,
      writableEnded: false,
      writeHead() {},
      write(chunk) { chunks.push(chunk); },
      once(ev, fn) { listeners.set(ev, fn); },
    };
    subscribeWorkspace(fakeRes, { closed: () => { closedCount++; } });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(chunks.some((c) => c.includes('event: workspace')));
    listeners.get('close')?.();
    assert.equal(closedCount, 1);
  });
});

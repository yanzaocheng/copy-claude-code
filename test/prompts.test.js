import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-prompts-cfg-'));
const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-prompts-proj-'));
process.env.CLAUDE_PRO_CONFIG_DIR = cfgDir;
process.env.CLAUDE_PRO_ONLINE = '0';

const {
  DEFAULT_MAIN_PROMPT, PROMPT_CODE_VERSION, parsePromptFile, formatPromptFile,
  promptDirs, listPrompts, loadCustomPrompt, activePromptSummary, promptOptionsList,
  promptCodeVersion, mainSystemPrompt,
} = await import('../src/core/prompts.js');
const { settingsFiles, updateSettingsFile } = await import('../src/config.js');

after(() => {
  fs.rmSync(cfgDir, { recursive: true, force: true });
  fs.rmSync(projDir, { recursive: true, force: true });
});

describe('prompts library & precedence', () => {
  it('round-trips frontmatter with Chinese names, quotes, colons, and horizontal rules', () => {
    const raw = formatPromptFile({ name: '直接部署: "极速"版', mode: 'append', text: 'line1\n---\nline2' });
    const parsed = parsePromptFile(raw, 'fallback');
    assert.equal(parsed.name, '直接部署: "极速"版');
    assert.equal(parsed.mode, 'append');
    assert.equal(parsed.text, 'line1\n---\nline2');
  });

  it('resolves local > project > user > default and honors per-session id overrides', () => {
    assert.equal(promptCodeVersion(projDir), PROMPT_CODE_VERSION);

    const uDir = promptDirs(projDir).user;
    const pDir = promptDirs(projDir).project;
    fs.mkdirSync(uDir, { recursive: true });
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(path.join(uDir, 'global-a.md'), formatPromptFile({ name: '全局极简', mode: 'append', text: '保持极简' }));
    fs.writeFileSync(path.join(pDir, 'proj-b.md'), formatPromptFile({ name: '严格审查', mode: 'replace', text: '你是严格审查员' }));

    const listed = listPrompts(projDir);
    assert.equal(listed.length, 2);

    // User selects global-a
    updateSettingsFile(settingsFiles(projDir).user, (j) => { j.systemPrompt = 'global-a'; });
    assert.equal(loadCustomPrompt(projDir).id, 'global-a');
    const vUser = promptCodeVersion(projDir);
    assert.notEqual(vUser, PROMPT_CODE_VERSION);

    // Project overrides with proj-b
    updateSettingsFile(settingsFiles(projDir).project, (j) => { j.systemPrompt = 'proj-b'; });
    assert.equal(loadCustomPrompt(projDir).id, 'proj-b');
    const vProj = promptCodeVersion(projDir);
    assert.notEqual(vProj, vUser);

    // Local explicitly overrides back to built-in default
    updateSettingsFile(settingsFiles(projDir).local, (j) => { j.systemPrompt = 'default'; });
    assert.equal(loadCustomPrompt(projDir), null);
    assert.equal(promptCodeVersion(projDir), PROMPT_CODE_VERSION);

    // Per-session override wins over local 'default'
    assert.equal(loadCustomPrompt(projDir, { id: 'proj-b' }).id, 'proj-b');
    assert.equal(activePromptSummary(projDir, { id: 'global-a' }).name, '全局极简');
    assert.equal(activePromptSummary(projDir, { id: 'default' }).id, 'default');

    const opts = promptOptionsList(projDir, { id: 'proj-b' });
    assert.ok(opts.some((o) => o.value === 'proj-b' && o.current));
    assert.ok(opts.some((o) => o.value === 'default' && !o.current));
  });

  it('builds replace and append prompts while preserving <env> and CLI extra', () => {
    const snap = { date: '2026-12-07', git: null };
    const model = { id: 'test-model' };

    const rep = mainSystemPrompt({ cwd: projDir, model, shellName: 'pwsh', snapshot: snap, customPrompt: { text: 'CUSTOM BODY', mode: 'replace' }, extra: 'CLI_EXTRA' });
    assert.ok(rep.startsWith('CUSTOM BODY\n\n'));
    assert.ok(!rep.includes('# Communication'));
    assert.ok(rep.includes('<env>'));
    assert.ok(rep.endsWith('\n\nCLI_EXTRA'));

    const app = mainSystemPrompt({ cwd: projDir, model, shellName: 'pwsh', snapshot: snap, customPrompt: { text: 'APPEND RULE', mode: 'append' } });
    assert.ok(app.startsWith(DEFAULT_MAIN_PROMPT));
    assert.ok(app.includes(`${DEFAULT_MAIN_PROMPT}\n\nAPPEND RULE\n\n`));
    assert.ok(app.includes('<env>'));
  });
});

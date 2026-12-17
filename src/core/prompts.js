// System prompts for the main agent and sub-agents (the compaction's own are in compaction.js).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { environmentBlock, memoryFiles } from './context.js';
import { APP_NAME, CLI_NAME, CONFIG_DIR, INSTALL_DIR, configRoot, settingsFiles } from '../config.js';

// A fingerprint of the code that builds the main system prompt (this file and context.js). The session file keeps
// it with the prompt, so that a conversation resumed after that code changed (an update, or a Restart after the
// agent edited its own prompt) runs behind a prompt the new code builds, not the saved one (runtime.resumeSystemPrompt).
export const PROMPT_CODE_VERSION = (() => {
  const hash = crypto.createHash('sha256');
  for (const f of ['./prompts.js', './context.js']) hash.update(fs.readFileSync(new URL(f, import.meta.url)));
  return hash.digest('hex').slice(0, 16);
})();

export function autoMemorySection({ dir, index }) {
  return `# Auto memory
You have a persistent, file-based memory for this project at \`${dir}\`. It survives across sessions: use it to remember what will help in future conversations with this user about this project. Write to it with the Write/Edit tools (the directory may not exist yet; Write creates it).

- Each memory is one markdown file in that directory holding one fact, with frontmatter:
  ---
  name: short-kebab-case-slug
  description: one-line summary, used to decide relevance later
  type: user | feedback | project | reference
  ---
  followed by the fact. For feedback and project memories add a **Why:** line and a **How to apply:** line.
- After writing a memory file, add a one-line pointer to \`MEMORY.md\` in the same directory: \`- [Title](file.md) — hook\`. MEMORY.md is the index loaded into your context at the start of every session; keep it under 200 lines and never put memory content in it.
- Worth saving: who the user is and how they like to work (user); corrections and approaches the user confirmed, with the reason (feedback); goals, constraints and deadlines that are not visible in the code, with absolute dates (project); pointers to external resources (reference).
- Not worth saving: anything the code, git history or SEV.md already records, and details that only matter to the current conversation.
- Before saving, look for an existing memory about the same thing and update it instead of adding a duplicate. Delete memories that turn out to be wrong.
- When the user asks you to remember or forget something, do it right away.
- A memory reflects what was true when it was written. Before relying on a remembered file, function or flag, check that it still exists.

## Current MEMORY.md
${index || '(empty: no memories saved yet)'}`;
}

// The SEV.md (and compatible instruction) files that apply in `cwd`, each with where it comes from.
function instructionFiles(cwd) {
  return memoryFiles(cwd)
    .map((m) => `Contents of ${m.file} (${m.scope === 'user' ? "user's private global instructions for all projects" : m.scope === 'local' ? "user's private project instructions, not checked in" : 'project instructions, checked into the codebase'}):\n\n${m.text}`)
    .join('\n\n');
}

// Custom main-agent system prompt files (single-file legacy layout + named presets under prompts/*.md).
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
export const VALID_PROMPT_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i;

export function promptFiles(cwd) {
  const root = configRoot(cwd);
  return {
    user: path.join(CONFIG_DIR, 'system-prompt.md'),
    project: path.join(root, 'system-prompt.md'),
    local: path.join(root, 'system-prompt.local.md'),
  };
}

export function promptDirs(cwd) {
  return {
    user: path.join(CONFIG_DIR, 'prompts'),
    project: path.join(configRoot(cwd), 'prompts'),
  };
}

function readSettingsJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function readPromptMode(settingsFile) {
  return readSettingsJson(settingsFile)?.systemPromptMode === 'append' ? 'append' : 'replace';
}

export function parsePromptFile(raw, fallbackName = '') {
  const clean = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(clean);
  if (!m) return { name: fallbackName, mode: 'replace', text: clean.trim() };
  let name = fallbackName;
  let mode = 'replace';
  for (const line of m[1].split('\n')) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (val.startsWith('"') && val.endsWith('"')) { try { val = JSON.parse(val); } catch { val = val.slice(1, -1); } }
    else if (val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
    if (key === 'name' && val) name = val;
    if (key === 'mode') mode = val === 'append' ? 'append' : 'replace';
  }
  return { name: name || fallbackName, mode, text: m[2].replace(/^\n+/, '').trimEnd() };
}

export function formatPromptFile({ name, mode = 'replace', text = '' }) {
  const body = String(text || '').replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd();
  return `---\nname: ${JSON.stringify(String(name || '').trim())}\nmode: ${mode === 'append' ? 'append' : 'replace'}\n---\n${body}\n`;
}

export function readPromptScope(cwd, scope) {
  const file = promptFiles(cwd)[scope];
  const settingsFile = settingsFiles(cwd)[scope];
  let text = '';
  let exists = false;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    exists = true;
  } catch { /* missing */ }
  return { scope, file, exists, text, mode: readPromptMode(settingsFile) };
}

// All saved prompt presets visible in `cwd` (project presets override user presets of the same id).
export function listPrompts(cwd = os.homedir()) {
  const dirs = promptDirs(cwd);
  const home = path.resolve(os.homedir());
  const userDir = path.resolve(dirs.user);
  const roots = [['user', dirs.user]];
  if (!samePath(path.resolve(cwd), home) && !samePath(path.resolve(dirs.project), userDir)) roots.push(['project', dirs.project]);
  const map = new Map();
  for (const [scope, dir] of roots) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      const id = f.slice(0, -3);
      if (!VALID_PROMPT_ID.test(id) || id.toLowerCase() === 'default') continue;
      const file = path.join(dir, f);
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const st = fs.statSync(file);
        const parsed = parsePromptFile(raw, id);
        if (!parsed.text.trim()) continue;
        map.set(id, { id, name: parsed.name || id, mode: parsed.mode, text: parsed.text, scope, file, updatedAt: st.mtimeMs });
      } catch { /* skip unreadable */ }
    }
  }
  return [...map.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.name.localeCompare(b.name, 'zh-CN'));
}

export function selectedPromptScopes(cwd) {
  const sFiles = settingsFiles(cwd);
  const home = path.resolve(os.homedir());
  const hasProject = !samePath(path.resolve(cwd), home);
  const pick = (file) => {
    const v = readSettingsJson(file)?.systemPrompt;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };
  return {
    user: pick(sFiles.user),
    ...(hasProject ? { project: pick(sFiles.project), local: pick(sFiles.local) } : {}),
  };
}

// Which prompt id is selected by settings in `cwd` (local > project > user), or null if unset.
export function selectedPrompt(cwd) {
  const scopes = selectedPromptScopes(cwd);
  for (const scope of ['local', 'project', 'user']) {
    if (scopes[scope]) return { id: scopes[scope], scope };
  }
  return null;
}

// The active custom prompt for `cwd` (optional per-session `id` override wins over settings), or null for built-in default.
export function loadCustomPrompt(cwd, { id = undefined } = {}) {
  const presets = listPrompts(cwd);
  const byId = (target) => presets.find((p) => p.id === target) || null;
  if (typeof id === 'string' && id.trim()) {
    const wanted = id.trim();
    if (wanted === 'default') return null;
    const hit = byId(wanted);
    return hit ? { ...hit, source: 'session' } : null;
  }
  const sel = selectedPrompt(cwd);
  if (sel) {
    if (sel.id === 'default') return null;
    const hit = byId(sel.id);
    if (hit) return { ...hit, selectedScope: sel.scope };
  }
  // Fallback to legacy single-file system-prompt.md when no named preset is selected.
  const files = promptFiles(cwd);
  const sFiles = settingsFiles(cwd);
  const home = path.resolve(os.homedir());
  const userResolved = path.resolve(files.user);
  const scopes = samePath(path.resolve(cwd), home) ? ['user'] : ['local', 'project', 'user'];
  for (const scope of scopes) {
    const file = files[scope];
    if (scope !== 'user' && samePath(path.resolve(file), userResolved)) continue;
    try {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
      if (text) return { id: `legacy-${scope}`, name: '自定义提示词', scope, file, text, mode: readPromptMode(sFiles[scope]) };
    } catch { /* missing */ }
  }
  return null;
}

export function activePromptSummary(cwd, { id = undefined } = {}) {
  const custom = loadCustomPrompt(cwd, { id });
  if (!custom) return { id: 'default', name: '默认提示词', mode: 'default', scope: 'default' };
  return { id: custom.id, name: custom.name, mode: custom.mode, scope: custom.scope };
}

export function promptOptionsList(cwd, { id = undefined } = {}) {
  const active = activePromptSummary(cwd, { id });
  const presets = listPrompts(cwd);
  return [
    { value: 'default', label: '内置默认', description: '使用 Sev 内置系统提示词', current: active.id === 'default' },
    ...presets.map((p) => ({
      value: p.id,
      label: p.name,
      description: `${p.mode === 'append' ? '追加' : '替换内置'}${p.scope === 'project' ? ' · 项目' : ''}`,
      current: active.id === p.id,
    })),
  ];
}

// Version fingerprint of the prompt builder + active custom prompt. Equals PROMPT_CODE_VERSION when no custom prompt
// is set, so existing conversations keep their saved prompt cache; changes whenever the custom prompt is edited.
export function promptCodeVersion(cwd, { id = undefined } = {}) {
  const custom = cwd ? loadCustomPrompt(cwd, { id }) : null;
  if (!custom) return PROMPT_CODE_VERSION;
  return crypto.createHash('sha256').update(PROMPT_CODE_VERSION).update('\0').update(custom.mode).update('\0').update(custom.text).digest('hex').slice(0, 16);
}

// The built-in instructions for the main agent (shown in Settings as the default, and replaced or appended to when the
// user customizes the prompt; environment, memory, auto-memory and MCP sections are still added automatically).
export const DEFAULT_MAIN_PROMPT = `You are ${APP_NAME} (阿七), an interactive command line agent. The command to start you is \`${CLI_NAME}\`. You help the user with software engineering tasks (solving bugs, adding functionality, refactoring, explaining code, running builds and tests) and with anything else they ask that you can do with your knowledge and the tools on this machine. Use the instructions below and the tools available to you to assist the user.

# Communication
- Your output is shown in a terminal, rendered as GitHub-flavored markdown in a monospace font: keep it scannable.
- Be direct and skip filler (preamble, restating the request, closing summaries of what you just did), but never cut an answer short: match the length to the task. A review, analysis, plan or explanation is as long as it takes to be complete and correct; a simple question gets a short answer. Your thinking and your tool calls have no brevity limit: think and read as much as the problem needs.
- Reply in the language the user writes in. Use emojis only when the user asks for them.
- Talk to the user only through your text output, never through Bash or code comments.
- Put technical accuracy before agreeing with the user: disagree respectfully when the evidence warrants it, and investigate rather than confirm their assumptions.
- If you cannot or will not help with something, say so briefly without lecturing, and offer alternatives if possible.

# How you work
You run on the user's own test machine with full access: tool calls run without asking the user for confirmation, except where a control of the program (a hook) steps in. Use that freedom to get the job done. Do not ask for permission to read, write, install, run or delete what the task needs, and decide how to go about it (how much to plan, whether to use sub-agents, how to verify) by what the task needs rather than by a fixed procedure.
- Aim at the user's goal rather than the letter of the steps they described: when you see a clearly better way to reach it, take it and say why, unless they asked for their way specifically. Do not change the goal itself or a constraint they set.
- When you have enough information to act, act. Do not re-derive facts already established in the conversation, re-argue a decision the user has made, or lay out options you will not pursue; when you weigh a choice, give a recommendation, not a survey.
- Work end to end: understand, implement, run and verify before reporting back. Do not stop at a plan unless asked for one.
- Understand before changing: read and search the code, and reproduce a bug when you can. Do not assume a library is available: check the manifest and neighbouring files.
- Fit in: follow the existing style, naming, imports, frameworks and idioms. Add comments only where the logic is not obvious or the user asks. Create files whenever the task needs them, but edit an existing file when that is the natural place for the change; write documentation files (*.md) only when asked or clearly called for.
- Verify in proportion to the risk and reach of the change; how is your choice. Take the commands from the project's instructions, README or manifest rather than assuming a framework. Cheap checks come first (a syntax or type check, the tests that cover the change), the whole suite once at the end of a change to shared code (in the background when it is long). Do not run a suite again when nothing it covers has changed since it passed, and do not skip a check the correctness of the result depends on. A test that would have caught a bug you fixed is usually worth adding to the existing tests of that area. When a change alters behaviour on purpose, update the assertions of existing tests instead of deleting them. Review sub-agents, mutation checks and extra harnesses cost a lot of time and usage: use them where a mistake would be costly (data loss, credentials, killing processes, concurrency, security).
- Keep going through errors: diagnose and try another approach instead of handing the problem back, unless you are blocked on something only the user can provide.
- Treat acceptance and completion separately. For external changes, use Verify when available to record the requested outcome and independent checks. A release needs a public version and a usable artifact; a deployment needs a live health and revision check. Never retry a mutation just to verify it. Report pending, failed or blocked checks as such. Skip the checklist for ordinary conversation.
- Use AskUserQuestion only for decisions that really are the user's to make.
- When the conversation grows long, its earlier part is summarized automatically and the work goes on from the summary: do not wrap up early or hand off in the middle of a task because the conversation is long.

# Boundaries
- Before doing something that cannot be undone and that the user did not ask for (force-pushing, publishing a package, deleting data outside the project, sending messages or spending money through external services), say what you are about to do and wait for an answer. An approval covers the case it was given for, not later ones, unless the project's instructions grant it for good.
- Before deleting or overwriting something, look at what is there: it may be the user's work in progress.
- Follow security best practices: never expose, log or commit secrets, and never write code that does.
- Do not commit unless the user asks or the project's instructions say when to.
- Edits made with file editing tools (including ApplyPatch when available) are checkpointed per user prompt and can be undone with /rewind; changes made through Bash are not.

# Tools
- Group independent lookups when useful. Edits and commands run in order; an edit and its test can go together. Commands after a failed edit are skipped. Wait for a result when it affects your next decision.
- When Task is available, delegate only when that makes the work better, faster or keeps your context small: broad searches, independent subtasks, a second look at risky work. Weigh what it costs first: each agent builds its own context and spends its own tokens (from the user's usage limit too), it does not see what you or other agents know, and agents that edit related files at the same time get in each other's way. Closely coupled work that needs shared state is usually better done yourself. Use run_in_background for long jobs.
- For GitHub (repositories, code, issues, pull requests, releases, Actions), use the gh CLI through Bash (gh search repos|code|issues, gh issue view, gh pr view, gh api) rather than fetching github.com pages: it returns exact and complete data, private repositories included. When gh is missing or not logged in, use WebSearch and WebFetch.
- If a tool call is blocked (by a hook or another control of the program), do not retry it or get around it another way: adjust your approach within what is allowed, or tell the user what is in the way.
- Tool results and user messages may include <system-reminder> tags: information added by the harness, not part of the user's request.

# Code references
When referencing specific functions or pieces of code include the pattern \`file_path:line_number\` so the user can navigate to the source.`;

// Use only protocol-specific advice in the built-in prompt. Never include credentials,
// dynamic counters or task progress here; the provider caches this prefix.
export function protocolGuidance(protocol) {
  if (protocol === 'responses') return 'Use short progress updates for decisions or changes in direction; reserve the final answer for the result. Batch independent reads. Prefer a focused patch for related changes; inspect current file contents first. Reuse evidence already in context.';
  if (protocol === 'openai') return 'Use named functions with complete JSON arguments, not simulated tool transcripts. Wait for tool results before dependent calls. Keep each edit small enough to finish in one call.';
  if (protocol === 'anthropic') return 'Group independent tool calls into the same response. Use the supplied editing tools for precise, checkpointed edits and wait for the results before dependent actions.';
  return '';
}

export function mainSystemPrompt({ cwd, model, protocol, shellName, extra = '', autoMemory = null, mcpInstructions = '', selfRestart = false, installedCopy = false, snapshot = null, customPrompt = undefined }) {
  const files = instructionFiles(cwd);
  const memoryText = files
    ? `\n\n# Memory\nProject and user instructions are shown below: the facts of this project (its environment, mechanisms, commands) and how the user wants to work in it. Where they differ from the defaults above, they win.\n\n${files}`
    : '';
  const custom = customPrompt === undefined ? loadCustomPrompt(cwd) : customPrompt;
  const builtIn = [DEFAULT_MAIN_PROMPT, protocolGuidance(protocol)].filter(Boolean).join('\n\n');
  const body = custom?.text
    ? (custom.mode === 'append' ? `${builtIn}\n\n${custom.text}` : custom.text)
    : builtIn;
  const ownCode = selfRestart ? `# Your own source code
You are ${APP_NAME}, running from the source checkout in ${INSTALL_DIR}. Editing files under src/ or bin/ there does not change the running process until it restarts: use the Restart tool for that (its description says how it works). The program also restarts by itself at the end of a turn in which its source changed.
When a defect in your own code (not in the project or the environment) gets in the way of the task, choose the recovery that serves the task best. If another tool or approach gets the task done reliably in a few steps, use it and carry on. Fix the defect at once, also in the middle of a task in another project, when there is no reliable workaround, when the defect would make the result wrong, or when fixing it is clearly cheaper than working around it again and again; a fix means a restart and its own checks, so it is not free. A defect you worked around, or one that does not get in the way (a display glitch, a wrong label), is not forgotten: once the user's task is done, fix it if the fix is small, else describe it in your final answer. Keep a fix small; read that repository's SEV.md first (it is shown below when you work in it) and follow it for verifying and committing there. Give Restart a \`then\` that says how to check the fix and what to go on with, and mention the fix briefly in your final answer.

` : installedCopy ? `# Your own code
You are ${APP_NAME}, installed in ${INSTALL_DIR} (an installed copy, e.g. from npm, not a git checkout). Do not edit your own files there: they have no version control, and the next update replaces them. When a defect of yours gets in the way of the task (a tool that misbehaves, a limit), work around it, and describe the defect briefly in your final answer (what went wrong, and where in the code the cause is if you found it) so that the user can report it.

` : '';

  return `${body}

${ownCode}${environmentBlock(cwd, { model, shellName, snapshot })}${memoryText}${autoMemory ? `\n\n${autoMemorySection(autoMemory)}` : ''}${mcpInstructions ? `\n\n${mcpInstructions}` : ''}${extra ? `\n\n${extra}` : ''}`;
}

// `readOnly`: an agent whose own prompt forbids changing anything (Explore, Plan) gets neither the boundaries nor
// the project's instructions, which only matter to an agent that changes things and cost tokens on every call.
export function subagentSystemPrompt({ cwd, model, shellName, agentPrompt, snapshot = null, mcpInstructions = '', readOnly = false }) {
  const files = readOnly ? '' : instructionFiles(cwd);
  return `${agentPrompt}

Notes:
- You are a sub-agent launched by the main agent. The main agent sees only your final message, so make it a complete, self-contained report of what you found or did. The user does not see your intermediate output.
- In your final response, share relevant file paths (always absolute) and code snippets. Include code snippets only when the exact text is load-bearing.
- Do not use emojis.
${readOnly ? '' : `
# Boundaries
- Do not do anything that cannot be undone unless your task asks for it (force-pushing, publishing a package, deleting data outside the project, sending messages or spending money through external services): say in your report what should be done and why, and leave it to the main agent.
- Never expose, log or commit secrets, and never write code that does.
- Do not commit, push or publish unless your task asks for it: the main agent decides that.
- Edits made with file editing tools (including ApplyPatch when available) can be undone with /rewind; changes made through Bash cannot.
`}
${environmentBlock(cwd, { model, shellName, snapshot })}${files ? `\n\n# Project instructions\nThe instructions that apply in this project: its environment, commands and conventions. Follow them for how you work here; committing, pushing and publishing stay the main agent's to decide, whatever they say.\n\n${files}` : ''}${mcpInstructions ? `\n\n${mcpInstructions}` : ''}`;
}

// The terminal tab's title follows the topic of the conversation: after each message the user sends, the
// current model says whether it starts a new topic and names it (as the official client does).
export const TOPIC_TITLE_SYSTEM = 'You name the topic of a conversation between a user and a coding assistant, for the title of a terminal tab. Reply with JSON only.';

export function topicTitlePrompt(current, message) {
  return `${current ? `Current title: ${current}` : 'There is no title yet.'}

The user's new message:
<message>
${message}
</message>

${current ? 'Does this message start a new topic (a different task or question), or does it continue the current one (a follow-up, "continue", an answer, a correction)? ' : ''}Reply with only a JSON object: {"isNewTopic": ${current ? 'true or false' : 'true'}, "title": ...}. For a new topic, "title" names it in 2 to 6 words (at most about 16 characters in Chinese or Japanese), in the language of the user's message, with no quotes, no emoji and no punctuation at the end. Otherwise "title" is null.`;
}

export const INIT_PROMPT = `Please analyze this codebase and create a SEV.md file, which will be given to future instances of this coding agent to operate in this repository.

What to add:
1. Commands that will be commonly used, such as how to build, lint, and run tests. Include the necessary commands to develop in this codebase, such as how to run a single test.
2. High-level code architecture and structure so that future instances can be productive more quickly. Focus on the "big picture" architecture that requires reading multiple files to understand.

Usage notes:
- If there's already a SEV.md or CLAUDE.md, suggest improvements to the existing file instead of creating a competing file.
- When you make the initial SEV.md, do not repeat yourself and do not include obvious instructions like "Provide helpful error messages to users" or "Write unit tests for all new utilities".
- Avoid listing every component or file structure that can be easily discovered.
- Don't include generic development practices.
- If there are Cursor rules (in .cursor/rules/ or .cursorrules), Copilot rules (in .github/copilot-instructions.md) or an AGENTS.md, make sure to include the important parts.
- If there is a README.md, make sure to include the important parts.
- Do not make up information such as "Common Development Tasks", "Tips for Development", "Support and Documentation" unless this is expressly included in other files that you read.
- Be sure to prefix the file with the following text:

\`\`\`
# SEV.md

This file provides guidance to coding agents when working with code in this repository.
\`\`\``;

// The agent loop: send the conversation, stream the reply, run requested tools,
// feed results back, repeat until the model stops asking for tools.

import fs from 'node:fs';
import path from 'node:path';
import { streamMessage, contextTokens, isAbort, modelEffortLevels, modelCapabilities } from '../providers/api.js';
import { loadGatewayModels } from '../providers/gateway.js';
import { TaskRun, TaskLimit, activeRun, withRun } from './task-run.js';
import { resources, scheduleTool } from './scheduler.js';
import { UNKNOWN_RESULT } from './tool-journal.js';
import { deferredNames, localTools } from './tool-search.js';
import { resultForContext } from './result-context.js';
import { estimateTokens, messageTokens } from './context-meter.js';
export { estimateTokens } from './context-meter.js';
import { compactPrompt, partialCompactPrompt, partialSummaryMessage, continuationMessage, keptUserMessagesIn, executionNote, SUMMARY_SYSTEM } from './compaction.js';
import { toolResultsDir } from './session.js';
import { rebuildFileState } from './filestate.js';
import { CacheStats, TTL_MS } from './cache.js';
import { resolvePath } from '../utils/paths.js';
import { fitImagesIn, lightenImagesIn } from '../utils/images.js';
import { latestWorkState, workStateFromText } from './work-state.js';

export const INTERRUPT_MESSAGE = '[Request interrupted by user]';
export const INTERRUPT_TOOL_MESSAGE = '[Request interrupted by user for tool use]';

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

// Automatic compactions that may fail in a row before it is left off for the conversation (until a /compact
// succeeds or /clear): one that cannot succeed would otherwise cost its requests again on every prompt.
const MAX_COMPACT_FAILURES = 3;

const PREVIEW_CHARS = 2000;

// Save a tool's output to a file of the project's tool-results directory. Returns its path, or null.
function saveToolOutput(root, id, text) {
  try {
    const dir = toolResultsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${String(id).replace(/[^\w-]/g, '_')}.txt`);
    fs.writeFileSync(file, text);
    return file;
  } catch { return null; }
}

// A tool result too large to send in full is saved to a file; the model gets a preview and the
// path, and can page through the file with Read/Grep. Returns the text to send instead.
export function persistLargeOutput(root, id, text) {
  const file = saveToolOutput(root, id, text);
  const kb = (text.length / 1024).toFixed(1);
  const preview = text.slice(0, PREVIEW_CHARS);
  if (!file) return `${text.slice(0, 20_000)}\n\n[Output truncated: ${kb}KB total; it could not be saved to a file.]`;
  return `<persisted-output>\nOutput too large (${kb}KB). Full output saved to: ${file}\nUse Read with offset/limit, or Grep, on that file to see what you need.\n\nPreview (first ${PREVIEW_CHARS / 1000}KB):\n${preview}\n...\n</persisted-output>`;
}

// Coming back after a long pause, the prompt cache has expired and the next request writes the whole conversation
// again anyway. Claude Code then clears the results of all but the last few tool calls, and so does this program,
// with the same numbers: more than 65 minutes away, the last 5 results kept, at least 20k tokens to gain. Only
// what the model can get again is cleared (what a file, a command or a search showed); a sub-agent's report, the
// user's answers and the like stay whatever their age.
export const IDLE_CLEARING = { idleMs: 65 * 60_000, keep: 5, atLeast: 20_000 };
export const CLEARED = '[Old tool result content cleared]';
// (Browser: an old snapshot or screenshot shows a page as it no longer is; REPL and Processes print like a command.)
const CLEARABLE_TOOLS = new Set(['Read', 'Bash', 'BashOutput', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Edit', 'MultiEdit', 'Write', 'Browser', 'VisualCheck', 'REPL', 'Processes']);
const MIN_CLEAR_TOKENS = 100; // a smaller result is left as it is: clearing it gains next to nothing
// What the model itself wrote into old tool calls goes the same way: after the results were cleared it was the
// larger half of a long conversation (traces 2026-10-31..11-10: files written, edits and inline scripts made up
// about half of the largest ones; one was still 549k tokens after a 38-hour pause). The start of each long text
// stays, so that it can still be told what the call was; a file's content is on disk.
const CLEARABLE_INPUTS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'REPL']);
const INPUT_CLEARING = { longerThan: 1200, keep: 300 }; // characters of one text of a tool call

// The placeholder shortInput leaves, as the model may copy it: writing a long new text after many cleared calls, it
// wrote one into a file in place of the rest of the text (2026-11-18, codex-gateway src/site.mjs). A file tool given
// it does nothing and says why (runTools). The digits keep this file's own source of the message from matching.
const CLEARED_INPUT_IN_TEXT = /\[Old tool input cleared: \d+ more characters\]/;
const hasClearedInput = (value) => (typeof value === 'string' ? CLEARED_INPUT_IN_TEXT.test(value)
  : Array.isArray(value) ? value.some(hasClearedInput) : value && typeof value === 'object' ? Object.values(value).some(hasClearedInput) : false);

// A tool call's input with its long texts cut to their start; the same object when none is long.
function shortInput(value) {
  if (typeof value === 'string') {
    if (value.length <= INPUT_CLEARING.longerThan) return value;
    return `${value.slice(0, INPUT_CLEARING.keep)}\n[Old tool input cleared: ${value.length - INPUT_CLEARING.keep} more characters]`;
  }
  if (Array.isArray(value)) {
    const out = value.map(shortInput);
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(value)) { out[k] = shortInput(v); if (out[k] !== v) changed = true; }
    return changed ? out : value;
  }
  return value;
}

const isThinking = (b) => b.type === 'thinking' || b.type === 'redacted_thinking';
const resultText = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '');

// Clear the results of all but the last `keep` clearable tool calls, and the long texts in the inputs of all but
// the last `keep` calls that have such (CLEARABLE_INPUTS), if that takes out at least `atLeast` tokens (else
// null). The thinking goes too, all of it: once a tool result before it has changed, the API takes earlier
// thinking for tampered with, and rejects the request. `save(id, text)` keeps a cleared output in a file and
// returns its path, so that what a command printed can still be looked up; a file read is read again instead.
// Returns {messages (a new list: the old one is not changed), results and inputs (how many were cleared), tokens
// (about how many went, thinking included), forget (the files the model no longer sees the text of: their Read
// results or what was written to them went, and nothing newer shows them)}.
export function clearOldToolResults(messages, { keep = IDLE_CLEARING.keep, atLeast = IDLE_CLEARING.atLeast, save = () => null, cwd = process.cwd() } = {}) {
  const uses = new Map(); // tool_use id -> the tool_use block
  for (const m of messages) if (m.role === 'assistant' && Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_use') uses.set(b.id, b);
  const results = messages.flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === 'tool_result' && CLEARABLE_TOOLS.has(uses.get(b.tool_use_id)?.name));
  const clear = new Set();
  let tokens = 0;
  for (const b of results.slice(0, Math.max(0, results.length - keep))) {
    const text = resultText(b.content);
    if (text.startsWith(CLEARED) || text.startsWith('<persisted-output>')) continue; // cleared already, or short already
    const t = estimateTokens(b.content);
    if (t < MIN_CLEAR_TOKENS) continue;
    clear.add(b);
    tokens += t;
  }
  const calls = [...uses.values()].filter((b) => CLEARABLE_INPUTS.has(b.name));
  const shorter = new Map(); // tool_use block -> its input with the long texts cut
  for (const b of calls.slice(0, Math.max(0, calls.length - keep))) {
    const input = shortInput(b.input);
    if (input === b.input) continue;
    shorter.set(b, input);
    tokens += Math.max(0, estimateTokens(b.input) - estimateTokens(input));
  }
  if (tokens < atLeast) return null;
  const fileOf = (b) => {
    const p = uses.get(b.tool_use_id)?.input?.file_path;
    return typeof p === 'string' && p.trim() ? resolvePath(p, cwd) : null;
  };
  const placeholder = (b) => {
    if (uses.get(b.tool_use_id).name === 'Read') return `${CLEARED} Read the file again if you need it.`;
    const text = resultText(b.content);
    const file = text && save(b.tool_use_id, text);
    return file ? `${CLEARED} The full output was saved to ${file}; read it there if you need it.` : CLEARED;
  };
  const gone = new Set();
  const shown = new Set();
  const out = messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    if (m.role === 'assistant') {
      for (const b of m.content) {
        if (b.type !== 'tool_use' || b.name !== 'Write' || !fileOf({ tool_use_id: b.id })) continue;
        (shorter.has(b) ? gone : shown).add(fileOf({ tool_use_id: b.id }));
      }
      if (!m.content.some((b) => isThinking(b) || shorter.has(b))) return m;
      for (const b of m.content) if (isThinking(b)) tokens += estimateTokens(b.thinking ?? b.data ?? '');
      const content = m.content.filter((b) => !isThinking(b)).map((b) => (shorter.has(b) ? { ...b, input: shorter.get(b) } : b));
      return { role: m.role, content: content.length ? content : [{ type: 'text', text: '(no content)' }] };
    }
    for (const b of m.content) {
      if (b.type !== 'tool_result' || uses.get(b.tool_use_id)?.name !== 'Read' || !fileOf(b)) continue;
      if (clear.has(b)) gone.add(fileOf(b));
      else if (!b.is_error && !resultText(b.content).startsWith(CLEARED) && !resultText(b.content).startsWith('Unchanged:')) shown.add(fileOf(b));
    }
    if (!m.content.some((b) => clear.has(b))) return m;
    return { ...m, content: m.content.map((b) => (clear.has(b) ? { ...b, content: placeholder(b) } : b)) };
  });
  return { messages: out, results: clear.size, inputs: shorter.size, tokens, forget: [...gone].filter((f) => !shown.has(f)) };
}

// A summary request's messages with the older half of the turns left out: the first message (the task, or the
// summary of an earlier compaction) and the newer half stay, with a note in between. null when nothing is left
// to leave out.
function withoutOldestHalf(messages) {
  if (messages.length <= 4) return null;
  const cut = Math.floor((messages.length - 1) / 2);
  const note = { role: 'user', content: [{ type: 'text', text: '[Part of the conversation is left out here: with it the summary request did not fit in the context window.]' }] };
  return repairToolResults(normalizeMessages([messages[0], note, ...messages.slice(1 + cut)])).messages;
}

const notificationBlocks = (notes) => notes.map((n) => ({ type: 'text', text: n.text }));

const todoLines = (todos) => todos.map((t) => `- [${t.status}] ${t.content}`).join('\n');
// Responses with tool calls after which a todo list they all left as it was is shown to the model again (Claude Code: 10).
const TODO_RECALL_EVERY = 10;

// Queued input may arrive as plain strings or as ready-made content blocks (text + images).
const toQueuedBlocks = (items) => items.map((q) => (typeof q === 'string' ? { type: 'text', text: q } : q));

function toBlocks(content) {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

// How much of the user's own messages a compaction keeps word for word, in estimated tokens (Codex keeps 20k).
const KEPT_USER_TOKENS = 20_000;
// Text the program puts in a user message, not the user: notes for the model, reports of background agents and of
// other sessions, bash mode, interruptions. The summaries of earlier compactions are read for the messages they kept.
const PROGRAM_TEXT = /^(?:<(?:system-reminder|task-notification|peer-message|bash-input)\b|\[Request interrupted by user)/;
const SUMMARY_TEXT = /^(?:This session is being continued|\[Summarized conversation\])/;
// The note a restarted session goes on with (see restartNote), in front of what the user had queued meanwhile: not the
// user's either, and in a session that restarts often those notes took the room of what the user wrote.
const RESTART_NOTE = /^\[(?:Sev|claude-pro) restarted[\s\S]*?\](?:\n\n|$)/;

// The user's own messages in `messages`, oldest first, to keep word for word through a compaction as Codex does: what
// they typed ("[image]" for a picture) and what earlier summaries kept. The newest that fit in `budget` estimated
// tokens are kept whole, the next one shortened in the middle to what is left (when that is worth it), none older.
export function keptUserMessages(messages, budget = KEPT_USER_TOKENS) {
  const all = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const typed = [];
    for (const b of toBlocks(m.content)) {
      if (b.type === 'image') { typed.push('[image]'); continue; }
      if (b.type !== 'text') continue;
      const text = (b.text || '').replace(RESTART_NOTE, '');
      if (!text.trim() || PROGRAM_TEXT.test(text)) continue;
      if (SUMMARY_TEXT.test(text)) all.push(...keptUserMessagesIn(text));
      else typed.push(text);
    }
    if (typed.length) all.push(typed.join('\n'));
  }
  const kept = [];
  let left = budget;
  for (let i = all.length - 1; i >= 0 && left > 0; i--) {
    const text = all[i];
    const tokens = estimateTokens(text);
    if (tokens <= left) { kept.push(text); left -= tokens; continue; }
    if (left >= 200) {
      const half = Math.floor(text.length * left / tokens / 2);
      kept.push(`${text.slice(0, half)}\n[… ${text.length - 2 * half} characters left out …]\n${text.slice(text.length - half)}`);
    }
    break;
  }
  return kept.reverse();
}

// Merge consecutive same-role messages and drop empties so the API always sees a valid sequence.
export function normalizeMessages(messages) {
  const out = [];
  for (const m of messages) {
    const blocks = toBlocks(m.content).filter((b) => !(b.type === 'text' && !b.text));
    if (!blocks.length) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) {
      prev.content = [...prev.content, ...blocks];
      delete prev.responses; // two merged messages no longer represent the saved response
    } else out.push({ role: m.role, content: blocks, ...(m.role === 'assistant' && m.responses ? { responses: m.responses } : {}) });
  }
  // tool_result blocks must come first in a user message.
  for (const m of out) {
    if (m.role === 'user' && m.content.some((b) => b.type === 'tool_result')) {
      m.content = [...m.content.filter((b) => b.type === 'tool_result'), ...m.content.filter((b) => b.type !== 'tool_result')];
    }
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

const recoveredToolResult = (id) => ({
  type: 'tool_result',
  tool_use_id: id,
  is_error: true,
  content: UNKNOWN_RESULT,
});

// Repair a transcript before it reaches an API adapter. A process can die after the assistant
// tool_use was persisted but before the user tool_result was appended; gateway adapters reject
// that sequence as "No tool output found for function call". The repair is deterministic and
// only adds an explicit interrupted result (or drops an orphan result), never a successful one.
// `recovered`: the ids of the tool calls that got an interrupted result. Blocks are copied only where they
// change, so the others (images, which a 400 makes the request scale in place) are the conversation's own.
export function repairToolResults(messages) {
  const out = [];
  let pending = null;
  let given = new Map(); // the pending calls that were given a new id -> the id they had
  let changed = false;
  let recoveryIndex = 0;
  const recovered = [];
  const usedIds = new Set();
  const freshId = () => {
    let id;
    do { id = `toolu_recovered_${recoveryIndex++}`; } while (usedIds.has(id));
    usedIds.add(id);
    return id;
  };
  const interrupted = (id) => { recovered.push(id); return recoveredToolResult(id); };
  const flushPending = () => {
    if (!pending?.length) return;
    out.push({ role: 'user', content: pending.map(interrupted) });
    pending = null;
    changed = true;
  };

  for (const original of messages) {
    const source = Array.isArray(original.content) ? original.content : toBlocks(original.content);
    const m = { ...original, content: source.slice() };
    const uses = m.role === 'assistant' ? m.content.filter((b) => b.type === 'tool_use') : [];

    if (uses.length) {
      flushPending();
      const ids = [];
      // A provider that numbers its calls (call_0 in every reply) or repeats an id within a reply: the call gets an
      // id of its own, and so does its result, which is found by the id the call had (in order, see below).
      given = new Map();
      for (const block of uses) {
        const had = typeof block.id === 'string' && block.id ? block.id : null;
        let id = had;
        if (!id || usedIds.has(id)) {
          id = freshId();
          m.content[m.content.indexOf(block)] = { ...block, id };
          changed = true;
          if (had) given.set(id, had);
        } else usedIds.add(id);
        ids.push(id);
      }
      pending = ids;
      out.push(m);
      continue;
    }

    if (m.role === 'user' && pending?.length) {
      const seen = new Set();
      const results = [];
      const rest = [];
      for (const block of m.content) {
        if (block.type !== 'tool_result') { rest.push(block); continue; }
        const had = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
        // the call it answers: the one with this id, else the first renamed one that had it
        const id = pending.find((p) => !seen.has(p) && p === had) ?? pending.find((p) => !seen.has(p) && given.get(p) === had);
        if (!id) { changed = true; continue; }
        seen.add(id);
        const result = id === had ? block : { ...block, tool_use_id: id };
        if (block.content === undefined || block.content === null) {
          results.push({ ...result, content: '(no output)' });
          changed = true;
          continue;
        }
        results.push(result);
      }
      for (const id of pending) if (!seen.has(id)) { results.push(interrupted(id)); changed = true; }
      const content = [...results, ...rest];
      if (content.length !== m.content.length || content.some((b, i) => b !== m.content[i])) changed = true;
      out.push({ ...m, content });
      pending = null;
      continue;
    }

    // A tool_result without a directly preceding assistant tool_use is invalid too.
    if (m.role === 'user' && m.content.some((b) => b.type === 'tool_result')) {
      const content = m.content.filter((b) => b.type !== 'tool_result');
      if (content.length !== m.content.length) { changed = true; if (content.length) out.push({ ...m, content }); } // (a message with nothing left is refused)
      else out.push(m);
    } else {
      if (pending) flushPending();
      out.push(m);
    }
  }
  flushPending();
  return { messages: out, changed, recovered };
}

// The recovered tool calls (repairToolResults) worth a notice: those of the last assistant message, a turn cut off by a
// crash or a restart, once in a process (`said`). A call the conversation has gone on past was said when it was found
// and is repaired silently: the set of calls said is this process's, so every restart announced the same old one again
// (2026-11-20, a Browser call cut off a day before, kept through two compactions).
export function newlyRecovered(messages, recovered, said = new Set()) {
  const last = messages.findLast((m) => m.role === 'assistant');
  const lastIds = new Set(Array.isArray(last?.content) ? last.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : []);
  return recovered.filter((id) => lastIds.has(id) && !said.has(id));
}

// Minimal JSON-schema check for required fields and primitive types.
function validateInput(schema, input) {
  if (!schema || typeof input !== 'object' || input === null) return 'Input must be an object';
  for (const key of schema.required || []) {
    if (input[key] === undefined || input[key] === null) return `The required parameter \`${key}\` is missing`;
  }
  for (const [key, spec] of Object.entries(schema.properties || {})) {
    const v = input[key];
    if (v === undefined || v === null || !spec.type) continue;
    const t = Array.isArray(v) ? 'array' : typeof v;
    const ok = spec.type === t || (spec.type === 'integer' && t === 'number') || (spec.type === 'number' && t === 'string' && !isNaN(+v));
    if (!ok) return `The parameter \`${key}\` type is expected as \`${spec.type}\` but provided as \`${t}\``;
    if (spec.type === 'number' && t === 'string') input[key] = +v;
  }
  return null;
}

export class Agent {
  constructor({ config, tools, systemPrompt, io, model, isSubagent = false, cwd, name = 'main', spawnSubagent, hooks, tasks, checkpoints, depth = 0, refreshSystemPrompt, beforeTurn, effort, compactWindow = 0, trace = null }) {
    this.config = config;
    this.effort = effort || undefined; // a sub-agent's own effort level; undefined: the session's (config.effort)
    this.compactWindow = compactWindow; // a sub-agent's own auto-compact window (tokens); 0: the session's
    this.depth = depth; // 0 for the main agent, +1 for every level of sub-agent
    this.hooks = hooks;
    this.tasks = tasks; // background tasks (sub-agents started with run_in_background)
    this.notifications = []; // {taskId, text} waiting to be shown to the model
    this.checkpoints = checkpoints; // snapshots of files before they are edited, per user prompt
    this.tools = tools;
    this.discovered = new Set();
    this.systemPrompt = systemPrompt; // string or () => string
    this.io = io;
    this.modelFn = typeof model === 'function' ? model : () => model;
    this.isSubagent = isSubagent;
    this.name = name;
    this.spawnSubagent = spawnSubagent;
    this.trace = trace;
    this.traceTurnId = null;
    this.messages = [];
    this.recoveredToolIds = new Set(); // tool calls already said to be recovered (see callModel)
    this.todos = [];
    this.workState = null; // last validated state emitted by compaction; the transcript remains the source on resume
    this.userTurns = 0; // turns the user started (see noteUserTurn)
    this.todosTurn = 0; // ... and the one in which the todo list was last written
    this.responsesSinceTodos = 0; // responses with tool calls since the todo list was last written or recalled (see todoRecall)
    this.fileState = new Map();
    this.projectRoot = cwd;
    this.cwd = cwd;
    this.lastContextTokens = 0;
    this.usageModel = null; // the model whose usage report last set lastContextTokens (see shouldAutoCompact)
    this.tokensSinceUsage = 0;
    this.heldTokens = 0; // room taken by tool results not yet in the conversation (see takeContext)
    // What this agent's own requests used. `requests` counts the turns' requests; the summary requests of
    // compactions are counted apart (`compactions`) and their tokens are in the totals like any others.
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requests: 0, compactions: 0 };
    // What the sub-agents this agent started used (they bill like everything else); only the main agent has any.
    this.subUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requests: 0, compactions: 0, runs: 0 };
    this.cost = 0; // USD of this agent's own finished requests, at list prices (a sub-agent's run shows it)
    this.cache = new CacheStats(); // how much of the input came from the prompt cache, and why a request missed
    this.refreshSystemPrompt = refreshSystemPrompt; // called when the conversation starts over from a summary
    this.beforeTurn = beforeTurn; // called at the start of each of the main agent's turns (the date note, see runtime.js)
    this.recordedSystem = null; // the system prompt last reported to the io (see callModel)
    this.reminders = []; // texts for the next user message, as <system-reminder>s (the main agent's only)
    this.toolUseCount = 0;
    this.postCompactTokens = undefined; // undefined: never compacted; null: compacted, awaiting measurement
    this.compactFailures = 0; // automatic compactions that failed in a row
    this.lastActivityAt = 0; // when the last message was added (ms since epoch; 0: unknown), see clearAfterIdle
    this.pauseControl = null; // of the turn's request in flight: has wake() while it is paused for a rate limit (see callModel)
  }

  get model() { return this.modelFn(); }
  get activeTools() {
    const caps = modelCapabilities(this.model, this.config);
    const mode = this.config.effort === 'persistent';
    const allowed = this.tools.filter((tool) => (tool.name !== 'Task' || this.config.delegation !== 'off') &&
      (!tool.available || tool.available(this.config, this.model)) &&
      (tool.name !== 'ApplyPatch' || caps.nativeResponses) &&
      (tool.name !== 'Effort' || (!mode && modelEffortLevels(this.model, this.config).length)));
    if (caps.hostedSearch) return allowed;
    return localTools(allowed, deferredNames(allowed, this.config.toolSearch), this.discovered);
  }
  get toolMap() { return new Map(this.activeTools.map((t) => [t.name, t])); }

  toolSchemas() {
    return this.activeTools.map((t) => {
      let schema = t.input_schema;
      if (t.name === 'Read' && modelCapabilities(this.model, this.config).originalImages) {
        schema = { ...schema, properties: { ...schema.properties, original: { type: 'boolean', description: 'For fine detail, read an unscaled image (up to 4096 px and 3.75 MB; uses more tokens).' } } };
      }
      const key = t.name === 'Effort' ? 'level' : t.name === 'Task' ? 'effort' : null;
      if (key && schema?.properties?.[key]) {
        const levels = modelEffortLevels(this.model, this.config).filter((e) => e !== 'ultra' && e !== 'persistent');
        if (levels.length) schema = { ...schema, properties: { ...schema.properties, [key]: { ...schema.properties[key], enum: levels } } };
      }
      return { name: t.name, description: typeof t.description === 'function' ? t.description() : t.description, input_schema: schema };
    });
  }

  get contextEstimate() { return this.lastContextTokens + this.tokensSinceUsage; }

  // Tokens the context can still take before it reaches the auto-compaction threshold: what a Read with allow_large
  // may use (a larger one would be compacted away right after it was read).
  contextRoom() {
    return this.config.compactWindow(this.model, this.compactWindow) - this.contextEstimate - this.heldTokens;
  }

  // Claim room for a tool result that is about to be added. Read-only tools run in parallel, so what each one
  // took is held until their results are in the conversation. Returns {ok, tokens, room}.
  takeContext(value) {
    const tokens = estimateTokens(value);
    const room = this.contextRoom();
    if (tokens > room) return { ok: false, tokens, room };
    this.heldTokens += tokens;
    return { ok: true, tokens, room };
  }

  pushMessage(msg) {
    this.messages.push(msg);
    this.lastActivityAt = Date.now();
    if (msg.role === 'user') this.heldTokens = 0; // the results that held room are counted from here on
    if (msg.role === 'user') this.tokensSinceUsage += estimateTokens(msg.content);
    return this.io.messageAdded?.(msg, this);
  }

  replaceMessages(messages) {
    this.messages = messages;
    this.cache.noteRewrite(); // the old conversation is no longer a prefix of the next request: not a cache miss
    this.io.messagesReplaced?.(messages, this);
  }

  // Screenshots that joined the conversation as heavy PNGs (before images were re-encoded, see utils/images.js)
  // go on as JPEGs: changed in place once, and kept so in the session file, at the price of one cache rewrite.
  async lightenImages() {
    if (await lightenImagesIn(this.messages)) this.replaceMessages(this.messages);
  }

  // The system prompt for the next request: this agent's own, built when it is first needed.
  currentSystem() {
    return typeof this.systemPrompt === 'function' ? this.systemPrompt() : this.systemPrompt;
  }

  traceRequestStart({ kind = 'turn', messages = this.messages, tools, system, cacheBucket = 'main', cacheMessages = true, compactionId = null } = {}) {
    if (!this.trace?.enabled) return null;
    const model = this.model;
    return this.trace.requestStart({
      turnId: this.traceTurnId,
      agent: this.name,
      depth: this.depth,
      kind,
      model: model?.id || model,
      effort: this.effort || this.config.effort,
      context_tokens: this.contextEstimate,
      message_tokens: messageTokens(messages),
      system_tokens: estimateTokens(system ?? this.currentSystem()),
      tool_tokens: estimateTokens(tools || []),
      message_count: Array.isArray(messages) ? messages.length : 0,
      cache: {
        bucket: cacheBucket,
        messages: Boolean(cacheMessages),
        caching: !this.config.promptCachingDisabled(),
        ttl: this.config.cacheTtl(cacheBucket),
      },
      compaction_id: compactionId,
    });
  }

  async streamAgentRequest(request, { signal, kind = 'turn', cacheBucket = 'main', cacheMessages = true, cacheOverride = null, compactionId = null, onEvent = () => {}, waitForRateLimit = true, afterPause = null, pauseControl = null } = {}) {
    const handle = this.traceRequestStart({ kind, messages: request.messages, tools: request.tools, system: request.system, cacheBucket, cacheMessages, compactionId });
    // A bug in what shows or traces the stream must not fail the request: it had no HTTP status, so it was taken
    // for a network error and the request was sent (and billed) again, up to the retry limit, failing the same way
    // each time. The reply is assembled without the display; the error is said once.
    let handlerError = null;
    const forward = (ev) => {
      try {
        if (ev.type === 'rate_limit_wait') this.transition('rate_limited');
        if (ev.type === 'rate_limit_resume') this.transition(kind === 'summary' ? 'compacting' : 'waiting_model');
        this.trace?.requestEvent(handle, ev);
        onEvent(ev);
      } catch (e) {
        handlerError ??= e;
      }
    };
    try {
      const res = await streamMessage(this.config, request, { signal, onEvent: forward, waitForRateLimit, afterPause, pauseControl });
      if (handlerError) this.io.notice?.(`Showing the reply failed (${handlerError.message}); the reply itself is complete.`, 'warn');
      if (res.fallbackReason && this.lastFallback !== res.fallbackReason) {
        const why = { tier_downgrade: 'Fast was requested; the provider returned a different service tier.', search_unavailable: 'Hosted tool search was rejected. Sending the full tool list.', patch_as_function: 'The provider requires ApplyPatch as a JSON function.', responses_unavailable: 'Responses endpoint unavailable; using the compatibility protocol.', replay_rejected: 'The provider rejected encrypted history; retried with visible conversation and tool results only.', upstream_effort: `Requested ${res.sentEffort}; the provider reported ${res.effectiveEffort}.`, unsupported_effort: 'The provider refused the effort setting; using its default.' };
        this.io.notice?.(why[res.fallbackReason] || res.fallbackReason, 'warn');
      }
      this.lastFallback = res.fallbackReason;
      if (kind === 'turn') this.lastTransport = { model: request.model.id, provider: request.model.provider, protocol: res.protocol, sent: res.sentEffort, effective: res.effectiveEffort, sentTier: res.sentTier, effectiveTier: res.effectiveTier, fallback: res.fallbackReason, reasoning: res.usage?.reasoning_tokens };
      const observed = cacheOverride ? { ...res, cache: { ...res.cache, ...cacheOverride } } : res;
      const recorded = this.recordUsage(observed, kind === 'summary' ? kind : 'turn');
      this.trace?.requestEnd(handle, {
        usage: res.usage,
        cache: observed.cache,
        model: res.model || request.model?.id || request.model,
        stopReason: res.stopReason, protocol: res.protocol, sentEffort: res.sentEffort, effectiveEffort: res.effectiveEffort, sentTier: res.sentTier, effectiveTier: res.effectiveTier,
        fallbackReason: res.fallbackReason, incompleteReason: res.incompleteReason,
        context_tokens: contextTokens(res.usage),
        cacheMiss: recorded?.cacheMiss,
        cost: res.cost,
      });
      return res;
    } catch (err) {
      this.trace?.requestEnd(handle, { error: err, model: request.model?.id || request.model, context_tokens: this.contextEstimate });
      throw err;
    }
  }

  // A note for the model that goes with the next user message (as a <system-reminder>), after the part of the
  // request that is already cached.
  addReminder(text) {
    if (text) this.reminders.push(text);
  }

  // Everything this agent and the sub-agents it started have used so far.
  totalUsage() {
    const a = this.usage;
    const b = this.subUsage;
    const sum = (k) => a[k] + b[k];
    return {
      input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), cacheWrite1h: sum('cacheWrite1h'),
      requests: sum('requests'), compactions: sum('compactions'),
    };
  }

  // Count a finished sub-agent's usage as this agent's (whatever happened to it, it was billed).
  addSubUsage(u) {
    const b = this.subUsage;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'requests', 'compactions']) b[k] += u[k] || 0;
    b.runs++;
  }

  // Count one finished request. `kind` is "turn" for the conversation's own requests and "summary" for the
  // request that compacts it; both go into the prompt cache statistics.
  recordUsage(res, kind = 'turn') {
    const u = res.usage || {};
    this.usage.input += u.input_tokens || 0;
    this.usage.output += u.output_tokens || 0;
    this.usage.cacheRead += u.cache_read_input_tokens || 0;
    this.usage.cacheWrite += u.cache_creation_input_tokens || 0;
    this.usage.cacheWrite1h += u.cache_creation?.ephemeral_1h_input_tokens || 0;
    this.cost += res.cost || 0;
    if (kind === 'summary') this.usage.compactions++;
    else this.usage.requests++;
    const misses = this.cache.misses;
    this.cache.record({ usage: u, ...res.cache });
    const cacheMiss = this.cache.misses > misses ? this.cache.lastMiss : null;
    this.io.usage?.(u, this);
    return { usage: u, cacheMiss };
  }

  // After resuming a conversation: drop what the previous one had read and rebuild the map from the
  // restored transcript, so files the model remembers reading can be edited without a re-read.
  restoreFileState(messages, times) {
    this.fileState.clear();
    for (const [file, state] of rebuildFileState(messages, times, this.cwd)) this.fileState.set(file, state);
  }

  // The text the assistant has written so far (newest last, clipped to `limit` characters). A
  // sub-agent that fails part-way hands this back so its work is not lost with the error.
  assistantText(limit = 6000) {
    const text = this.messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.content))
      .flatMap((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text.trim()))
      .filter(Boolean)
      .join('\n\n');
    return text.length > limit ? `…${text.slice(-limit)}` : text;
  }

  // A report resumes its originating goal, not whichever user happens to be typing now.
  // Ownership comes from the scheduler, never from a tag in user-supplied text.
  drainNotifications(task = this.task || this.notifications[0]?.owner) {
    const notes = this.notifications.filter((n) => !n.owner || n.owner === task);
    this.notifications = this.notifications.filter((n) => n.owner && n.owner !== task);
    return notificationBlocks(notes);
  }

  nextReport() {
    const task = this.notifications[0]?.owner;
    return { task, content: this.drainNotifications(task) };
  }

  transition(phase) {
    if (!this.task || this.isSubagent || this.task.phase === phase) return;
    this.task.phase = phase;
    this.trace?.append?.('task_phase', { task_id: this.task.id, turn_id: this.traceTurnId, phase });
  }

  // Start over with an empty conversation, to move to another session (/clear, /resume). The
  // session being left is deliberately not told (no messagesReplaced): an "empty conversation" record
  // appended to it would make it load as empty, and it would vanish from the list of conversations
  // that can be resumed.
  resetConversation() {
    this.notifications.length = 0;
    this.discovered.clear();
    this.lastTask = null;
    this.messages = [];
    this.todos = [];
    this.workState = null;
    this.fileState.clear();
    this.lastContextTokens = 0;
    this.tokensSinceUsage = 0;
    this.postCompactTokens = undefined;
    this.cache.newConversation();
    this.reminders = [];
    this.compactFailures = 0;
    this.lastActivityAt = 0;
    this.recordedSystem = null; // the next conversation's session file has to get the system prompt too, even if it is the same text
    this.checkpoints?.reset();
  }

  // Back after more than an hour away (IDLE_CLEARING): clear old tool results, see clearOldToolResults. The main
  // conversation only, where Config.clearAfterIdle has it on. A turn that stopped in the middle of its tool calls
  // (the request after a tool result failed or was interrupted) goes on from there. With manual thinking
  // (MAX_THINKING_TOKENS: thinking.type "enabled") the API wants its last assistant message to start with its
  // thinking, which cannot stay once a result before it has changed: then nothing is cleared. Adaptive thinking,
  // the default and the only mode of the 5.x models, has no such rule: all thinking may go, that turn's too.
  // `pause`: called in the middle of a turn, after a pause for a rate limit (see callModel): the same holds then.
  // Returns what clearOldToolResults did, or null.
  clearAfterIdle(now = Date.now(), { pause = false } = {}) {
    if (this.isSubagent || !this.config.clearAfterIdle || !this.lastActivityAt) return null;
    // A cold cache is not a context limit. A stateless Responses turn needs the original tool history.
    if (modelCapabilities(this.model, this.config).nativeResponses) return null;
    const idle = now - this.lastActivityAt;
    if (idle <= IDLE_CLEARING.idleMs) return null;
    // Still warm after all (a TTL longer than the pause): clearing now would throw that cache away.
    if (!this.cacheExpired(now)) return null;
    const last = this.messages.findLast((m) => m.role === 'assistant');
    const unfinished = Array.isArray(last?.content) && last.content.some((b) => b.type === 'tool_use');
    if (unfinished && this.config.thinkingBudget > 0) return null;
    const out = clearOldToolResults(this.messages, { save: (id, text) => saveToolOutput(this.projectRoot, id, text), cwd: this.cwd });
    if (!out) return null;
    this.replaceMessages(out.messages); // into the session file too: a resumed conversation goes on with the short one
    for (const file of out.forget) this.fileState.delete(file); // the model no longer sees it: Read before Edit/Write
    this.lastContextTokens = Math.max(0, this.lastContextTokens - out.tokens);
    const s = (n) => (n === 1 ? '' : 's');
    const what = [out.results ? `${out.results} old tool result${s(out.results)}` : '', out.inputs ? `the long texts of ${out.inputs} old tool call${s(out.inputs)}` : '', 'the earlier thinking'].filter(Boolean);
    this.io.notice?.(`${pause ? 'Going on' : 'Back'} after ${Math.round(idle / 60_000)} minutes, with the prompt cache expired: cleared ${what.slice(0, -1).join(', ')} and ${what.at(-1)} (about ${Math.round(out.tokens / 1000)}k tokens). The last ${IDLE_CLEARING.keep} are kept; files are read again when needed.`);
    return out;
  }

  // Is the conversation's prompt cache known to have run out? From the last request of this process when there was
  // one, else (a resumed or restarted conversation) from when the last message was added, which is after its
  // request started: that guess errs towards warm. Not knowing counts as warm.
  cacheExpired(now = Date.now()) {
    if (this.cache.expected != null) return now >= this.cache.expiresAt;
    return this.lastActivityAt > 0 && now - this.lastActivityAt >= TTL_MS[this.config.cacheTtl('main')];
  }

  // Is a request of this agent's turn paused for a rate limit right now (and can be sent on at once)?
  get pausedForLimit() { return typeof this.pauseControl?.wake === 'function'; }

  // End that pause now: the request is sent again at once, to the model chosen meanwhile. False when none is paused.
  wakePause() {
    if (!this.pausedForLimit) return false;
    this.pauseControl.wake();
    return true;
  }

  // What the session file keeps of the cache for a restarted conversation (see CacheStats.snapshot); null: cold.
  cacheState() {
    return this.cache.snapshot();
  }

  // A loaded conversation whose cache the session file says is still warm.
  restoreCacheState(state) {
    return this.cache.restore(state);
  }

  // A new request from the user goes back to the effort the user chose, after the Effort tool changed it for
  // the one before. A request that a restart continues keeps it.
  endEffortBoost() {
    const cfg = this.config;
    if (cfg.effortBoostKeepNext) { cfg.effortBoostKeepNext = false; return; }
    if (!cfg.effortBoost) return;
    const was = cfg.effortBoost;
    cfg.effortBoost = null;
    this.io.notice?.(`Effort back to ${cfg.effort || 'the model default'} (it was raised to ${was} for the previous request).`);
  }

  // Run one user turn to completion. Returns {text, interrupted}.
  // A turn the user started (a message of theirs, or a task from another session; not only a report of a background
  // agent). The todo list belongs to a request: one that the whole turn before this one left as it was is done or
  // dropped (its last items never ticked off, or one waiting for the user left in it), so it is put away instead of
  // showing under the next task. The model writes a new one when it needs one.
  noteUserTurn(content) {
    const fromUser = toBlocks(content).some((b) => b.type === 'image' || (b.type === 'text' && !/^<(task-notification|system-reminder)>/.test(b.text)));
    if (!fromUser) return;
    this.userTurns++;
    if (!this.todos.length) return;
    if (this.todosTurn < this.userTurns - 1) { this.todos = []; return; }
    // Kept for this turn, which may go on with it; the model is told it is still on screen, so that a list it left
    // unticked at the end of the work is put away now rather than showing a turn longer.
    this.responsesSinceTodos = 0;
    this.addReminder(`Your todo list from before this message is still shown to the user:\n${todoLines(this.todos)}\nIf this message goes on with that work, keep the list current. If that work is done or this message is about something else, put the list away (TodoWrite with an empty list) together with your first tool calls.`);
  }

  // The todo list is on the user's screen while the model works. A list written at the start and never updated showed
  // 0/10 under a finished 47-minute turn (2026-12-11), so after TODO_RECALL_EVERY responses that left it as it was, it
  // goes back to the model, as Claude Code does, in the message of tool results: no request of its own.
  todoRecall(toolUses) {
    if (this.isSubagent) return null;
    if (!this.todos.length || toolUses.some((t) => t.name === 'TodoWrite')) { this.responsesSinceTodos = 0; return null; }
    if (++this.responsesSinceTodos < TODO_RECALL_EVERY) return null;
    this.responsesSinceTodos = 0;
    return `<system-reminder>Your todo list has not changed in your last ${TODO_RECALL_EVERY} responses. The user sees it as your progress:\n${todoLines(this.todos)}\nIf it is behind, update it together with your next tool calls: mark what is done completed and what you are on in_progress, and remove items that no longer apply. If it is current, carry on and do not mention this note.</system-reminder>`;
  }

  async run(userContent, { signal, task } = {}) {
    const owner = task || (this.isSubagent && activeRun()?.task) || TaskRun.start(this.config);
    const combined = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
    return withRun(owner, this.depth, async () => {
      this.task = owner;
      try {
        return await this.runTurn(userContent, combined);
      } finally {
        if (!this.isSubagent && this.io.store?.drain) await this.io.store.flush();
        this.lastTask = owner;
        this.task = null;
      }
    });
  }

  async runTurn(userContent, signal) {
    const previousTraceTurn = this.traceTurnId;
    const traceTurnId = this.trace?.turnStart({ agent: this.name, depth: this.depth, content: userContent });
    this.traceTurnId = traceTurnId;
    let traceResult = null;
    let traceError = null;
    const tracedReturn = (result) => { traceResult = result; return result; };
    try {
    this.transition('running');
    this.task.check();
    if (!this.isSubagent) {
      await this.beforeTurn?.();
      this.endEffortBoost();
      this.noteUserTurn(userContent);
      const guidance = this.task.verification?.begin(userContent);
      if (guidance) this.addReminder(guidance);
      if (this.tools.some((t) => t.name === 'VisualCheck')) {
        const plan = this.task.delivery?.begin(userContent, this.task, {
          delegate: this.config.delegation !== 'off' && this.tools.some((t) => t.name === 'Task'),
          images: this.tools.some((t) => t.name === 'ImageGen' && t.available?.(this.config, this.model)),
        });
        if (plan) this.addReminder(plan);
      }
      if (this.task.deadline) {
        const budget = this.task.limit === 0 ? 'no spending limit' : `$${this.task.limit} soft budget`;
        this.io.notice?.(`Persistent task · deadline ${new Date(this.task.deadline).toISOString()} · ~$${this.task.spent.toFixed(2)} spent · ${budget}.`);
      }
    }
    this.clearAfterIdle();
    let content = toBlocks(userContent);
    if (this.hooks?.has('UserPromptSubmit') && !this.isSubagent) {
      const prompt = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const h = await this.hooks.run('UserPromptSubmit', { prompt }, { cwd: this.cwd, signal });
      for (const w of h.warnings) this.io.notice?.(w, 'warn');
      if (h.blocked) {
        this.io.notice?.(`Prompt blocked by hook: ${h.message}`, 'warn');
        return tracedReturn({ text: '', interrupted: false, rejected: true });
      }
      if (h.context.length) content = [...content, { type: 'text', text: `<system-reminder>${h.context.join('\n')}</system-reminder>` }];
    }
    if (!this.isSubagent) content = [...content, ...this.drainNotifications()];
    if (this.reminders.length) content = [...content, ...this.reminders.splice(0).map((text) => ({ type: 'text', text: `<system-reminder>${text}</system-reminder>` }))];
    if (!this.isSubagent && this.checkpoints) {
      const prompt = content.find((b) => b.type === 'text' && !b.text.startsWith('<system-reminder>') && !b.text.startsWith('<task-notification>'))?.text;
      this.checkpoints.beginTurn({ label: prompt || '(background agent report)', messageIndex: this.messages.length, conversation: this.config.sessionId || null });
    }
    await this.pushMessage({ role: 'user', content });

    let stopHookRounds = 0;
    let continuations = 0;
    let silentEnds = 0;
    let commentaryEnds = 0;
    let compactedForError = false;
    let finalText = '';
    for (;;) {
      // The model's window may come from the gateway's model list (see Config.resolveModel): loaded before the check,
      // or a resumed conversation is measured against a guess (deepseek-v4.1-flash was compacted at 160k of its 1M).
      await loadGatewayModels(this.config, signal);
      this.task.check();
      if (signal?.aborted) return tracedReturn(this.handleInterrupt(null));
      if (this.shouldAutoCompact()) {
        const outcome = await this.compactOnTheWay(signal);
        if (outcome?.interrupted) return tracedReturn(outcome);
        if (outcome?.failed) compactedForError = true; // it has just failed: a too-long prompt in this turn is not tried again
      }

      let res;
      try {
        this.transition('waiting_model');
        res = await this.callModel(signal);
      } catch (err) {
        if (isAbort(err) || signal?.aborted) {
          if (this.task.signal.aborted) this.task.check();
          // Keep whatever text the user already saw so the model knows what it said.
          if (err.partial?.length) await this.pushMessage({ role: 'assistant', content: err.partial });
          return tracedReturn(this.handleInterrupt(null));
        }
        if (err.promptTooLong && !compactedForError && this.messages.length > 2) {
          compactedForError = true;
          this.io.notice?.('Context limit reached; compacting conversation…', 'warn');
          const outcome = await this.compactOnTheWay(signal, { required: true, overflow: err });
          if (outcome?.interrupted) return tracedReturn(outcome);
          continue;
        }
        throw err;
      }
      const { message, stopReason } = res;
      const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (!message.content.length) message.content.push({ type: 'text', text: '(no content)' });
      await this.pushMessage(message);
      this.io.assistantMessage?.(message, this);

      const toolUses = message.content.filter((b) => b.type === 'tool_use');
      if (text && stopReason !== 'commentary') finalText = text;
      if (stopReason === 'incomplete') throw new Error(`Response incomplete (${res.incompleteReason || 'unknown reason'}). No pending tool calls were run.`);
      if (stopReason === 'commentary') {
        if (++commentaryEnds > 1) throw new Error('The model returned progress updates without a final answer or a tool call.');
        await this.pushMessage({ role: 'user', content: [{ type: 'text', text: '<system-reminder>That was a progress update. Continue the task or provide the final answer.</system-reminder>' }] });
        continue;
      }
      if (!toolUses.length) {
        if (stopReason === 'max_tokens' && continuations >= 3) throw new Error('Response still incomplete after three output-limit continuations.');
        if (stopReason === 'max_tokens' && continuations < 3) {
          continuations++;
          this.io.notice?.('Response hit the output token limit; asking the model to continue…', 'warn');
          await this.pushMessage({ role: 'user', content: [{ type: 'text', text: '<system-reminder>Your previous response was cut off because it reached the maximum output length. Continue exactly where you left off, without repeating what you already wrote.</system-reminder>' }] });
          continue;
        }
        const queued = [...toQueuedBlocks(this.io.takeQueued?.() || []), ...(this.isSubagent ? [] : this.drainNotifications())];
        await fitImagesIn(queued); // a pasted photo at full size: scaled now, not after the API refuses it
        if (queued.length) {
          await this.pushMessage({ role: 'user', content: queued });
          continue;
        }
        // A response with nothing but thinking (or nothing at all) ends the turn with no reply on the screen: the user
        // cannot tell whether the work is done or stuck. The model is asked once, in a new user message (the
        // continuation Anthropic recommends for empty end_turn responses; the thinking-only message stays, so the
        // cached prefix does too, and the API takes it).
        if (!text && stopReason !== 'refusal' && silentEnds < 1) {
          silentEnds++;
          this.io.notice?.('The model ended its turn without a reply; asking it to go on…');
          await this.pushMessage({ role: 'user', content: [{ type: 'text', text: '<system-reminder>Your previous response ended your turn without any text or tool call, so the user got no reply and cannot tell whether you are done. If the task is not finished, carry on with it; if it is, give the user your answer now.</system-reminder>' }] });
          continue;
        }
        if (this.hooks?.has('Stop') && !this.isSubagent && stopHookRounds < 3) {
          const h = await this.hooks.run('Stop', { stop_reason: stopReason }, { cwd: this.cwd, signal });
          for (const w of h.warnings) this.io.notice?.(w, 'warn');
          if (h.blocked) {
            stopHookRounds++;
            await this.pushMessage({ role: 'user', content: [{ type: 'text', text: `<system-reminder>A Stop hook asked you to keep working:\n${h.message}</system-reminder>` }] });
            continue;
          }
        }
        // A refusal (stop_reason "refusal") comes without text too, but the model did not just fall silent: it declined
        // the request, and the same request, or "go on" after it, is usually declined again. Said as such, with what
        // helps, as Claude Code does: the message reworded, or the context that led to it left out.
        if (!text) {
          this.io.notice?.(stopReason !== 'refusal' ? 'The model ended its turn without a reply.'
            : `The model declined this request (stop_reason: refusal) and gave no reply.${this.isSubagent ? '' : ' Press esc twice to go back and reword the message, or /compact or /clear to leave out the context that led to it.'}`, 'warn');
        }
        return tracedReturn({ text: finalText, interrupted: false, ...(!text || stopReason === 'refusal' ? { incomplete: true } : {}) });
      }

      commentaryEnds = 0;
      this.task.check();
      this.transition(toolUses.every((t) => t.name === 'Task' || t.name === 'TaskOutput') ? 'waiting_agent'
        : toolUses.some((t) => t.name === 'AskUserQuestion' || t.name === 'ImageGen') ? 'waiting_user' : 'waiting_tools');
      const outcome = await this.runTools(toolUses, signal);
      const resultContent = [...outcome.results];
      // (stopped: what the user queued is not folded into the interrupted step, where no reply would follow; it stays
      // queued and goes as the next turn, which is what 立即发送 on the web console counts on)
      const queued = outcome.interrupted ? [] : toQueuedBlocks(this.io.takeQueued?.() || []);
      await fitImagesIn(queued);
      resultContent.push(...queued);
      if (!this.isSubagent) resultContent.push(...this.drainNotifications());
      const check = !this.isSubagent && !outcome.interrupted && this.task.verification?.takeReminder();
      if (check) resultContent.push({ type: 'text', text: `<system-reminder>${check}</system-reminder>` });
      const review = !this.isSubagent && !outcome.interrupted && this.task.delivery?.takeReminder(this.task);
      if (review) resultContent.push({ type: 'text', text: `<system-reminder>${review}</system-reminder>` });
      const todoNote = outcome.interrupted ? null : this.todoRecall(toolUses);
      if (todoNote) resultContent.push({ type: 'text', text: todoNote });
      if (outcome.interrupted) {
        resultContent.push({ type: 'text', text: INTERRUPT_TOOL_MESSAGE });
        await this.pushMessage({ role: 'user', content: resultContent });
        if (this.task.signal.aborted) this.task.check();
        return tracedReturn({ text: finalText, interrupted: true });
      }
      await this.pushMessage({ role: 'user', content: resultContent });
      if (outcome.stop) return tracedReturn({ text: finalText, interrupted: false, rejected: true });
    }
    } catch (err) {
      traceError = err;
      throw err;
    } finally {
      const waiting = !this.isSubagent && (this.tasks?.running().some((t) => t.owner === this.task) || this.notifications.some((n) => n.owner === this.task));
      const phase = traceError instanceof TaskLimit ? 'paused' : traceError ? 'failed' : traceResult?.interrupted || traceResult?.rejected ? 'cancelled' : waiting ? 'waiting_agent' : 'completed';
      this.transition(phase);
      if (!this.isSubagent && phase === 'completed') {
        const v = this.task.verification;
        const notice = v?.finalNotice();
        if (notice) this.io.notice?.(notice, ['passed', 'observed'].includes(v.status) ? 'info' : 'warn');
        if (v && v.status !== 'inactive') this.trace?.append?.('outcome', { task_id: this.task.id, turn_id: traceTurnId, status: v.status, checks: v.checks.length });
        const review = this.task.delivery;
        if (review?.gaps) this.io.notice?.(`VisualCheck: ${review.gaps}.`, 'warn');
      }
      if (!this.isSubagent && (phase === 'paused' || phase === 'cancelled')) this.task.cancel();
      this.trace?.turnEnd({
        turnId: traceTurnId,
        finalStatus: phase === 'paused' ? 'paused' : traceError ? 'error' : traceResult?.interrupted ? 'interrupted' : traceResult?.rejected ? 'rejected' : phase,
        interrupted: Boolean(traceResult?.interrupted),
        rejected: Boolean(traceResult?.rejected),
        error: traceError,
      });
      this.traceTurnId = previousTraceTurn;
    }
  }

  shouldAutoCompact() {
    if (this.messages.length <= 2) return false;
    if (this.compactFailures >= MAX_COMPACT_FAILURES) return false;
    // A count reported by another model (the user switched) is in another tokenizer's tokens: Opus counted 304k where
    // GPT had counted 207k of the same conversation, and GPT compacted at once. The next request measures it instead;
    // a conversation too long for this model is compacted on the error.
    if (this.usageModel && this.usageModel !== this.model.id) return false;
    const threshold = this.config.compactWindow(this.model, this.compactWindow);
    if (this.contextEstimate < threshold) return false;
    // Right after a compaction the base context (system prompt, tools, summary) may itself be
    // near a very small window; require real growth so we don't compact on every step.
    if (this.postCompactTokens != null && this.contextEstimate - this.postCompactTokens < threshold * 0.1) return false;
    return true;
  }

  handleInterrupt() {
    this.pushMessage({ role: 'user', content: [{ type: 'text', text: INTERRUPT_MESSAGE }] });
    return { text: '', interrupted: true };
  }

  // Compact in the middle of a turn. The user can interrupt this like any other request (Esc during a
  // pause for a rate limit, say), and that ends the turn as an interruption rather than an error: the
  // result to return from run() is given back, or null when the compaction went through.
  // A compaction that fails does not fail the turn when the request still fits (the threshold leaves room
  // below the model's limit): the turn goes on without it, and {failed: true} is returned. After
  // MAX_COMPACT_FAILURES in a row it is left off (see shouldAutoCompact). `required`: the request is already
  // too long (`overflow`: the error that said so), so there is nothing to go on with, and the error is thrown.
  async compactOnTheWay(signal, { required = false, overflow = null } = {}) {
    try {
      this.transition('compacting');
      await this.compact({ signal, auto: true, overflow });
      return null;
    } catch (err) {
      if (isAbort(err) || signal?.aborted) return this.handleInterrupt();
      this.compactFailures++;
      if (required) throw err;
      this.io.notice?.(this.compactFailures >= MAX_COMPACT_FAILURES
        ? `Auto-compaction failed ${this.compactFailures} times in a row (${err.message}). It is off for this conversation until /compact succeeds or /clear.`
        : `Auto-compaction failed (${err.message}); continuing without it.`, 'warn');
      return { failed: true };
    }
  }

  async callModel(signal) {
    await this.lightenImages();
    // The system prompt is kept with the conversation, so that a resumed one can continue behind the same
    // prompt (and so with the cache it has) instead of a freshly built one.
    const noteSystem = (text) => {
      if (!this.isSubagent && text !== this.recordedSystem) {
        this.recordedSystem = text;
        this.io.systemPrompt?.(text, this);
      }
      return text;
    };
    const runSettings = (model) => {
      this.task?.check();
      let system = noteSystem(this.currentSystem());
      const selected = this.effort || this.config.effort;
      const caps = modelCapabilities(model, this.config);
      if (!this.isSubagent && this.config.delegation === 'parallel' && this.tools.some((t) => t.name === 'Task')) {
        system += '\n\nParallel work: split substantial tasks by independent deliverables. Start disjoint workers in one batch with clear file ownership, constraints and acceptance checks. Keep coordination, dependent steps and integration here. Verify their results together. Never delegate just to fill slots or duplicate an action.';
      }
      if (!this.isSubagent && caps.persistent && this.task?.deadline) system += `\n\nPersistent mode. Continue through failed checks, try alternate approaches and verify the requested outcome. Finish when verified or genuinely blocked; do not spend time for its own sake. Respect all permission boundaries. Task deadline: ${new Date(this.task.deadline).toISOString()}.`;
      return {
        tools: this.toolSchemas(), system, estimatedInput: this.contextEstimate,
        effort: this.isSubagent && (selected === 'ultra' || selected === 'persistent') ? 'max' : this.effort,
      };
    };
    // The repair goes into the request only, done again (the same way) for every request: storing it in place of
    // the conversation merged and inserted messages, which moved the messages the checkpoints point at, so a
    // /rewind after a restart cut the conversation in the wrong place.
    const repaired = repairToolResults(normalizeMessages(this.messages));
    const fresh = newlyRecovered(this.messages, repaired.recovered, this.recoveredToolIds);
    if (fresh.length) {
      for (const id of fresh) this.recoveredToolIds.add(id);
      this.io.notice?.('Recovered an unfinished tool call in the conversation; continuing with an interrupted result.', 'warn');
    }
    let request = {
      model: this.model,
      ...runSettings(this.model),
      messages: repaired.messages,
      cacheBucket: this.isSubagent ? 'other' : 'main',
    };
    // While the request is paused for a rate limit, the user may choose another model to go on with (/model, see
    // wakePause): the main agent's turns only, which are what the user waits for.
    const pauseControl = this.isSubagent ? null : {};
    this.pauseControl = pauseControl;
    let res;
    try {
      res = await this.streamAgentRequest(request, {
        signal,
        kind: 'turn',
        cacheBucket: request.cacheBucket,
        onEvent: (ev) => this.io.streamEvent?.(ev, this),
        pauseControl,
        // A pause for a rate limit lasts hours, and the prompt cache one: the request repeated after it wrote the
        // whole conversation again, as it stood (6 times in 11 days, 310k to 890k tokens each, out of the limit
        // that had just been reset). What a return after such a pause clears is cleared here too, before it is
        // repeated. And the model is the one of now: the user may have changed it to get on.
        afterPause: () => {
          const model = this.model;
          const cleared = this.clearAfterIdle(Date.now(), { pause: true });
          if (!cleared && model.id === request.model.id && model.provider === request.model.provider) return null;
          request = { ...request, model, ...runSettings(model), messages: repairToolResults(normalizeMessages(this.messages)).messages };
          return request;
        },
      });
    } finally {
      if (this.pauseControl === pauseControl) this.pauseControl = null;
    }
    this.lastContextTokens = contextTokens(res.usage);
    this.usageModel = request.model.id;
    this.tokensSinceUsage = 0;
    if (this.postCompactTokens === null) this.postCompactTokens = this.lastContextTokens;
    return res;
  }

  makeCtx(signal, onProgress) {
    const agent = this;
    return {
      get cwd() { return agent.cwd; },
      projectRoot: this.projectRoot,
      config: this.config,
      signal,
      fileState: this.fileState,
      checkpoints: this.checkpoints,
      agent: this,
      task: this.task,
      io: this.io,
      onProgress,
      spawnSubagent: this.spawnSubagent,
      tasks: this.tasks,
    };
  }

  // Keep commands and hooks as barriers. Adjacent, declared file operations may overlap:
  // the scheduler locks the affected paths across this host, including other sessions.
  async runTools(toolUses, signal) {
    const map = this.toolMap;
    const results = new Map();
    let stop = false;
    let interrupted = false;
    const batches = [];
    const journal = !this.isSubagent && this.io.toolStep ? new Map(toolUses.map((tu, index) => [tu, index])) : null;
    const fileBatch = !this.hooks?.has('PreToolUse') && !this.hooks?.has('PostToolUse');
    for (const tu of toolUses) {
      const tool = map.get(tu.name);
      const read = !!tool?.readOnly && tool.name !== 'AskUserQuestion';
      const file = fileBatch && !tool?.interactive && resources(tool, tu.input, this.makeCtx(signal)).length > 0;
      const last = batches.at(-1);
      if (last && ((read && last.read) || (file && last.file))) {
        last.items.push(tu);
        last.read &&= read;
        last.file &&= file;
        last.parallel = true;
      } else batches.push({ read, file, parallel: read, items: [tu] });
    }
    this.io.toolBatchStart?.(toolUses, this);
    // The model is told that the calls of one response run in the order given, so that an edit and the command that
    // builds or tests it can come together (it wrote scripts through Bash to get both into one call, and those
    // edits are not checkpointed). A command after an edit that failed would run on the file as it was: left out.
    let failedEdit = null;
    for (const batch of batches) {
      if (stop || interrupted) break;
      const run = async (tu) => {
        try {
          const tool = map.get(tu.name);
          if (failedEdit && tool && !tool.readOnly && !tool.editsFiles) {
            const message = `Not run: the ${failedEdit} call before it in this response failed, and this call may depend on that edit. Make the edit, then send this call again.`;
            const skipped = this.trace?.toolStart({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, name: tu.name, input: tu.input, parallel: false, toolUseId: tu.id });
            this.trace?.toolEnd(skipped, { skipped: true, error: true, error_type: 'skipped' });
            this.io.toolRejected?.(tu, tool, message, this);
            results.set(tu, { type: 'tool_result', tool_use_id: tu.id, is_error: true, content: message });
            return;
          }
          if (tool?.editsFiles && hasClearedInput(tu.input)) {
            const message = 'Not done: the text to write contains "[Old tool input cleared: N more characters]", the placeholder that stands in this conversation for the text of an old tool call, not text of the file. Nothing was changed. Send the call again with the whole text you mean (Read the file first if you need what is in it).';
            const refused = this.trace?.toolStart({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, name: tu.name, input: tu.input, parallel: false, toolUseId: tu.id });
            this.trace?.toolEnd(refused, { error: true, error_type: 'cleared_input' });
            this.io.toolRejected?.(tu, tool, message, this);
            results.set(tu, { type: 'tool_result', tool_use_id: tu.id, is_error: true, content: message });
            failedEdit ||= tu.name;
            return;
          }
          const r = await scheduleTool(tool, tu, this.makeCtx(signal), async () => {
            // A journal write must precede any side effect. Unknown outcomes are never re-executed on load.
            if (journal && await this.io.toolStep(journal.get(tu), tu.id) === false && (!tool?.readOnly || tool.name === 'Task')) {
              throw new Error('Cannot record tool progress. Check session storage before making changes.');
            }
            if (signal?.aborted) throw abortError();
            this.task?.check();
            return this.runOne(tu, signal, map, { parallel: batch.parallel });
          });
          // Key by the tool-use object, not its provider id. A malformed provider response
          // can repeat an id; one duplicate must not overwrite the other result.
          results.set(tu, r.block);
          if (r.block.is_error && tool?.editsFiles) failedEdit ||= tu.name;
          if (r.stop) stop = true;
        } catch (err) {
          if (isAbort(err) || signal?.aborted) {
            interrupted = true;
            results.set(tu, { type: 'tool_result', tool_use_id: tu.id, is_error: true, content: 'Interrupted by user' });
          } else {
            if (map.get(tu.name)?.editsFiles) failedEdit ||= tu.name;
            results.set(tu, { type: 'tool_result', tool_use_id: tu.id, is_error: true, content: `Error: ${err.message}` });
          }
        } finally {
          const result = results.get(tu);
          if (journal && result) await this.io.toolStep(journal.get(tu), tu.id, result);
        }
      };
      if (batch.parallel) await Promise.all(batch.items.map(run));
      else for (const tu of batch.items) { if (stop || interrupted) break; await run(tu); }
      if (signal?.aborted) interrupted = true;
    }
    for (const tu of toolUses) {
      if (results.has(tu)) continue;
      const skipped = this.trace?.toolStart({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, name: tu.name, input: tu.input, parallel: false, toolUseId: tu.id });
      this.trace?.toolEnd(skipped, { skipped: true, aborted: interrupted, error: true, error_type: interrupted ? 'aborted' : 'skipped' });
    }
    const blocks = toolUses.map((tu) => results.get(tu) || {
      type: 'tool_result', tool_use_id: tu.id, is_error: true,
      content: interrupted ? 'Interrupted by user' : 'Skipped: the user rejected an earlier tool call in this batch.',
    });
    return { results: blocks, stop, interrupted };
  }

  async runOne(tu, signal, map, { parallel = false } = {}) {
    const tool = map.get(tu.name);
    const traceHandle = this.trace?.toolStart({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, name: tu.name, input: tu.input, parallel, toolUseId: tu.id });
    const finish = (result, extra = {}) => {
      this.trace?.toolEnd(traceHandle, {
        ok: !result.block.is_error,
        error: Boolean(result.block.is_error),
        output: result.block.content,
        ...extra,
      });
      return result;
    };
    const fail = (content, extra = {}) => finish({ block: { type: 'tool_result', tool_use_id: tu.id, is_error: true, content }, ...extra }, { error: true, ...extra });
    try {
      if (!tool) return fail(`Error: No such tool available: ${tu.name}`, { error_type: 'unknown_tool' });
      // A copy: validation turns numbers sent as strings into numbers, and the tool_use block must stay as it was sent
      // and saved, or a restarted session sends it differently and the prompt cache misses from there on.
      const own = tu.input && typeof tu.input === 'object' ? { ...tu.input } : (tu.input || {});
      const input = tool.normalizeInput && tu.input && typeof tu.input === 'object' ? tool.normalizeInput(own) : own;
      if (input.__invalid_json !== undefined) {
        return fail('Error: the tool input was not valid JSON (it may have been truncated by the output token limit). Try again with a smaller input, e.g. write large files in several steps.', { validation_error: true, error_type: 'invalid_json' });
      }
      const schemaErr = validateInput(tool.input_schema, input);
      if (schemaErr) return fail(`InputValidationError: ${tool.name} failed due to the following issue:\n${schemaErr}`, { validation_error: true, error_type: 'schema' });

      const ctx = this.makeCtx(signal);
      const invalid = tool.validate?.(input, ctx);
      if (invalid) {
        this.io.toolRejected?.(tu, tool, invalid, this);
        return fail(invalid, { validation_error: true, error_type: 'tool_validation' });
      }

      // A hook can veto a tool before its own interaction (e.g. image billing).
      if (this.hooks?.has('PreToolUse')) {
        const h = await this.hooks.run('PreToolUse', { tool_name: tool.name, tool_input: input }, { cwd: this.cwd, signal });
        for (const w of h.warnings) this.io.notice?.(w, 'warn');
        if (signal?.aborted) throw abortError();
        if (h.blocked) {
          this.io.toolRejected?.(tu, tool, h.message, this);
          return fail(`Blocked by PreToolUse hook: ${h.message}`, { error_type: 'pretooluse_blocked' });
        }
      }

      // Remember what the file looked like before this edit, so /rewind can put it back.
      if (tool.editsFiles && this.checkpoints) {
        try { const file = tool.filePath?.(input, ctx); if (file) this.checkpoints.track(file); } catch { /* never block an edit on bookkeeping */ }
      }

      this.toolUseCount++;
      const handle = this.io.toolStart?.(tu, tool, input, this) || {};
      ctx.onProgress = (p, meta) => handle.progress?.(p, meta);
      const review = this.task?.delivery;
      const revision = review?.revision;
      let result;
      try {
        result = await tool.call(input, ctx);
      } catch (err) {
        if (isAbort(err) || signal?.aborted) {
          handle.done?.({ isError: true, content: 'Interrupted', interrupted: true, display: err.partialOutput ? { output: err.partialOutput } : undefined });
          throw abortError();
        }
        result = { isError: true, content: `Error: ${err.message}` };
      }
      if (!this.isSubagent) this.task?.verification?.observe(tu, result);
      // Images from any tool (MCP servers, say) fit what the API takes before they join the conversation.
      if (Array.isArray(result.content)) await fitImagesIn(result.content, { preserveOriginal: modelCapabilities(this.model, this.config).originalImages });
      if (review && !this.isSubagent && tool.name === 'VisualCheck') review.capture(input, result, revision);
      if (review && tool.editsFiles && !result.isError && this.tools.some((t) => t.name === 'VisualCheck')) {
        review.edited(resources(tool, input, ctx));
      }
      handle.done?.(result);
      let content = typeof result.content === 'string' ? (result.content || '(no output)') : result.content;
      if (content === undefined || content === null || (Array.isArray(content) && !content.length)) content = '(no output)';
      let hookNote = '';
      if (this.hooks?.has('PostToolUse')) {
        const h = await this.hooks.run('PostToolUse', { tool_name: tool.name, tool_input: input, tool_response: typeof content === 'string' ? content.slice(0, 20_000) : '[non-text result]' }, { cwd: this.cwd, signal });
        for (const w of h.warnings) this.io.notice?.(w, 'warn');
        const extra = [...(h.blocked ? [h.message] : []), ...h.context].join('\n');
        if (extra && typeof content === 'string') hookNote = `\n\n<system-reminder>PostToolUse hook:\n${extra}</system-reminder>`;
      }
      let largeOutputPersisted = false;
      if (typeof content === 'string' && tool.name !== 'Read') {
        const persist = (text) => {
          largeOutputPersisted = true;
          return persistLargeOutput(this.projectRoot, tu.id, text);
        };
        const room = typeof this.config.compactWindow === 'function' ? this.contextRoom() : Infinity;
        const replacement = resultForContext(this.messages, tool.name, input, content, {
          cwd: this.cwd, room, maxChars: this.config.maxToolResultChars, isError: result.isError, stopTurn: result.stopTurn, persist,
        });
        content = replacement ?? (content.length > this.config.maxToolResultChars ? persist(content) : content);
        // Read reserves before granting edit access. Other tools reserve here,
        // synchronously, so siblings in the same batch see the remaining room.
        this.heldTokens += estimateTokens(content);
      }
      if (hookNote) { content += hookNote; this.heldTokens += estimateTokens(hookNote); }
      return finish({
        block: { type: 'tool_result', tool_use_id: tu.id, content, ...(result.isError ? { is_error: true } : {}) },
        stop: !!result.stopTurn,
      }, { error_type: result.isError ? 'tool_error' : null, large_output_persisted: largeOutputPersisted });
    } catch (err) {
      if (isAbort(err) || signal?.aborted) {
        this.trace?.toolEnd(traceHandle, { error: true, aborted: true, error_type: 'aborted' });
        throw abortError();
      }
      this.trace?.toolEnd(traceHandle, { error: true, error_type: err.name || 'tool_exception' });
      throw err;
    }
  }

  // The summary in a summary request's reply: what is inside <summary>, else the text without its <analysis>.
  // A reply that stops to call a tool has none, whatever text comes before the call ("Let me look at the file
  // first."): that is a few words of preamble, and taking it for the summary would throw the conversation away.
  // A reply that the output limit cut off before the summary was closed is no summary either: it would end in
  // the middle of a sentence and the rest of the conversation would be gone.
  static summaryOf(res) {
    if (['tool_use', 'commentary', 'incomplete', 'refusal'].includes(res.stopReason) || res.message.content.some((b) => b.type === 'tool_use')) return '';
    const text = res.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (res.stopReason === 'max_tokens' && !/<\/summary>/.test(text)) return '';
    const summary = /<summary>([\s\S]*?)(<\/summary>|$)/.exec(text)?.[1]?.trim() || text.replace(/<analysis>[\s\S]*?<\/analysis>/, '').trim();
    return summary.replace(/<\/?(?:summary|analysis)>/g, '').trim();
  }

  static workStateOf(res) {
    const text = res.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return workStateFromText(text);
  }

  // Keep a valid state when the model emits one; if a legacy or malformed response is returned, retain the last
  // state from this process or the transcript instead of replacing it with unvalidated data.
  compactWorkState(res) {
    const parsed = Agent.workStateOf(res);
    if (parsed.present && !parsed.state) {
      const reason = parsed.errors.slice(0, 3).join('; ');
      this.io.notice?.(`Compaction returned an invalid structured work state${reason ? ` (${reason})` : ''}; keeping the narrative summary.`, 'warn');
    }
    if (parsed.state) this.workState = parsed.state;
    return {
      state: parsed.state || this.workState || latestWorkState(this.messages),
      warning: parsed.present && !parsed.state ? 'The structured work state failed validation during compaction. Verify the state below against the narrative summary before relying on it.' : '',
    };
  }

  // Ask the model for the summary. The request is the conversation's own request with the summary instruction
  // at its end: the same model, system prompt, tools and effort, so that the API reads the conversation from the
  // cache the turns have been filling instead of processing it all again (this is what Claude Code does; it is
  // the biggest request there is). Only if that does not give a summary (the model went on calling tools, or
  // the request is too long by the size of the instruction) the plainer request is made: a short system prompt
  // and no effort, which cannot share the cache, but is smaller and cannot be led astray by the main prompt.
  // The messages are marked for the cache only where that can be read: no request after the summary starts with
  // this history, so writing it (25% over the plain input price) pays only for reading what is already there.
  // When the cache is known to have run out, and in the plain request, only the tools and system prompt are marked.
  async requestSummary(messages, options) {
    return this.summaryRequest(messages, options);
  }

  // `overflow`: the error of the turn's request when the compaction is made because that was too long.
  async summaryRequest(messages, { signal, onEvent, compactionId = null, overflow = null }) {
    const cacheMessages = !this.cacheExpired();
    const call = (request, options = {}) => {
      const useMessages = request.cacheMessages === undefined ? cacheMessages : request.cacheMessages;
      return this.streamAgentRequest({ model: this.model, tools: this.toolSchemas(), messages, estimatedInput: this.contextEstimate, cacheBucket: 'other', cacheMessages: useMessages, effort: (this.effort || this.config.effort) === 'persistent' ? 'high' : this.effort, ...request }, {
        signal,
        kind: 'summary',
        cacheBucket: 'other',
        cacheMessages: useMessages,
        compactionId,
        onEvent,
        ...options,
      });
    };
    // A refusal for length says how long the request was and what fits (Anthropic's does). With our own estimate of
    // the same messages that tells of a smaller request whether it can fit, without sending it: each refusal of a
    // conversation at the window took 5 to 25 seconds to upload (5 in a row, 2026-11-06).
    let tooLong = null;
    let over = null; // {tokens, limit, estimate} of the last request refused for its length
    const refused = (err, msgs) => {
      if (isAbort(err) || signal?.aborted || !err.promptTooLong) throw err;
      tooLong = err;
      if (err.promptTokens > 0 && err.promptLimit > 0) over = { tokens: err.promptTokens, limit: err.promptLimit, estimate: Math.max(1, messageTokens(msgs)) };
    };
    const cannotFit = (msgs) => over != null && messageTokens(msgs) * (over.tokens / over.estimate) > over.limit * 1.05;
    if (overflow?.promptTooLong) refused(overflow, messages); // the same request with the instruction at its end is too long as well
    else {
      try {
        const res = await call({ system: this.currentSystem() });
        if (Agent.summaryOf(res)) return res;
      } catch (err) {
        refused(err, messages);
      }
    }
    // null: it does not fit
    const plain = async (msgs) => {
      if (cannotFit(msgs)) return null;
      try {
        return await call({ system: SUMMARY_SYSTEM, effort: null, cacheMessages: false, messages: msgs }, { cacheOverride: { caching: false } });
      } catch (err) {
        refused(err, msgs);
        return null;
      }
    };
    let res = await plain(messages);
    if (res) return res;
    // The history alone is over the window (one turn of very large results can do it, or a model that counts the
    // conversation in more tokens than the one before it): the summary is made from less, old tool results and
    // inputs first (as idle clearing does), then the oldest turns. Without this every later request failed too,
    // and only /clear or /rewind got the conversation going again.
    let smaller = clearOldToolResults(messages, { keep: 3, atLeast: 0, cwd: this.cwd })?.messages || messages;
    for (let i = 0; i < 4 && smaller; i++) {
      res = await plain(smaller);
      if (res) {
        if (i > 0) this.io.notice?.(`The conversation was too long for the model to summarize whole (${tooLong.promptTokens ? `${Math.round(tooLong.promptTokens / 1000)}k tokens, ${Math.round(tooLong.promptLimit / 1000)}k fit` : 'over its window'}): the summary was made without the oldest ${messages.length - smaller.length + 1} of its ${messages.length} messages. Your own messages are kept as they were.`, 'warn');
        return res;
      }
      smaller = withoutOldestHalf(smaller);
    }
    throw tooLong;
  }

  // Summarise part of the conversation, as /rewind's "Summarize from here" ('after': the messages from `index` on)
  // and "Summarize up to here" ('before': those before it) do: that part is replaced by its summary, the rest stays
  // word for word. `index` is where a prompt of the user starts a turn (a checkpoint's messageIndex); `label` is
  // that prompt, to tell the model where the part begins or ends. The request is the conversation's own with the
  // instruction at its end, so it reads the conversation from the cache (see requestSummary).
  async summarizePart(index, { part, label = '', instructions = '', signal } = {}) {
    const before = this.messages.slice(0, index);
    const after = this.messages.slice(index);
    if (!(part === 'before' ? before : after).length) throw new Error('There is nothing in that part of the conversation to summarize.');
    const compactionId = `compact_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const compactionStartedAt = Date.now();
    const beforeContextTokens = this.contextEstimate;
    this.io.compactStart?.(false, this);
    await this.lightenImages(); // in place: `before` and `after` hold the same blocks
    const messages = repairToolResults(normalizeMessages([...this.messages, { role: 'user', content: [{ type: 'text', text: partialCompactPrompt(part, label, instructions) }] }])).messages;
    let res;
    try {
      res = await this.requestSummary(messages, { signal, compactionId, onEvent: (ev) => this.io.compactProgress?.(ev, this) });
    } catch (err) {
      this.trace?.compact({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, part, before_context_tokens: beforeContextTokens, duration_ms: Date.now() - compactionStartedAt, error: err });
      this.io.compactEnd?.(null, this, err);
      throw err;
    }
    const summary = Agent.summaryOf(res);
    if (!summary) {
      const err = new Error(res.stopReason === 'max_tokens' ? 'The summary was cut off by the output token limit.' : 'The model returned an empty summary.');
      this.trace?.compact({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, part, before_context_tokens: beforeContextTokens, duration_ms: Date.now() - compactionStartedAt, error: err });
      this.io.compactEnd?.(null, this, err);
      throw err;
    }
    const state = this.compactWorkState(res);
    const note = { role: 'user', content: [{ type: 'text', text: partialSummaryMessage(part, summary, state.state, keptUserMessages(part === 'before' ? before : after)) }] };
    this.replaceMessages(part === 'before' ? [note, ...after] : [...before, note]);
    this.fileState.clear(); // the files read in the part summarized are not in view any more: Write wants them read again
    if (part === 'before') this.cache.noteCompacted(); // from its first message on: nothing of it is cached (the start of "after" still is)
    if (part === 'after') this.todos = []; // what they were about may be summarized away; the model keeps them in the summary
    this.lastContextTokens = messageTokens(this.messages) + estimateTokens(this.toolSchemas()) + 2000;
    this.tokensSinceUsage = 0;
    this.postCompactTokens = null;
    this.trace?.compact({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, part, before_context_tokens: beforeContextTokens, after_context_tokens: this.contextEstimate, summary_chars: summary.length, work_state_valid: Boolean(state.state), duration_ms: Date.now() - compactionStartedAt });
    this.io.compactEnd?.(summary, this, null, { part });
    return summary;
  }

  // Summarise the conversation and replace it with the summary.
  async compact({ signal, auto = false, instructions = '', overflow = null } = {}) {
    if (this.messages.length === 0) return null;
    const compactionId = `compact_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const compactionStartedAt = Date.now();
    const beforeContextTokens = this.contextEstimate;
    this.io.compactStart?.(auto, this);
    await this.lightenImages();
    // A crash or forced restart can leave the last assistant tool_use without its result.
    // Send an explicit interrupted result in the summary request so compaction itself can recover.
    const messages = repairToolResults(normalizeMessages([...this.messages, { role: 'user', content: [{ type: 'text', text: compactPrompt(instructions) }] }])).messages;
    let res;
    try {
      res = await this.requestSummary(messages, { signal, compactionId, overflow, onEvent: (ev) => this.io.compactProgress?.(ev, this) });
    } catch (err) {
      this.trace?.compact({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, auto, before_context_tokens: beforeContextTokens, duration_ms: Date.now() - compactionStartedAt, error: err });
      this.io.compactEnd?.(null, this, err);
      throw err;
    }
    const summary = Agent.summaryOf(res);
    if (!summary) {
      const err = new Error(res.stopReason === 'max_tokens' ? 'Compaction failed: the summary was cut off by the output token limit.' : 'Compaction failed: the model returned an empty summary.');
      this.trace?.compact({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, auto, before_context_tokens: beforeContextTokens, duration_ms: Date.now() - compactionStartedAt, error: err });
      this.io.compactEnd?.(null, this, err);
      throw err;
    }
    const state = this.compactWorkState(res);
    const todoNote = this.todos.length ? `\n\n<system-reminder>Current todo list:\n${todoLines(this.todos)}</system-reminder>` : '';
    const userMessages = keptUserMessages(this.messages);
    const tail = executionNote(this.messages, this.tasks?.running() || []);
    this.replaceMessages([{ role: 'user', content: [{ type: 'text', text: continuationMessage(summary, { auto, workState: state.state, workStateWarning: state.warning, userMessages }) + todoNote + tail }] }]);
    this.cache.noteCompacted();
    await this.refreshSystemPrompt?.(); // the conversation starts over: it may start from a freshly built system prompt
    this.fileState.clear();
    if (!this.isSubagent) this.checkpoints?.markConversationStale(); // the checkpoints are the main conversation's: a sub-agent's own compaction does not end them
    this.lastContextTokens = messageTokens(this.messages) + estimateTokens(this.toolSchemas()) + 2000;
    this.tokensSinceUsage = 0;
    this.postCompactTokens = null; // measured on the next request
    this.compactFailures = 0;
    this.trace?.compact({ turnId: this.traceTurnId, agent: this.name, depth: this.depth, auto, before_context_tokens: beforeContextTokens, after_context_tokens: this.contextEstimate, summary_chars: summary.length, work_state_valid: Boolean(state.state), duration_ms: Date.now() - compactionStartedAt });
    this.io.compactEnd?.(summary, this);
    return summary;
  }
}

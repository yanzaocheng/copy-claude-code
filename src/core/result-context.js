// Decide what to append, never what to remove. No index to invalidate on /clear, /rewind,
// idle clearing or a partial summary: the result itself must still be in this transcript.
import { resolvePath } from '../utils/paths.js';
import { estimateTokens } from './context-meter.js';

const REPEATABLE = new Set(['Read', 'Grep', 'Glob']);
const MIN_REPEAT_CHARS = 16_000;
export const MIN_LARGE_TOKENS = 1024;

// Match the actual text, not the arguments, mtime, a sample or a digest. Check the call
// only on a text hit. Provider IDs can repeat; never join a result with a distant call.
function previousResult(messages, name, input, text, cwd) {
  if (!REPEATABLE.has(name) || input?.force || text.length < MIN_REPEAT_CHARS) return null;
  for (let i = (messages?.length || 0) - 1; i > 0; i--) {
    const result = messages[i], calls = messages[i - 1];
    if (result.role !== 'user' || calls.role !== 'assistant' || !Array.isArray(result.content) || !Array.isArray(calls.content)) continue;
    for (let j = result.content.length - 1; j >= 0; j--) {
      const b = result.content[j];
      if (b.type !== 'tool_result' || b.is_error || b.content !== text) continue;
      const id = b.tool_use_id;
      if (typeof id !== 'string' || !/^[\w.:-]{1,128}$/.test(id)) continue;
      const matches = calls.content.filter((c) => c.type === 'tool_use' && c.id === id);
      if (matches.length !== 1 || matches[0].name !== name) continue;
      if (result.content.some((r) => r !== b && r.type === 'tool_result' && r.tool_use_id === id)) continue;
      if (name === 'Read') {
        const file = matches[0].input?.file_path;
        if (typeof file !== 'string' || typeof input?.file_path !== 'string' || resolvePath(file, cwd) !== resolvePath(input.file_path, cwd)) continue;
      }
      // repairToolResults renames later uses of the same ID for the API. Don't point
      // at the first call under that ID when the match was actually a later one.
      for (let k = 0; k < i - 1; k++) {
        const m = messages[k];
        if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_use' && c.id === id)) return null;
      }
      return `Unchanged: identical to the earlier full ${name} result (${id}, ${text.length} characters). Repeat with force: true to see the text again.`;
    }
  }
  return null;
}

// The page or exact output may repeat without the search itself being exhaustive.
// Carry the tools' own paging, skipped-files and timeout notices across both paths.
function searchNotes(name, text) {
  if (name !== 'Grep' && name !== 'Glob') return '';
  return /(?:\n{1,2}\((?:Showing \d+ of \d+ results\.|Results are truncated:|\d+ files? larger than|The search was stopped after)[^\n]*\))+$/.exec(text.slice(-1024))?.[0] || '';
}

// Bash, BashOutput and REPL already saved the unabridged output. Keep their own
// receipt (and the background shell's status), not a new file of the truncated log.
function savedLog(name, text) {
  if (name !== 'Bash' && name !== 'BashOutput' && name !== 'REPL') return null;
  const start = text.lastIndexOf('\n\n(');
  if (start < 0) return null;
  const receipt = text.slice(start + 2);
  if (!/^\((?:Output|The (?:new )?output) was [^\n]+(?:[Ss]aved at |Shell log: |; (?:all of it is|the last \d+ are) in )/.test(receipt)) return null;
  const status = name === 'BashOutput' ? text.indexOf('<output>\n') : -1;
  if (status < 0) return receipt;
  const from = status + '<output>\n'.length;
  const skipped = /^\[\d+ earlier bytes skipped\. Shell log: [^\n]+\]\n/.exec(text.slice(from))?.[0] || '';
  return text.slice(0, from) + skipped + receipt;
}

// persistLargeOutput normally includes a 2k preview (20k on write failure). When even
// that won't fit, the path and recovery instructions, or the save failure, take priority.
function fitReceipt(saved, room) {
  if (!Number.isFinite(room) || estimateTokens(saved) < room) return saved;
  const preview = saved.indexOf('\n\nPreview (');
  if (saved.startsWith('<persisted-output>') && preview > 0) return `${saved.slice(0, preview)}\n</persisted-output>`;
  const failure = saved.lastIndexOf('\n\n[Output truncated:');
  return failure < 0 ? saved : saved.slice(failure + 2);
}

// Replacement text or null. Run on the new tool response, before appending hook notes.
// `room` is contextRoom() (including parallel reservations), not the model window.
// `persist` is the agent's existing persistLargeOutput bound to this call, invoked at
// most once. Read owns its size/room checks, before granting file access (see files.js).
export function resultForContext(messages, name, input, content, {
  cwd = process.cwd(), room = Infinity, maxChars = Infinity, isError, stopTurn, persist,
} = {}) {
  if (typeof content !== 'string' || isError || stopTurn || name === 'AskUserQuestion') return null;
  if (content.startsWith('[Old tool result content cleared]') || content.startsWith('Unchanged:') ||
      content.startsWith('<system-reminder>') || content.includes('\n\n<system-reminder>PostToolUse hook:')) return null;
  if (content.startsWith('<persisted-output>')) {
    const receipt = fitReceipt(content, room);
    return receipt === content ? null : receipt;
  }
  const repeat = previousResult(messages, name, input, content, cwd);
  if (repeat) return repeat + searchNotes(name, content);
  if (name === 'Read') return null;
  // Don't impose a second fixed cap or reserve the summary twice. Leave small results
  // alone. A string costs at most 0.8 tokens/character in the agent's estimator.
  if (content.length <= maxChars) {
    if (!Number.isFinite(room)) return null;
    const limit = Math.max(MIN_LARGE_TOKENS, room);
    if (Math.ceil(content.length * 0.8) < limit || estimateTokens(content) < limit) return null;
  }
  const log = savedLog(name, content);
  if (log) return log;
  if (!persist) return null;
  const notes = searchNotes(name, content);
  return fitReceipt(persist(content), room - estimateTokens(notes)) + notes;
}

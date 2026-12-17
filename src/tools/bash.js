// Bash tool plus background shell management (BashOutput / KillShell).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv, findShell, killTree, refreshPath, spawnShell, watchShell } from '../utils/shell.js';
import { stripAnsi } from '../ui/ansi.js';
import { toolResultsDir } from '../core/session.js';
import { startShell, listShells, readShell, waitShell, MAX_SHELL_WAIT_MS, killShell, endShells, releaseShells, adoptShells } from '../core/shells.js';

// Background shells live in shells.js: their output goes to a file and they outlive the process (a restart takes them
// over). `owner`: the session's (config.owner): the web console runs several sessions in one process, and each sees
// and stops only its own shells.
const PROGRESS_CHARS = 8192; // the end of the output the live view gets while a command runs
const staleTask = (ctx) => ctx.task?.sessionId && ctx.task.sessionId !== ctx.config?.sessionId;

export function truncateOutput(text, max, failed = false) {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.4));
  const tail = text.slice(-Math.floor(max * 0.6));
  const middle = text.slice(head.length, text.length - tail.length);
  let lines = 1, hints = '';
  // Look only in the part that would be hidden. Keep this bounded even for a huge single line.
  for (let from = 0, end; (end = middle.indexOf('\n', from)) >= 0; from = end + 1) {
    if (failed && from && hints.length < 1800) {
      const line = middle.slice(from, Math.min(end, from + 300));
      if (/\b(?:error|fatal|exception|failed|failure|assertionerror|traceback)\b|错误|失败/i.test(line)) hints += `\n${line}`;
    }
    lines++;
  }
  return `${head}\n\n... [${lines} lines truncated] ...${hints ? `\n[Possible errors in omitted output]${hints}` : ''}\n\n${tail}`;
}

// Keep the full text of truncated output so the model can still get at it.
export function saveFullOutput(root, text) {
  try {
    const dir = toolResultsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `bash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
    fs.writeFileSync(file, text);
    return file;
  } catch {
    return null;
  }
}

export { childEnv };

// The session `owner` ends (every session when not given: the program is exiting): its background shells are killed.
// `sync`: see endShells.
export const shutdownBackgroundShells = (owner, { sync = true } = {}) => endShells(owner, { sync });
// The process restarts and the session goes on in the next one: its background shells keep running for it to take up.
export const releaseBackgroundShells = (owner, sessionId) => releaseShells(owner, sessionId);
// The conversation `sessionId` is loaded: the background shells a process before left for it are this session's.
export const adoptBackgroundShells = (owner, sessionId) => adoptShells({ owner, sessionId });
export const listBackgroundShells = (owner) => listShells(owner);

export function makeBashTool(config) {
  const shell = findShell(config);
  const isCmd = shell.kind === 'cmd';
  return {
    name: 'Bash',
    description: `Executes a given ${isCmd ? 'cmd.exe' : 'bash'} command with an optional timeout. Every command starts in the session's working directory: a \`cd\` lasts for that command only, and shell state (variables, functions) does not persist either.

This tool is for terminal operations like git, npm, docker, running builds and tests. For file work use the dedicated tools instead of shell commands: Read, not cat/head/tail; Edit, not sed/awk; Write, not echo or heredoc redirection; Glob and Grep, not find and grep. An edit made with Edit, MultiEdit or Write can be undone with /rewind and is shown to the user as a diff; one made by a command (a script that rewrites the file, sed -i) is neither. To edit and then build or test in one step, put the edit calls and the Bash call in the same response: they run in that order. A script is fine for a mechanical change across many files, once you know git can bring them back.

Usage notes:
- Quote file paths that contain spaces with double quotes.
- You can specify an optional timeout in milliseconds (up to ${config.bashMaxTimeout}ms / ${config.bashMaxTimeout / 60000} minutes). Default is ${config.bashDefaultTimeout}ms.
- Write a clear, concise description of what the command does in 5-10 words.
- If the output exceeds ${config.bashMaxOutput} characters, the middle is cut from what is returned to you, and the full output is saved to a file whose path is included so you can read it with Read or Grep.
- Use \`run_in_background\` for dev servers, watchers and long builds; never put \`&\` at the end. Do not poll: completion is reported with the current task's next tool results, or to the user if the turn ends. It does not start another turn. For a result you need before answering, use BashOutput with wait: true. Use KillShell to stop it. Background commands survive restarts with the same id.
- Commands run non-interactively: stdin is closed unless you pass the \`stdin\` parameter, whose text is fed to the command (answers to prompts, data for a script, a heredoc-free way to pipe input). Do not run commands that wait for keyboard interaction (use flags like --yes, and avoid interactive editors, \`git rebase -i\`, \`git add -i\`).
- When issuing multiple commands: if they are independent, make multiple Bash tool calls in parallel in a single message; if they depend on each other, chain them with '&&'.
- Try to maintain your current working directory by using absolute paths and avoiding \`cd\`.${os.platform() === 'win32' && !isCmd ? '\n- This is Git Bash on Windows: use Unix syntax (forward slashes, /dev/null, $VAR). Windows paths like C:/Users/... also work.' : ''}

# Committing changes with git
When you commit (the system prompt says when): run git status, git diff and git log in parallel to understand the change and the repo's message style; stage only relevant files (never secrets such as .env); write a concise message focused on the "why"; pass the message via a HEREDOC. Do not force push, skip hooks (--no-verify), amend commits, change git config or push unless the user asked for that.`,
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to execute' },
        timeout: { type: 'number', description: `Optional timeout in milliseconds (max ${config.bashMaxTimeout})` },
        description: { type: 'string', description: 'Clear, concise description of what this command does in 5-10 words, in active voice.' },
        run_in_background: { type: 'boolean', description: 'Run in the background. No polling needed; use BashOutput to wait or read logs.' },
        stdin: { type: 'string', description: 'Optional text to feed to the command on standard input' },
      },
      required: ['command'],
    },
    summarize(input) { return input.command || ''; },
    async call(input, ctx) {
      const command = String(input.command || '').trim();
      if (!command) return { isError: true, content: 'Empty command' };
      const stdinText = typeof input.stdin === 'string' ? input.stdin : undefined;
      let cwd = ctx.cwd;
      if (!fs.existsSync(cwd)) cwd = ctx.projectRoot;
      await refreshPath();

      if (input.run_in_background) {
        ctx.signal?.throwIfAborted();
        if (staleTask(ctx)) return { isError: true, content: 'The conversation changed before the shell could start.' };
        let id;
        try {
          id = startShell({ shell, command, cwd, env: childEnv(), stdin: stdinText, owner: config.owner || null,
            sessionId: config.sessionId || null, taskId: ctx.task?.id, description: input.description });
        } catch (e) {
          return { isError: true, content: `Failed to start shell: ${e.message}` };
        }
        return { content: `Command running in background with ID: ${id}\nDo not poll. Continue other work, or use BashOutput with wait: true if you need the result before answering.`, display: { summary: `Running in background (${id})` } };
      }

      const timeout = Math.min(Math.max(1000, input.timeout || config.bashDefaultTimeout), config.bashMaxTimeout);
      return await new Promise((resolve, reject) => {
        let output = '';
        let timedOut = false;
        let child;
        try {
          child = spawnShell(shell, command, { cwd, env: childEnv(), stdin: stdinText });
        } catch (e) {
          resolve({ isError: true, content: `Failed to start shell: ${e.message}` });
          return;
        }
        const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeout);
        const onAbort = () => killTree(child);
        ctx.signal?.addEventListener('abort', onAbort, { once: true });
        const finish = (code, err) => {
          clearTimeout(timer);
          ctx.signal?.removeEventListener('abort', onAbort);
          if (ctx.signal?.aborted) {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError', partialOutput: output }));
            return;
          }
          let text = stripAnsi(output).replace(/\r\n/g, '\n').replace(/\s+$/, '');
          if (text.length > config.bashMaxOutput) {
            const saved = saveFullOutput(ctx.projectRoot, text);
            const size = text.length;
            text = truncateOutput(text, config.bashMaxOutput, timedOut || !!err || !!code);
            const what = droppedHead ? `The last ${size} characters are saved at ${saved} (the start of the output, past 10 MB, was not kept)` : `The full output is saved at ${saved}`;
            if (saved) text += `\n\n(Output was ${droppedHead ? 'over 10,000,000' : size} characters and has been truncated. ${what}; use Read with offset/limit or Grep on that file to see the rest.)`;
          }
          if (err) text += `${text ? '\n' : ''}${err.message}`;
          if (timedOut) text += `${text ? '\n' : ''}Command timed out after ${timeout}ms`;
          const isError = timedOut || !!err || (code !== 0 && code !== null);
          if (code && code !== 0 && !timedOut) text += `${text ? '\n' : ''}Exit code ${code}`;
          resolve({ isError, content: text || '(no output)', display: { output: text, exitCode: code } });
        };
        // The live view shows the last lines: it gets the end of the output and the line count, not all of it
        // stripped again on every chunk (quadratic on a noisy build, with up to 10 MB re-split every frame). The end
        // is kept apart: slicing `output` itself made V8 copy all of it into one string for every chunk, which froze
        // the program for seconds on a 100 MB output.
        let lines = 0;
        let droppedHead = false;
        let tail = '';
        watchShell(child, {
          onOutput: (text) => {
            output += text;
            tail = (tail + text).slice(-PROGRESS_CHARS);
            for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
            if (output.length > 10_000_000) { output = output.slice(-5_000_000); droppedHead = true; }
            ctx.onProgress?.(stripAnsi(tail), { lines, all: () => stripAnsi(output) });
          },
          done: finish,
        });
      });
    },
  };
}

export const BashOutputTool = {
  name: 'BashOutput',
  readOnly: true,
  description: `Read the status and only new output of a background shell. Completion notices do not consume the output.
- Do not poll. If blocked on a build or test, use wait: true to wait locally for completion or timeout in one call. Cancelling the wait does not stop the shell.
- Without wait, return immediately (e.g. to check server startup). A filter returns only matching lines and advances past all new output.`,
  input_schema: {
    type: 'object',
    properties: {
      bash_id: { type: 'string', description: 'The ID of the background shell to retrieve output from' },
      filter: { type: 'string', description: 'Optional regular expression to filter the output lines' },
      wait: { anyOf: [{ type: 'boolean' }, { type: 'number' }], description: 'Wait for exit (default false). Use true or a maximum number of milliseconds.' },
      timeout: { type: 'number', description: `Maximum wait in milliseconds for wait: true (default 120000, max ${MAX_SHELL_WAIT_MS})` },
    },
    required: ['bash_id'],
  },
  summarize(input) { return input.bash_id; },
  async call(input, ctx = {}) {
    let re;
    try { if (input.filter) re = new RegExp(input.filter); }
    catch (e) { return { isError: true, content: `Invalid filter regex: ${e.message}` }; }
    const owner = ctx.config?.owner;
    const ms = input.wait === true ? input.timeout ?? 120_000 : input.wait ?? false;
    if (ms !== false && (!Number.isFinite(ms) || ms < 0)) return { isError: true, content: 'Use wait: true, false, or a non-negative number of milliseconds.' };
    if (ms && !staleTask(ctx)) await waitShell(input.bash_id, owner, ms, ctx.signal);
    ctx.signal?.throwIfAborted();
    if (staleTask(ctx)) return { isError: true, content: 'The conversation changed.' };
    const bg = readShell(input.bash_id, owner);
    if (!bg) return { isError: true, content: `No background shell with id ${input.bash_id}. Known: ${listBackgroundShells(owner).map((s) => s.id).join(', ') || 'none'}` };
    let fresh = bg.text.replace(/\r\n/g, '\n');
    if (re) fresh = fresh.split('\n').filter((l) => re.test(l)).join('\n');
    if (fresh.length > 30_000) {
      // The read position has moved past all of it: the middle that is cut here would be gone for good.
      const saved = ctx.projectRoot ? saveFullOutput(ctx.projectRoot, fresh) : null;
      const size = fresh.length;
      fresh = truncateOutput(fresh, 30_000);
      fresh += `\n\n(The new output was ${size} characters and has been truncated. ${saved ? `Saved at ${saved}` : `Shell log: ${bg.log}`}; use Read with offset/limit or Grep on that file to see the rest.)`;
    }
    if (bg.skipped) fresh = `[${bg.skipped} earlier bytes skipped. Shell log: ${bg.log}]\n${fresh}`;
    const timeout = ms && bg.status === 'running' ? '\nWait timed out; shell still running. Do not poll.' : '';
    const status = `<status>${bg.status}</status>${bg.exitCode !== null ? `\n<exit_code>${bg.exitCode}</exit_code>` : ''}`;
    return { content: `${status}${timeout}\n<output>\n${fresh || '(no new output)'}\n</output>`, display: { summary: `${bg.status}${fresh ? `, ${fresh.split('\n').length} new lines` : ', no new output'}` } };
  },
};

export const KillShellTool = {
  name: 'KillShell',
  description: 'Kills a running background bash shell by its ID.',
  input_schema: {
    type: 'object',
    properties: { shell_id: { type: 'string', description: 'The ID of the background shell to kill' } },
    required: ['shell_id'],
  },
  summarize(input) { return input.shell_id; },
  async call(input, ctx = {}) {
    if (staleTask(ctx)) return { isError: true, content: 'The conversation changed.' };
    const r = await killShell(input.shell_id, ctx.config?.owner);
    if (!r.found) return { isError: true, content: `No background shell with id ${input.shell_id}` };
    if (!r.killed) return { content: `Shell ${input.shell_id} is not running (status: ${r.status})` };
    return { content: `Successfully killed shell: ${input.shell_id} (${r.command})` };
  },
};

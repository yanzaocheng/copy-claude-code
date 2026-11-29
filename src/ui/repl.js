// The terminal: a session (session/kernel.js) shown and typed into in a console window. It draws the session's
// events (terminalView) and its state (the live region at the bottom: renderLive), reads the keys, and holds the
// session: the process is the terminal's, so is how it restarts (a new process, see restart.js) and how it follows
// the program's own source (app-reload.js). In the web console (web/host.js) a session has no terminal.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { c, ESC, glyphs, stringWidth, truncate, padEnd } from './ansi.js';
import { Screen, HeadlessScreen, queryCursorRow } from './screen.js';
import { Editor, shownQuotes } from './editor.js';
import { MarkdownStream, renderMarkdown } from './markdown.js';
import {
  DOT, toolHeader, renderToolResult, modelInfo, renderUserMessage, resultLines, formatTokens, formatDuration, toolLabel, bashModeLines,
} from './render.js';
import { VERSION, APP_NAME, projectRisk, projectTrusted, trustProject } from '../config.js';
import { canRestart, writeRestartState, RESTART_EXIT_CODE } from '../restart.js';
import { resolvePath } from '../utils/paths.js';
import { formatClock, humanDuration } from '../providers/ratelimit.js';
import { readClipboardImage, imageFromFile, writeClipboard, readClipboardText } from '../utils/clipboard.js';
import { noticeLines } from '../session/live-view.js';
import { SessionKernel } from '../session/kernel.js';
import { loadHistory } from '../session/input-history.js';
import { reloadMethods } from './app-reload.js';

export { parseTopicTitle } from '../session/kernel.js';

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✽', '✻', '✶', '✳', '✢', '·'];

export class App {
  // `noProcessExit`: the tests, which drive the App themselves; it never ends the process, and it has no peers, no
  // gateway connection, no update checks and the default renderer. `selfCheck` (see selfcheck.js): it never ends the
  // process either, but otherwise starts as a session does, so that code only a real start runs is checked too.
  // `host`: a 后台会话, one of the sessions the web console runs in its own process (see web/host.js): no terminal
  // (what it prints goes to the console's live view only), the process is the host's, and so are restarts.
  constructor({ flags, cwd, stdin = process.stdin, stdout = process.stdout, noProcessExit = false, selfCheck = false, host = null }) {
    this.flags = flags;
    this.cwd = cwd;
    this.stdin = stdin;
    this.stdout = stdout;
    this.host = host;
    this.noProcessExit = noProcessExit || selfCheck || Boolean(host);
    this.driven = noProcessExit;
    this.selfCheck = selfCheck;
    this.screen = host ? new HeadlessScreen(stdout) : new Screen(stdout);
    // Some terminals turn Ctrl+V into a bracketed-paste sequence. Keep its raw text as a fallback
    // when the platform clipboard helper is unavailable, while still preferring clipboard images.
    this.bracketedPaste = null;
    this.md = null; // the text and thinking being streamed (see terminalView)
    this.thinking = null;
    this.exitArmed = 0;
    this.sourceChanged = null; // the program's own source changed since it was last checked (see app-reload.js)
    this.sourceChangedInTurn = false; // ...while a turn of this session ran: its own work, most likely
    this.sourceQuietAt = 0; // a change made elsewhere is loaded once the source has been left alone until then
    this.reloading = false;
    this.skipAutoReload = false;
    this.kernel = new SessionKernel({ flags, cwd, holder: this, driven: this.driven, selfCheck });
    const k = this.kernel;
    this.editor = new Editor({
      history: loadHistory(cwd),
      onSubmit: (value, raw, images, display, parts) => { try { k.onSubmit(value, raw, images, display, parts); } catch (e) { k.logError(e); } },
      onDoubleEscape: () => k.openRewind(),
      imageFromPath: (p) => {
        const r = imageFromFile(resolvePath(p, this.cwd));
        if (r.error && !/not found|Not a file/.test(r.error)) k.flash(r.error, 'warn');
        return r.image || null;
      },
      getSuggestions: (text, cursor, opts) => k.suggest(text, cursor, opts),
      onChange: () => this.screen.schedule(),
    });
    k.on(this.terminalView());
  }

  get width() { return this.screen.width; }

  // ---------------------------------------------------------------- the holder of the session (see kernel.js)

  get shared() { return Boolean(this.host); }
  get restarting() { return Boolean(this.host?.restarting); }
  get endable() { return Boolean(this.host); }
  canRestart() { return Boolean(this.host) || canRestart(); }
  end(_kernel, code) { this.exit(code); }
  idle() { this.maybeAutoReload(); this.maybeInstallUpdate(); }
  turnInterrupted() { if (this.sourceChanged) this.skipAutoReload = true; } // (the user just stopped it: not now)
  restartWaits() { return this.host?.restartWaits(this); }
  update() { return this.updateFromNpm(); }

  // Leave the session's state for the next process and go; the supervisor starts it again. In the web console
  // (`host`) a restart that loads new code restarts the console's process with all its sessions, once all of them
  // are idle (see web/host.js); a /cd needs no new code, and this session alone starts again, at once.
  restart(kernel, request) {
    if (this.host && !request.cwd && !request.alone) { this.host.restartFor(this, request); return; }
    const going = kernel.handover(request);
    if (!going) return;
    const state = { ...going.state, ...this.terminalState() };
    if (this.host) {
      going.commit();
      this.host.relaunch(this, state);
      return;
    }
    try {
      writeRestartState(state);
    } catch (e) {
      going.undo();
      kernel.notice(`Could not restart: ${e.message}`, 'warn');
      return;
    }
    going.commit();
    this.exit(RESTART_EXIT_CODE, { restart: true });
  }

  // What the next process needs to take the session up where it is now: the session's state and the terminal's.
  restartState(request, opts) {
    return { ...this.kernel.restartState(request, opts), ...this.terminalState() };
  }

  terminalState() {
    return {
      draft: this.editor.text,
      screenHistory: this.screen.history.slice(-3000),
      draftCursor: this.editor.cursor,
      draftParts: this.editor.draftParts(),
      restartNote: this.restartNote || null, // the last restart line, merged with the next one when nothing came between
    };
  }

  // The restart line, merged with the same one of the process before when nothing was shown since.
  restartLine(text, state) {
    let count = 1;
    const prev = state.restartNote;
    const hist = this.screen.history;
    if (prev && prev.text === text && !state.continueWith) {
      let i = hist.length;
      while (i > 0 && hist[i - 1] === '') i--;
      if (i > 0 && hist[i - 1] === prev.line) {
        hist.splice(i - 1);
        count = (prev.count || 1) + 1;
        this.collapsedRestart = true;
      }
    }
    const line = c.dim(count > 1 ? `${text} (×${count})` : text);
    if (this.collapsedRestart) this.screen.queueLog([line, '']); // drawn by the repaint in start()
    else this.screen.log(line, '');
    this.restartNote = { text, count, line };
  }

  // ---------------------------------------------------------------- lifecycle

  async start(initialPrompt) {
    const k = this.kernel;
    if (k.exiting) return this.exitCode;
    const stdin = this.stdin;
    stdin.setRawMode(true);
    // Where the cursor is, before anything is drawn: the input box is kept on the last rows of the window from
    // there (see screen.js).
    if (stdin.isTTY && this.stdout.isTTY) this.screen.pinFrom(await queryCursorRow(stdin, this.stdout));
    if (k.exiting) return this.exitCode;
    stdin.setEncoding('utf8');
    this.stdout.write(ESC.bracketedPasteOn);
    if (!this.host) { // (the host's process is not this session's)
      process.on('exit', () => this.restoreTerminal());
      process.on('SIGTERM', () => this.exit(143));
      process.on('SIGHUP', () => this.exit(129));
    }

    // A project whose hooks, MCP servers or env are not trusted yet (see projectRisk): asked before any of it runs, in
    // plain lines, the interface not drawn yet. (The web console asks on its page before it starts a session.)
    if (!this.host && !this.selfCheck && !this.flags.restart && stdin.isTTY) await this.askProjectTrust();
    if (k.exiting) return this.exitCode;
    await k.start();
    if (k.exiting) return this.exitCode;
    // What the session showed before a restart: repainted after a resize.
    if (Array.isArray(this.flags.restart?.screenHistory)) this.screen.history = this.flags.restart.screenHistory.filter((l) => typeof l === 'string');
    // Keys typed while starting up stay buffered in stdin until we listen.
    readline.emitKeypressEvents(stdin);
    stdin.on('keypress', (str, key) => {
      if (/^\x1b\[\d+;\d+R$/.test(key?.sequence || '')) return; // a late answer to the cursor position query, not a key
      try { this.onKey(str, key || {}); } catch (e) { k.logError(e); }
    });
    stdin.resume();
    // Started by a restart of this session: the output of the process before it is still on screen, so no
    // welcome box and no transcript, just a line saying so.
    const restart = this.flags.restart || null;
    const resumable = Boolean(restart?.sessionFile && fs.existsSync(restart.sessionFile));
    if (!resumable) this.printWelcome();
    // The tab label, as in the official client: what this session is about, then where and with what.
    this.screen.setTitle(() => this.terminalTitle(), path.basename(this.cwd) || this.cwd, { inherited: Boolean(restart) });
    await k.resume();
    if (k.exiting) return this.exitCode;
    // 远程访问 on: the console's server (and its tunnel) is brought up again by any session that starts
    if (!this.driven && !this.selfCheck && !this.host) { // (in the console's process it is up already)
      import('../web/remote-access.js')
        .then((ra) => (ra.readRemote().enabled ? import('../web/server.js').then((w) => w.ensureWebServer()) : null))
        .catch(() => { /* /web remote says what is wrong */ });
    }

    this.screen.setLive((w) => this.renderLive(w));
    // the restart line took the place of the same one of the process before (see restartLine): the screen is written
    // again from the history, which no longer has the old one
    if (this.collapsedRestart) { this.collapsedRestart = false; this.screen.repaint(); }
    this.spinnerTimer = setInterval(() => {
      if (k.isTurnRunning() || k.active.length) this.screen.schedule();
    }, 120);
    k.begin(initialPrompt);
    this.startSourceWatch();
    return k.exiting ? this.exitCode : new Promise((resolve) => { this.resolveExit = resolve; });
  }

  // The end of the terminal's session: the session closes, the terminal is given back, the process ends (not in the
  // tests, the self-check or the web console). `restart`: the next process takes the terminal and the session over.
  exit(code = 0, { restart = false } = {}) {
    if (this.ended) return;
    this.ended = true;
    this.exitCode = code;
    let closed = { farewell: [], settled: null };
    try {
      clearInterval(this.spinnerTimer);
      clearTimeout(this.reloadTimer);
      this.sourceWatch?.close();
      clearTimeout(this.updateRetry);
      closed = this.kernel.close({ code, restart });
    } finally {
      this.resolveExit?.(code);
      this.restoreTerminal({ handOver: restart, farewell: closed.farewell });
      this.stdin.pause();
      if (!this.noProcessExit) {
        if (closed.settled) closed.settled.finally(() => process.exit(code));
        else setTimeout(() => process.exit(code), 50).unref();
      }
    }
  }

  // ---------------------------------------------------------------- drawing and keys

  // "<state> <session> | <directory> · <model> · <effort>". The session is cut short so that the model and
  // effort, which are what tells tabs apart, are not what a narrow tab loses. While it works the state mark
  // blinks, so that a tab that is busy can be told from one that waits for the user.
  terminalTitle() {
    const dir = path.basename(this.cwd) || this.cwd;
    const { model, effort } = modelInfo(this.config);
    const state = this.rateWait ? '⏸' : this.isTurnRunning() ? (Math.floor(Date.now() / 1000) % 2 ? '⠐' : '⠂') : '✳';
    const session = this.sessionLabel();
    const where = [dir, model, effort].filter(Boolean).join(' · ');
    return `${state} ${session ? `${truncate(session, 40).replace(/\x1b\[0m$/, '')} | ` : ''}${where}`;
  }

  // `handOver`: another process takes the terminal over at once (a restart). It is left the way the program
  // had it (raw mode, bracketed paste, the tab's title), so that keys typed in between are not echoed or lost.
  restoreTerminal({ handOver = false, farewell = [] } = {}) {
    if (this.restored) return;
    this.restored = true;
    try {
      this.screen.close({ keepTitle: handOver, after: farewell });
      this.stdout.write(handOver ? ESC.showCursor : ESC.bracketedPasteOff + ESC.showCursor);
      if (!handOver && this.stdin.isTTY) this.stdin.setRawMode(false);
    } catch { /* ignore */ }
  }

  // The terminal's view of the session: the conversation as it streams, at the terminal's width. (The live region,
  // drawn from the session's state, shows what is still going on: see renderLive.)
  terminalView() {
    const log = (...items) => this.screen.log(...items);
    return {
      user: ({ text }) => log(renderUserMessage(text, this.width)),
      start: ({ kind }) => {
        const width = this.width - 1;
        if (kind === 'text') this.md = new MarkdownStream({ width, firstPrefix: `${DOT} `, indent: '  ' });
        else this.thinking = new MarkdownStream({ width, firstPrefix: c.dim('✻ '), indent: '  ', style: (s) => c.dim(c.italic(s)) });
      },
      delta: ({ kind, text }) => {
        const lines = (kind === 'text' ? this.md : this.thinking)?.write(text) || [];
        if (lines.length) this.screen.logSoon(lines);
      },
      stop: ({ kind, flushed, discard }) => {
        if (discard) { this.md = this.thinking = null; return; }
        if (kind === 'thinking') {
          const t = this.thinking;
          this.thinking = null;
          if (!t) return;
          const lines = t.end();
          if (lines.length) log(lines);
          if (t.emittedAny) log('');
          return;
        }
        const md = this.md;
        this.md = null;
        if (!md) return;
        const lines = md.end();
        if (flushed) { if (lines.length) log(lines, ''); } else { if (lines.length) log(lines); log(''); }
      },
      'tool-settled': ({ entry: e }) => {
        const status = e.rejected ? 'rejected' : e.result?.isError ? 'error' : 'done';
        const opts = e.rejected ? { width: this.width, cwd: this.cwd } : { verbose: this.verbose, width: this.width, cwd: this.cwd };
        log(toolHeader(e.tool, e.input, e.ctx, { status, width: this.width }), renderToolResult(e, opts), '');
      },
      conversation: ({ reason, quiet }) => {
        if (reason === 'clear') { this.screen.clearScreen(); this.printWelcome(); } else if (reason === 'resume' && !quiet) this.printResumed();
      },
      draft: ({ text, ifEmpty }) => {
        if (!ifEmpty || !this.editor.text.trim()) this.editor.set(text);
        else log(resultLines([c.dim('The prompt was not put back in the input box: it holds what you typed meanwhile.')]), '');
      },
      // the line that says it restarted, in place of the same one of the process before when nothing came between
      // (idle while the source keeps changing: one line with a count instead of a screenful), and what was typed
      restarted: ({ state, text }) => {
        if (typeof state.draft === 'string' && state.draft) this.editor.restoreDraft(state.draft, state.draftCursor, state.draftParts);
        if (text) this.restartLine(text, state);
      },
      notice: ({ text, kind }) => log(noticeLines(text, kind, this.width)),
      output: ({ items }) => log(...items),
      change: () => this.screen.schedule(),
      suggestions: ({ files }) => {
        const e = this.editor;
        if (files) {
          // a Tab pressed while the list was being made had nothing to complete: it does now
          const miss = e.lastMiss;
          if (miss && miss.text === e.text && miss.cursor === e.cursor && Date.now() - miss.at < 5000) e.complete();
          else e.refreshSuggestions();
        } else if (/(^|\s)@(?:"[^"@]*|[^\s@"]*)$/u.test(e.text.slice(0, e.cursor))) e.refreshSuggestions();
        this.screen.schedule();
      },
    };
  }

  printWelcome() {
    const cfg = this.config;
    const model = cfg.model;
    const lines = [
      `${c.claude('✻')} Welcome to ${c.bold(APP_NAME)}! ${c.dim(`v${VERSION} · /help · ? for shortcuts · ${APP_NAME} web: the web console`)}`,
      c.dim(`  cwd:     ${this.cwd}`),
      c.dim(`  model:   ${model.label}${cfg.effort ? ` · effort ${cfg.effort}` : ''} · ${formatTokens(model.contextWindow)} context`),
      c.dim(`  backend: ${cfg.endpointLabel}`),
    ];
    lines.push('', c.dim(' Full access: every tool runs immediately, nothing is ever asked. File edits are checkpointed;'), c.dim(' /rewind puts files and/or the conversation back (shell-command changes are not tracked).'));
    // (the model in use cannot be reached: said, with what connects it)
    const provider = cfg.model.provider;
    if (!cfg.anyProviderConnected) lines.push('', c.yellow(' ⚠ No model provider is connected. Run /connect.'));
    else if (!cfg.providerConnected(provider)) lines.push('', c.yellow(` ⚠ ${cfg.model.label} is a model of ${cfg.providerName(provider)}, which is not connected. Run /connect ${provider === '7bit' ? '7bit.fun' : provider}, or /model for another.`));
    const mcp = this.runtime.mcp.status();
    if (mcp.length) {
      const ok = mcp.filter((m) => m.status === 'connected').length;
      lines.push(c.dim(` MCP: ${ok}/${mcp.length} servers connected${ok < mcp.length ? ' · /mcp for details' : ''}`));
    }
    lines.push('');
    this.screen.log(lines);
  }

  copyText(text) {
    writeClipboard(text).then((ok) => {
      if (ok) this.flash(`Copied ${text.length.toLocaleString()} characters to the clipboard`);
      else this.flash('Could not copy: no clipboard tool found', 'warn');
    });
  }

  clipboardEditor() {
    const dialog = this.dialogs[0];
    if (dialog) return dialog.editor || dialog.other || null;
    return this.editor;
  }

  // Pasted text into the input box or the open dialog's text field.
  insertPastedText(text, target = this.clipboardEditor()) {
    const clean = String(text || '').replace(/\x1b\[20[01]~/g, '');
    if (!clean) return;
    if (target) target.insertPaste(clean);
    this.screen.schedule();
  }

  // Read the system clipboard: an image first, else its text. Each read starts PowerShell (about a second), so it
  // is only done when the terminal had nothing to paste (alt+v, ctrl+v as a key, an empty bracketed paste).
  pasteClipboard(target = this.clipboardEditor()) {
    if (this.readingClipboard || this.exiting) return;
    if (!target) return; // selection dialogs have no text field to paste into
    this.readingClipboard = true;
    const allowImage = Boolean(target?.insertImage);
    const image = allowImage
      ? readClipboardImage().catch((e) => ({ image: null, error: e.message }))
      : Promise.resolve({ image: null });
    image.then((r) => {
      if (r.image && target) {
        const label = target.insertImage(r.image);
        const size = r.image.width ? `${r.image.width}×${r.image.height}, ` : '';
        this.flash(`${label} attached (${size}${formatTokens(r.image.bytes).replace(/k$/, 'KB')})`);
        return;
      }
      return readClipboardText().then((text) => {
        if (this.exiting) return;
        if (text) this.insertPastedText(text, target);
        else if (r.error) this.flash(`Could not read the clipboard: ${r.error}`, 'warn');
      });
    }).catch((e) => {
      if (!this.exiting) this.flash(`Could not read the clipboard: ${e.message}`, 'warn');
    }).finally(() => {
      this.readingClipboard = false;
      this.screen.schedule();
    });
  }

  onKey(str, key) {
    if (this.exiting) return;
    // Terminals paste (ctrl+v in Windows Terminal and VS Code) as bracketed paste: readline reports paste-start/end
    // and emits the text as ordinary keys between them. That text goes in at once. A paste with no text is what a
    // terminal sends for an image on the clipboard, which only the system clipboard has (alt+v reads it on demand).
    if (this.bracketedPaste) {
      if (key.name === 'paste-end' || key.sequence === '\x1b[201~') {
        const raw = this.bracketedPaste.raw;
        this.bracketedPaste = null;
        if (raw) this.insertPastedText(raw);
        else this.pasteClipboard();
      } else if (key.name === 'return' || key.name === 'enter') {
        // Keep CRLF intact; Editor.insertPaste normalizes line endings once.
        this.bracketedPaste.raw += str || '\n';
      } else if (str) {
        this.bracketedPaste.raw += str;
      }
      return;
    }
    if (key.name === 'paste-start' || key.sequence === '\x1b[200~') {
      this.bracketedPaste = { raw: '' };
      return;
    }
    if (key.ctrl && key.name === 'c') { this.onCtrlC(); return; }
    if ((key.ctrl || key.meta) && key.name === 'v') { this.pasteClipboard(); return; } // alt+v: the clipboard's image
    const dialog = this.dialogs[0];
    if (dialog) {
      dialog.handleKey(str, key);
      this.screen.schedule();
      return;
    }
    if (key.ctrl && key.name === 'l') { this.screen.clearScreen(); return; }
    if (key.ctrl && key.name === 'd' && !this.editor.text) { this.keyboardExit(); return; }
    // esc closes an open completion list first (the editor does that), and only then stops the turn
    if (key.name === 'escape' && this.isTurnRunning() && !this.editor.completing) { this.interrupt(); return; }
    this.exitArmed = 0;
    this.editor.handleKey(str, key);
    this.screen.schedule();
  }

  // ctrl+c twice, ctrl+d: the end of the session.
  keyboardExit() {
    this.exit(0);
  }

  onCtrlC() {
    if (this.dialogs.length) {
      // Cancel the dialog and interrupt the run.
      this.control.cancelDialogs();
      this.interrupt();
      return;
    }
    if (this.isTurnRunning()) { this.interrupt(); return; }
    if (this.editor.text) { this.editor.discard(); this.screen.schedule(); return; }
    if (Date.now() - this.exitArmed < 1500) { this.keyboardExit(); return; }
    this.exitArmed = Date.now();
    this.screen.schedule();
    setTimeout(() => this.screen.schedule(), 1600);
  }

  // The terminal, after a conversation was taken up: which, and its last messages.
  printResumed() {
    const messages = this.agent.messages;
    const id = this.store.id;
    const restoredCount = messages.length;
    const shown = messages.slice(-30);
    const hasSummary = messages.some((message) => {
      const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content || []);
      return message.role === 'user' && blocks.some((block) => block?.type === 'text' && String(block.text || '').startsWith('This session is being continued'));
    });
    const contextNote = hasSummary ? 'including the saved compaction summary' : 'including the saved conversation history';
    const omitted = restoredCount - shown.length;
    this.screen.log(c.dim(`Resumed session ${id}: restored ${restoredCount} messages to model context, ${contextNote}; showing the ${shown.length} most recent${omitted ? ` (${omitted} older messages not printed)` : ''}.`), '');
    this.printTranscript(shown);
  }

  printTranscript(messages) {
    const toolMap = new Map(this.runtime.tools.map((t) => [t.name, t]));
    const ctx = this.agent.makeCtx();
    for (const m of messages) {
      const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      for (const b of blocks) {
        const bash = m.role === 'user' && b.type === 'text' ? bashModeLines(b.text) : null;
        if (bash) this.screen.log(bash, '');
        else if (m.role === 'user' && b.type === 'text' && !b.text.startsWith('<system-reminder>')) this.screen.log(renderUserMessage(shownQuotes(b.text).slice(0, 2000), this.width));
        if (m.role === 'assistant' && b.type === 'thinking' && b.thinking) this.screen.log(renderMarkdown(b.thinking, { width: this.width - 1, firstPrefix: c.dim('✻ '), indent: '  ', style: (s) => c.dim(c.italic(s)) }), '');
        if (m.role === 'assistant' && b.type === 'text') this.screen.log(renderMarkdown(b.text, { width: this.width - 1, firstPrefix: `${DOT} `, indent: '  ' }), '');
        if (m.role === 'assistant' && b.type === 'tool_use') {
          const tool = toolMap.get(b.name) || { name: b.name };
          this.screen.log(toolHeader(tool, b.input, ctx, { width: this.width }));
        }
      }
    }
    this.screen.log('');
  }

  // The question of start(): one key, y trusts, anything else (Enter included) does not; Ctrl+C quits.
  async askProjectTrust() {
    const risk = projectRisk(this.cwd);
    if (!risk || projectTrusted(this.cwd, risk)) return;
    const labels = { mcp: 'MCP servers (programs it starts)', hooks: 'hooks (commands it runs)', env: 'env (it can point the gateway or the shell elsewhere)' };
    const lines = ['', c.yellow(c.bold('This project comes with settings that run programs on this computer or change the configuration:'))];
    for (const [kind, label] of Object.entries(labels)) {
      const names = risk.items.filter((i) => i.kind === kind).map((i) => i.name);
      if (names.length) lines.push(`  ${label}: ${names.join(', ')}`);
    }
    lines.push(c.dim(`  from ${[...new Set(risk.items.map((i) => path.relative(this.cwd, i.file) || i.file))].join(', ')}`));
    lines.push('', `Turn them on only for a project you trust (your own, say). ${c.bold('[y]')} trust it   ${c.bold('[n]')} not this time `);
    this.stdout.write(lines.join('\n'));
    const key = await new Promise((resolve) => {
      const onData = (d) => {
        const ch = String(d)[0];
        if (!ch) return;
        this.stdin.off('data', onData);
        this.stdin.pause();
        resolve(ch);
      };
      this.stdin.on('data', onData);
      this.stdin.resume();
    });
    this.stdout.write(`${key === 'y' || key === 'Y' ? 'trusted' : 'off'}\n\n`);
    if (key === '\x03') { this.exit(130); return; }
    if (key === 'y' || key === 'Y') trustProject(this.cwd, risk.hash);
  }

  spinnerLine() {
    // (as wide as the widest frame: where the terminal draws some of them in two cells, the text behind moved back and forth)
    const frame = padEnd(SPINNER[Math.floor(Date.now() / 120) % SPINNER.length], Math.max(...SPINNER.map(stringWidth)));
    if (this.rateWait) {
      const w = this.rateWait;
      const left = humanDuration(w.resumeAt - Date.now()); // the same wording as the notice above it
      const esc = c.dim(`(${this.controller?.signal.aborted ? 'cancelling…' : 'esc to cancel'})`);
      const label = w.label.charAt(0).toUpperCase() + w.label.slice(1);
      const when = w.polling ? `checking again in ${left}` : `resumes at ${formatClock(w.resumeAt)} (in ${left})`;
      return c.yellow(`${frame} ${w.overloaded ? label : `${label} reached`} · ${when}`) + ' ' + esc;
    }
    const secs = formatDuration(Date.now() - this.turnStart);
    const verb = this.status || (this.open.thinking ? 'Thinking' : this.verb);
    const aborted = this.controller?.signal.aborted;
    const parts = [secs];
    if (this.turnTokens) parts.push(`↓ ${formatTokens(this.turnTokens)} tokens`);
    parts.push(aborted ? 'interrupting…' : 'esc to interrupt');
    return c.claude(`${frame} ${verb}…`) + ' ' + c.dim(`(${parts.join(' · ')})`);
  }

  renderActiveEntry(e, w) {
    const lines = [toolHeader(e.tool, e.input, e.ctx, { status: 'running', width: w })];
    if (e.tool.name === 'Task' || e.sub.length) {
      const shown = e.sub.slice(-3);
      const more = e.subCount - shown.length;
      const sub = shown.map((h) => c.dim(truncate(h, w - 8)));
      if (more > 0) sub.push(c.dim(`+${more} more tool use${more === 1 ? '' : 's'}`));
      if (!sub.length) sub.push(c.dim('Initializing…'));
      lines.push(...resultLines(sub));
    } else if (e.progress) {
      // `progress` is the end of the output (see Bash); `progressLines` how many lines all of it has.
      const out = e.progress.replace(/\r\n/g, '\n').trimEnd().split('\n');
      const total = Math.max(out.length, e.progressLines || 0);
      const tail = out.slice(-5).map((l) => c.dim(truncate(l.replace(/\r/g, ''), w - 8)));
      if (total > 5) tail.unshift(c.dim(`… +${total - 5} lines`));
      lines.push(...resultLines(tail));
    } else {
      const secs = Math.floor((Date.now() - e.started) / 1000);
      if (secs >= 2) lines.push(...resultLines([c.dim(`Running… (${secs}s)`)]));
    }
    return lines;
  }

  renderLive(width) {
    const w = width - 1;
    const lines = [];
    let cursor = null;
    if (this.isTurnRunning()) {
      // In-progress assistant text.
      if (this.md) {
        const partial = this.md.partial();
        lines.push(...partial.slice(-Math.floor(this.screen.height / 2)));
      }
      if (this.thinking) lines.push(...this.thinking.partial().slice(-Math.floor(this.screen.height / 2)));
      for (const [, p] of this.pendingToolBlocks) {
        // The start of the input is enough for a one-line preview (a streaming Bash heredoc can be very long).
        const m = /"(?:file_path|command|pattern|url|description|query)"\s*:\s*"((?:\\.|[^"\\])*)/.exec(p.partial.slice(0, 4000));
        const tool = this.runtime.tools.find((t) => t.name === p.name) || { name: p.name };
        const arg = m ? m[1].replace(/\\n/g, ' ').replace(/\\(.)/g, '$1') : '';
        lines.push(`${c.gray(DOT)} ${c.bold(toolLabel(tool, {}))}${arg ? `(${truncate(arg, w - 20)})` : ''} ${c.dim(p.partial.length > 200 ? `(${formatTokens(Math.round(p.partial.length / 4))} tokens…)` : '…')}`);
      }
      for (const e of this.active) lines.push(...this.renderActiveEntry(e, w));
      if (!this.dialogs.length) {
        if (lines.length) lines.push('');
        lines.push(this.spinnerLine());
      }
    } else if (this.active.length) {
      for (const e of this.active) lines.push(...this.renderActiveEntry(e, w));
    }
    if (this.dialogs.length) {
      if (lines.length) lines.push('');
      const r = this.dialogs[0].render(width, this.screen.height - lines.length - 1);
      const top = lines.length;
      lines.push(...r.lines);
      if (r.cursor) cursor = { row: top + r.cursor.row, col: r.cursor.col };
      return { lines, cursor };
    }
    if (this.queue.length) {
      for (const q of this.queue) lines.push(c.dim('  ⎿ queued: ') + c.gray(truncate(String(q.display ?? q.text).slice(0, w * 4).replace(/\s+/g, ' '), w - 14)));
    }
    if (lines.length) lines.push('');
    const placeholder = this.isTurnRunning() ? 'Type a message to queue it for the agent…' : (this.agent.messages.length ? '' : 'Try "explain this codebase" or "fix the failing test"');
    const hint = this.hint();
    const after = this.editor.suggestions ? this.editor.renderSuggestions(w) : hint ? [hint] : [];
    // the input's text gets the screen less what is above and below it, and two rows of the conversation
    const maxRows = Math.max(3, this.screen.height - 1 - lines.length - after.length - 1 - 2);
    const r = this.editor.render(width, { placeholder, maxRows });
    const top = lines.length;
    lines.push(...r.lines);
    if (r.cursor) cursor = { row: top + r.cursor.row, col: r.cursor.col };
    lines.push(...after);
    return { lines, cursor };
  }

  // A line under the input, only while there is something to say that cannot wait for the end of the turn.
  hint() {
    if (this.exitArmed && Date.now() - this.exitArmed < 1500) return c.dim('  Press Ctrl-C again to exit');
    if (this.restartRequest) return c.dim(`  ${glyphs.restart} restarting when this turn ends`);
    if (this.updating) return c.blue(`  ${glyphs.update} updating ${APP_NAME} to ${this.updating}…`);
    if (this.updateRestart && this.sourceChanged) return c.blue(`  ${glyphs.restart} ${this.updateRestart} installed: restarts ${this.working() ? 'when the work is done' : 'now'}`);
    if (this.sourceChanged && !this.sourceChangedInTurn && !this.reloading && !this.working() && this.sourceQuietAt > Date.now()) return c.dim(`  ${glyphs.restart} source changed: restarts once it is left alone (/restart: now)`);
    return '';
  }
}

// What the terminal shows and the web console reads of the session: the session's own.
for (const name of ['agent', 'config', 'runtime', 'store', 'exiting', 'dialogs', 'queue', 'control', 'controller', 'rateWait', 'turnStart', 'status', 'open', 'verb', 'turnTokens',
  'pendingToolBlocks', 'active', 'restartRequest', 'verbose', 'peers', 'liveFeed', 'commands', 'sessionName', 'hidden']) {
  Object.defineProperty(App.prototype, name, { get() { return this.kernel[name]; }, configurable: true });
}
for (const name of ['isTurnRunning', 'interrupt', 'flash', 'notice', 'logError', 'sessionLabel', 'working', 'runningShells', 'flushUnsavedConversation', 'peerLabel', 'inUse', 'backgroundWork']) {
  Object.defineProperty(App.prototype, name, { value(...args) { return this.kernel[name](...args); }, configurable: true, writable: true });
}
// App's other part (see the imports): its methods are its own, as if written in the class.
Object.defineProperties(App.prototype, Object.getOwnPropertyDescriptors(reloadMethods));

export async function runRepl({ flags, cwd, initialPrompt }) {
  const app = new App({ flags, cwd });
  process.on('uncaughtException', (e) => {
    app.restoreTerminal();
    process.stderr.write(`\nUnexpected error: ${e?.stack || e}\n`);
    process.exit(1);
  });
  // A promise without a handler that rejects is a bug to show, not a reason to end the session: Node ends the process
  // on one by default (through the handler above, with exit code 1, which the supervisor does not restart).
  process.on('unhandledRejection', (e) => { try { app.logError(e); } catch { /* the screen is gone */ } });
  return await app.start(initialPrompt);
}

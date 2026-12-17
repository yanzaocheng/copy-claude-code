// How a session goes on elsewhere (a restart, a /cd, the web console taking up new code): what keeps it from going
// now, what it leaves for the next process (restartState) and how it takes up what the one before left
// (resumeAfterRestart, continueAfterRestart). Methods of SessionKernel (see kernel.js). How the process restarts is
// its holder's: the terminal App, or the web console's SessionHost.

import { glyphs } from '../ui/ansi.js';
import { moveSession } from '../core/session.js';
import { TaskRun } from '../core/task-run.js';
import { RESTART_WINDOW_MS, MAX_RESTARTS, restartNote } from '../restart.js';
import { listBackgroundShells, adoptBackgroundShells } from '../tools/bash.js';
import { browserSessionFor } from '../browser/session.js';

export const handoverMethods = {
  // What a restart would kill: agents and shells that are still running in the background.
  // Something is going on that an update must not cut into: a turn, a question waiting for an answer, messages
  // waiting to be sent, background agents and shells.
  working() {
    return Boolean(this.isTurnRunning() || this.dialogs.length || this.queue.length || this.restartBlockers().length);
  },

  // What runs in the background for this session, for the web console's live view: its background agents and the
  // commands it started with run_in_background that still run. [{kind: 'agent'|'shell', id, label, command, since}]
  backgroundWork() {
    const out = [];
    for (const t of this.runtime?.tasks?.running() || []) out.push({ kind: 'agent', id: t.id, label: t.description || t.subagentType || 'agent', since: t.started || null });
    const owner = this.owner;
    // (in the console's process the shells of all its sessions are in one list: without an owner, none is this one's)
    if (owner || !this.holder.shared) {
      for (const s of listBackgroundShells(owner)) {
        if (s.status !== 'running') continue;
        const command = String(s.command || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        out.push({ kind: 'shell', id: s.id, label: s.description || command, command, since: s.startedAt || null });
      }
    }
    return out;
  },

  // What a restart would kill: the background agents (they run in this process). Background shells do not count: they
  // keep running and the next process takes them over (shells.js).
  restartBlockers() {
    const found = [];
    for (const t of this.runtime?.tasks?.running() || []) found.push(`background agent ${t.id} "${t.description}"`);
    return found;
  },

  // The background shells of this session that still run (a dev server): what keeps it from being put away or ended
  // without a word, though not from a restart.
  runningShells() {
    const owner = this.owner;
    if (!owner && this.holder.shared) return 0; // (in the console's process the shells of all its sessions are in one list)
    return listBackgroundShells(owner).filter((s) => s.status === 'running').length;
  },

  // The conversation `id` is this session's: the background shells a process before left for it (a restart) are its
  // own now, with the same ids. One still held by the process handing it over is asked for again a little later.
  adoptShells(id, attempt = 0) {
    clearTimeout(this.adoptTimer);
    // A delayed retry must not import the former conversation's shells after /clear or /resume.
    if (this.exiting || !this.owner || !id || this.store?.id !== id) return;
    let r;
    try { r = adoptBackgroundShells(this.owner, id); } catch (e) { this.logError?.(e); return; }
    if (r.waiting && attempt < 8) {
      this.adoptTimer = setTimeout(() => this.adoptShells(id, attempt + 1), Math.min(8000, 500 * 2 ** attempt));
      this.adoptTimer.unref?.();
    }
  },

  // Restart as soon as nothing is running: at once when idle, otherwise when the current turn ends (the
  // turn that asked for it still has to be answered and saved). `continueTurn`: the model gets a note in
  // the new process and goes on by itself. Returns {ok, message}.
  // `cwd`: the session goes on in that directory (/cd).
  // `alone`: this session starts again by itself, no new code needed (in the web console, without waiting for the others)
  requestRestart({ reason = '', then = '', continueTurn = false, force = false, cwd = null, alone = false } = {}) {
    if (!this.canRestart()) return { ok: false, message: 'This session cannot restart itself.' };
    const now = Date.now();
    const recent = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (recent.length >= MAX_RESTARTS && !cwd && !alone) {
      return { ok: false, message: `The program was restarted ${recent.length} times in the last ${Math.round(RESTART_WINDOW_MS / 60_000)} minutes. That looks like a loop: stop restarting and tell the user what is going on.` };
    }
    const blockers = this.restartBlockers();
    if (blockers.length && !force) return { ok: false, message: `${cwd ? 'Changing the directory restarts the session, which would stop' : 'A restart would kill'}: ${blockers.join('; ')}.` };
    this.restartRequest = { reason, then, continueTurn, cwd, alone };
    this.changed();
    if (!this.isTurnRunning()) this.restartNow();
    return { ok: true };
  },

  // Go now: how is the holder's (a new process for the terminal, the web console starting the session again).
  restartNow() {
    const request = this.restartRequest || {};
    this.restartRequest = null;
    this.holder.restartSession(this, request);
  },

  // The session's part of going: the conversation written whole (a write failed at some point: the next process goes
  // on from the file, and this process's copy, the only whole one, would be gone), its file moved along for a /cd
  // (see moveSession: removed here once the next process is sure to find it), and the state to go on from.
  // Returns {state, commit(), undo()}, or null when it cannot go (and says why).
  handover(request = {}, opts = {}) {
    if (!this.flushUnsavedConversation()) {
      this.notice('Could not restart: the conversation could not be saved (is the disk full?). Free some space, then try again.', 'warn');
      return null;
    }
    let moved = null;
    if (request.cwd) {
      try { moved = moveSession(this.store.file, this.store.id, request.cwd); } catch (e) { this.notice(`Could not change the directory: ${e.message}`, 'warn'); return null; }
    }
    const state = this.restartState(request, { ...opts, moved });
    return { state, commit: () => moved?.commit(), undo: () => moved?.undo() };
  },

  // Recover a missing conversation write before releasing the only in-memory copy.
  flushUnsavedConversation() {
    const store = this.store;
    if (!store?.lost) return true;
    const messages = this.runtime?.agent?.messages;
    if (!messages) return false;
    store.lost = false;
    store.reset(messages); // append sets lost again if this write fails too
    return !store.lost;
  },

  // What the next process (in the web console: the next session) needs to take the session up where it is now; the
  // holder adds its own (the terminal's input box and screen).
  // `counts`: towards the restarts that look like a loop; not a /cd (the user's), nor a restart of the web console that
  // another of its sessions or a change of the source caused.
  restartState(request = {}, { moved = null, counts = !request.cwd } = {}) {
    const cfg = this.config;
    const now = Date.now();
    // a write of the conversation failed at some point: the file lacks part of it, and the next process goes on from it
    this.flushUnsavedConversation();
    return {
      at: now,
      reason: request.reason || '',
      continueWith: request.continueTurn ? restartNote(request) : '',
      task: request.continueTurn ? (this.agent.task || this.agent.lastTask)?.snapshot() : null,
      cwd: request.cwd || this.cwd,
      changedDirectory: Boolean(request.cwd),
      // the browser instance in use (it may be any of several): the next process connects to it again, where the
      // tab ids in the conversation are still its tabs'
      browser: browserSessionFor(this.owner).preferred || null,
      sessionId: this.store.id,
      sessionFile: moved?.file || this.store.file,
      modelOverride: cfg.modelOverride,
      effortOverride: cfg.effortOverride,
      promptOverride: cfg.promptOverride ?? null,
      effortBoost: cfg.effortBoost,
      todos: this.agent.todos,
      // `peer`: a task of another session, which gets the answer of the turn that handles it
      queue: this.queue.map((q) => ({ text: q.text, images: q.images || [], display: q.display ?? null, peer: q.peer || null })),
      checkpoints: this.runtime.checkpoints.snapshot(),
      restarts: [...this.restarts.filter((t) => now - t < RESTART_WINDOW_MS), ...(counts ? [now] : [])],
      // a name given with /rename or --name stays; the one taken from the directory follows it
      peerName: request.cwd && !this.customTitle ? null : this.peers?.name || this.sessionName,
      peerId: this.peers?.id,
      remote: this.remote?.handoff() || null,
      userSentToPeers: [...this.userSentToPeers].slice(-200),
      sentToRemote: [...this.sentToRemote],
      used: this.inUse(),
    };
  },

  // /cd: the session goes on in `dir` (an existing directory). It restarts there, so that everything that belongs to
  // a project is that directory's: its settings and CLAUDE.md, its memory, the system prompt's directory and git
  // state, the @ file index, the input history and where the conversation is kept. The conversation, the remote
  // page's id and a name given with /rename stay. Returns {ok, message}.
  changeDirectory(dir) {
    if (this.isTurnRunning()) return { ok: false, message: 'Wait for the current task to finish (or press Esc) before changing the directory.' };
    if (!this.canRestart()) return { ok: false, message: 'This session cannot change its directory: that restarts it, and it was not started by the Sev launcher. Start Sev in that directory instead.' };
    return this.requestRestart({ reason: `working directory ${dir}`, cwd: dir });
  },

  // In the process a restart started: take up the session where the one before it left it.
  async resumeAfterRestart(state, resumable) {
    const cfg = this.config;
    // The model and effort the session had, none chosen included: the remembered /model and /effort are shared by
    // every window on this machine, and another one may have changed them since (an update restarts them all).
    // A restart is not a choice either, so it leaves what is remembered as it is.
    if ('modelOverride' in state) cfg.modelOverride = state.modelOverride || null;
    if ('effortOverride' in state) cfg.effortOverride = state.effortOverride || null;
    if ('promptOverride' in state) cfg.promptOverride = state.promptOverride || null;
    // The Effort tool's level holds for the request the restart continues, not for the user's next one.
    if (state.effortBoost) { cfg.effortBoost = state.effortBoost; cfg.effortBoostKeepNext = Boolean(state.continueWith); }
    this.restarts = (Array.isArray(state.restarts) ? state.restarts : []).filter((t) => Number.isFinite(t));
    this.used = state.used !== false; // (a state from before it was kept: a session in use)
    if (resumable) {
      await this.loadSession(state.sessionFile, state.sessionId, { quiet: true, choices: false });
      if (Array.isArray(state.todos)) this.agent.todos = state.todos;
      if (state.checkpoints) this.runtime.checkpoints.adopt(state.checkpoints);
    }
    if (state.browser && typeof state.browser === 'object' && typeof state.browser.dir === 'string') browserSessionFor(this.owner).preferred = state.browser;
    if (state.changedDirectory) {
      // /cd: the line it answers with, here and on the remote page (which starts again from the conversation)
      this.emit('restarted', { state, text: null });
      const line = `Working directory: ${this.cwd}`;
      this.print(line, '');
      this.seedOutput = [line];
      return;
    }
    this.emit('restarted', { state, text: `${glyphs.restart} Restarted${state.reason ? `: ${state.reason}` : ''}${state.continueWith ? ' · continuing' : ''}` });
  },

  // The turn that goes on after a restart: the note for the model, and what the user had queued meanwhile.
  continueAfterRestart(state) {
    const queued = (Array.isArray(state.queue) ? state.queue : []).filter((q) => q && typeof q.text === 'string' && q.text.trim());
    if (!state.continueWith && !queued.length) return;
    const typed = queued.map((q) => q.text).join('\n\n');
    const shown = queued.map((q) => (typeof q.display === 'string' ? q.display : q.text)).join('\n\n');
    this.startTurn([state.continueWith, typed].filter(Boolean).join('\n\n'), {
      task: state.continueWith && state.task ? new TaskRun(state.task) : undefined,
      echo: queued.length > 0,
      display: shown,
      topic: shown,
      images: queued.flatMap((q) => (Array.isArray(q.images) ? q.images : [])),
      peers: queued.map((q) => q.peer).filter((p) => p && typeof p === 'object' && p.from),
    });
  },

};

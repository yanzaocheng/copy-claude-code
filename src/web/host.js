// The 后台会话 of the web console: sessions that run inside the console's own process, each a SessionKernel (see
// session/kernel.js) with no terminal: the console's live view is their only view, and this SessionHost is their
// holder (the process is its, and so are restarts). One process for all of them, as DeepSeek Harness runs its
// sessions: about 90 MB less per session than a Sev process (and a supervisor) each. What a session owns in
// the process (background shells, REPL interpreters, browser tabs) is kept apart by its config.owner (see
// tools/bash.js, code.js, browser.js).
//
// New code (a change of the source, an update, the Restart tool, /restart) can only be loaded by a new process, so
// the console restarts with all its sessions at once, when none of them is working: each leaves its state (as a
// supervised session does, see handover.js) in a hand-over file, and the next process takes them all up again
// with the same ids, so that open pages carry on. /cd needs no new code: that session alone starts again, at once.
// The sessions running are also listed in a file, so that a console that went away without a hand-over (a crash, a
// kill) brings them back when it starts again.

import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { CONFIG_DIR, INSTALL_DIR, VERSION, APP_NAME, checkoutCwd } from '../config.js';
import { readJson, writeJson } from '../utils/jsonfile.js';
import { runSelfCheck, watchSource, reloadTiming, RESTART_EXIT_CODE, MAX_RESTARTS, RESTART_WINDOW_MS } from '../restart.js';
import { installedByNpm, installedVersion, isNewer } from '../updater.js';
import { listPeers } from '../remote/peers.js';
import { REMOTE_WIDTH } from '../remote/remote.js';
import { sweepShells } from '../core/shells.js';

export const rosterFile = () => path.join(CONFIG_DIR, 'web-running.json');
export const handoffFile = () => path.join(CONFIG_DIR, 'web-handoff.json');
const errorLog = () => path.join(CONFIG_DIR, 'web-errors.log');
export const hostTiming = { lagMs: 1000, idleMs: 30 * 60_000, emptyQuietMs: 2000, recheckMs: 5000, handoffMaxAgeMs: 10 * 60_000, startMs: 20_000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export class SessionHost {
  // `restartProcess()`: a new console process takes over (the hand-over file is written), and this one ends.
  constructor({ restartProcess = () => {}, onTaskFinished = () => {} } = {}) {
    this.onTaskFinished = onTaskFinished;
    this.sessions = new Set();
    this.restartProcess = restartProcess;
    this.requests = new Map(); // session -> the restart it asked for ({reason, then, continueTurn}), until all are idle
    this.told = new Map(); // session -> whom it was last told its restart waits for
    this.source = null; // a change of the program's source not loaded yet: {key, inTurn, quietAt, update}
    this.failed = null; // the key of the change whose new code did not start (said once)
    this.restarting = false;
    this.checking = false;
    this.updating = false;
    this.recovering = false;
    this.launching = 0; // sessions starting (a /cd starts one again under the same id)
    this.startedAt = Date.now();
    this.restartTimes = []; // when the console restarted lately (carried over by the hand-over): a loop is refused
    this.timer = null;
    this.watcher = null;
    this.rosterTimer = setInterval(() => this.saveRoster(), 60_000); // (the model of each, which changes in between)
    this.rosterTimer.unref();
    this.idleSince = new Map(); // session -> since when nothing has gone on in it and no page has watched it
    this.reapTimer = setInterval(() => { this.reap(); sweepShells().catch((e) => this.log(e, 'sweep')); }, 60_000);
    this.reapTimer.unref();
    // One event loop for every session and the page: whatever blocks it stops them all. How long it was blocked is
    // looked at once a minute and logged when it was long (lagMs), so that such a stop is not a mystery.
    this.lag = monitorEventLoopDelay({ resolution: 20 });
    this.lag.enable();
    this.lagTimer = setInterval(() => this.checkLag(), 60_000);
    this.lagTimer.unref();
    this.unexpectedSaid = new Map(); // message -> when the sessions were last told of an error nothing caught
  }

  get size() { return this.sessions.size; }
  // what the sessions have not written yet (the console is stopping): their conversations and traces
  flush() { return Promise.allSettled([...this.sessions].flatMap((s) => [s.runtime?.trace?.flush(), s.store?.flush()])); }

  // ---------------------------------------------------------------- the holder of its sessions (see session/kernel.js)

  get host() { return this; }
  get width() { return REMOTE_WIDTH; }
  get shared() { return true; }
  get endable() { return true; }
  canRestart() { return true; }
  end(session, code) { this.closeSession(session, code); }
  idle() { this.check(); } // (a turn's end: the restart that waited for it may go now)

  // New code restarts the console's process with all its sessions, once all of them are idle; a /cd needs no new
  // code, and this session alone starts again, at once.
  restartSession(session, request) {
    if (!request.cwd && !request.alone) { this.restartFor(session, request); return; }
    const going = session.handover(request);
    if (!going) return;
    going.commit();
    this.relaunch(session, going.state);
  }

  // The session ends (put away, ended from the page, the console restarting): `restart` leaves its background shells
  // running for the session that takes it up.
  closeSession(session, code = 0, { restart = false } = {}) {
    if (session.exiting) return;
    try {
      session.close({ code, restart });
    } finally {
      // (after what called this: a relaunch starts the next one first, so that check() does not take the gap for an
      // idle console)
      queueMicrotask(() => {
        this.sessions.delete(session);
        this.requests.delete(session);
        this.told.delete(session);
        this.idleSince.delete(session);
        if (!this.restarting) { this.saveRoster(); this.check(); }
      });
    }
  }

  beginUpdate() {
    if (this.updating || this.restarting || this.checking || this.recovering || this.launching || [...this.sessions].some((session) => !this.ready(session))) return false;
    this.updating = true;
    return true;
  }

  endUpdate(restart) {
    this.updating = false;
    if (restart) this.requestHandover();
    else this.check();
  }

  log(e, what = '') {
    try {
      const file = errorLog();
      // (kept small: the newer half stays when it has grown to 2 MB)
      try { if (fs.statSync(file).size > 2 * 1024 * 1024) { const old = fs.readFileSync(file); fs.writeFileSync(file, old.subarray(old.indexOf(10, old.length >> 1) + 1)); } } catch { /* none yet */ }
      fs.appendFileSync(file, `${new Date().toISOString()} ${what}${what ? ': ' : ''}${e?.stack || e}\n`);
    } catch { /* nowhere to say it */ }
  }

  checkLag() {
    const max = this.lag.max / 1e6;
    // (a delay of minutes is most likely the computer asleep, which stops the timers too)
    if (max >= hostTiming.lagMs) this.log(`the event loop was blocked for ${Math.round(max)} ms in the last minute (99th percentile ${Math.round(this.lag.percentile(99) / 1e6)} ms): every session and the page waited${max > 60_000 ? ' (or the computer slept)' : ''}`, 'lag');
    this.lag.reset();
  }

  // An error nothing caught, in a session or in the console's own code: logged, and told to the sessions (the page
  // shows it in each), since it may have left what one of them was doing half done. The process goes on: ending it
  // would end every session. The same message once an hour.
  unexpected(e, what) {
    this.log(e, what);
    const key = String(e?.message || e).slice(0, 200);
    const now = Date.now();
    if (now - (this.unexpectedSaid.get(key) || 0) < 3_600_000) return;
    if (this.unexpectedSaid.size > 100) this.unexpectedSaid.clear();
    this.unexpectedSaid.set(key, now);
    for (const session of this.sessions) {
      try { session.notice(`The web console hit an error nothing caught (${what}: ${key}). The sessions go on, but what one of them was doing may be left half done; the details are in ${errorLog()}.`, 'warn'); } catch { /* ending */ }
    }
  }

  // A session: new in `cwd`, a saved one (`resumeFile`, `resumeId`), or one taken up again (`restart`: the state it
  // left). Resolves with it once the console's page can reach it.
  async launch({ cwd, restart = null, resumeFile = null, resumeId = null, initialChoices = null }) {
    this.launching++;
    try {
      const actual = checkoutCwd(cwd);
      if (restart && actual !== cwd) {
        // Discard the old folder's generated peer name (possibly suffixed -2 etc.).
        // An explicit /rename is restored from the transcript by loadSession.
        const base = path.basename(cwd);
        const generated = restart.peerName === base || (restart.peerName?.startsWith(base) && /^-\d+$/.test(restart.peerName.slice(base.length)));
        restart = { ...restart, cwd: actual, peerName: generated ? null : restart.peerName };
      }
      return await this.startSession({ cwd: actual, restart, resumeFile, resumeId, initialChoices });
    } finally {
      this.launching--;
      this.check();
    }
  }

  async startSession({ cwd, restart, resumeFile, resumeId, initialChoices }) {
    const { SessionKernel } = await import('../session/kernel.js');
    const flags = initialChoices ? { initialChoices } : {};
    if (restart) flags.restart = restart;
    else if (resumeFile) Object.assign(flags, { resumeFile, resumeId });
    const session = new SessionKernel({ flags, cwd, holder: this });
    session.on({ 'task-finished': this.onTaskFinished });
    this.sessions.add(session);
    (async () => {
      await session.start();
      if (session.exiting) return;
      await session.resume();
      if (!session.exiting) session.begin('');
    })().catch((e) => {
      this.log(e, `session in ${cwd}`);
      try { this.closeSession(session, 1); } catch { /* half started */ }
    });
    // up: its runtime exists (its peer server, which the page talks to, comes before it)
    const until = Date.now() + hostTiming.startMs;
    while (!session.runtime && !session.exiting && Date.now() < until) await sleep(50);
    this.saveRoster();
    return session;
  }

  // A session nobody works in or looks at for a while is put away: opening the conversation (or sending to it) takes
  // it up again in a tenth of a second, so the page does not tell running and saved conversations apart, and what
  // the console holds is what is in use. Not one that works, asks, has something queued or running in the background,
  // or waits for a restart.
  reap(now = Date.now()) {
    if (this.restarting) return;
    for (const session of this.sessions) {
      if (session.exiting || !session.runtime) continue;
      // (a background shell keeps it: putting it away would end the shell; a restart does not, see shells.js)
      const busy = session.working() || session.runningShells() > 0 || this.requests.has(session) || session.liveFeed?.active;
      if (busy || !this.idleSince.has(session)) { this.idleSince.set(session, now); continue; }
      if (now - this.idleSince.get(session) >= hostTiming.idleMs) {
        try {
          if (!session.flushUnsavedConversation()) continue;
          this.idleSince.delete(session);
          this.closeSession(session, 0);
        } catch (e) { this.log(e, 'put away'); }
      }
    }
  }

  // /cd in one session: it alone starts again, in the new directory, with the state it left.
  relaunch(session, state) {
    this.closeSession(session, RESTART_EXIT_CODE, { restart: true });
    this.launch({ cwd: state.cwd, restart: state }).catch((e) => this.log(e, 'relaunch'));
  }

  // The sessions the page reaches through peer servers (see peers.js), by id: waited for while the console takes
  // them up again (a hand-over, a start after a crash), so that an open page does not take one for gone.
  async waitForPeer(peerId, ms = 8000) {
    const until = Date.now() + ms;
    for (;;) {
      const peer = listPeers().find((p) => p.id === peerId);
      if (peer) return peer;
      if (!(this.recovering || this.launching || Date.now() - this.startedAt < 30_000) || Date.now() > until) return null;
      await sleep(200);
    }
  }

  // ---------------------------------------------------------------- the list of sessions, and bringing them back

  saveRoster() {
    if (this.restarting) return;
    const sessions = [...this.sessions].filter((a) => !a.exiting && a.store).map((a) => ({
      sessionId: a.store.id,
      sessionFile: a.store.file,
      cwd: a.cwd,
      peerId: a.peers?.id || null,
      peerName: a.peers?.name || a.sessionName || null,
      modelOverride: a.runtime?.config.modelOverride ?? null,
      effortOverride: a.runtime?.config.effortOverride ?? null,
      promptOverride: a.runtime?.config.promptOverride ?? null,
      used: a.inUse(),
    }));
    try { writeJson(rosterFile(), { pid: process.pid, at: Date.now(), sessions }, { mode: 0o600 }); } catch (e) { this.log(e, 'roster'); }
  }

  // At the start of the console: the sessions the console before it handed over, or else those it was running when
  // it went away without a word.
  async recover() {
    this.recovering = true;
    try {
      let states = null;
      const handoff = readJson(handoffFile());
      try { fs.rmSync(handoffFile(), { force: true }); } catch { /* read once anyway */ }
      if (handoff && Array.isArray(handoff.states) && Date.now() - handoff.at < hostTiming.handoffMaxAgeMs) {
        states = handoff.states;
        this.restartTimes = (handoff.restarts || []).filter(Number.isFinite);
      } else {
        const roster = readJson(rosterFile());
        if (roster && roster.pid !== process.pid && !alive(roster.pid) && Array.isArray(roster.sessions)) {
          states = roster.sessions.map((s) => ({ ...s, reason: 'the web console started again', restarts: [] }));
        }
      }
      const usable = (states || []).filter((s) => s && typeof s.cwd === 'string' && fs.existsSync(s.cwd));
      for (const state of usable) {
        await this.launch({ cwd: state.cwd, restart: state }).catch((e) => this.log(e, 'recover'));
      }
    } finally {
      this.recovering = false;
      this.saveRoster();
      this.check();
    }
  }

  // ---------------------------------------------------------------- new code: the console restarts

  // Follow the program's source, as a supervised session does (ui/app-reload.js): a change made while a session
  // works is its work, loaded when the sessions are idle; one made while all are idle is loaded once the source has
  // been left alone for a few minutes (a few seconds when there is no session to restart).
  watch() {
    // (the page too: the server serves the page it started with, so that page and API always match; a change of its
    // style alone went unseen, 2026-12-02)
    this.watcher = watchSource(INSTALL_DIR, () => this.noteChange(), { files: /\.(m?js|json|css|html|svg|webmanifest)$/i });
  }

  noteChange({ now = false } = {}) {
    const disk = installedVersion();
    const update = installedByNpm() && disk !== VERSION && isNewer(disk, VERSION) ? disk : null;
    const inTurn = [...this.sessions].some((a) => a.isTurnRunning());
    const quiet = this.sessions.size ? reloadTiming.quietMs + Math.random() * reloadTiming.spreadMs : hostTiming.emptyQuietMs;
    this.source = { key: `${Date.now()}`, inTurn: inTurn || Boolean(this.source?.inTurn) || now, update, quietAt: Date.now() + quiet };
    this.check();
  }

  // A newer console (another version) was started: this one gives way once its sessions are idle.
  requestHandover() { this.noteChange({ now: true }); }

  // New code waiting for the sessions to be idle (the page's notice): the version on disk and what each session that
  // is not idle is busy with. A background agent may run long: the page offers to end it (clearBlockers). Background
  // shells are not in the way: they go on running and the next console takes them over. Null when nothing waits.
  pendingUpdate() {
    const due = this.requests.size || (this.source && this.source.key !== this.failed);
    if (!due) return null;
    const blockers = [...this.sessions].filter((a) => !this.ready(a)).map((a) => ({
      name: a.peerLabel(),
      title: a.sessionLabel() || a.peerLabel(),
      turn: Boolean(a.isTurnRunning()),
      dialog: Boolean(a.dialogs.length),
      queued: a.queue.length,
      background: a.backgroundWork().filter((w) => w.kind === 'agent').map(({ kind, id, label }) => ({ kind, id, label })),
    }));
    return { version: installedVersion() || VERSION, blockers };
  }

  // 结束后台程序并更新: the background agents of the sessions the new code waits for (a turn running goes on: it ends by
  // itself; background shells are not in the way). Returns how many were ended.
  async clearBlockers() {
    let ended = 0;
    for (const session of [...this.sessions].filter((a) => !this.ready(a))) {
      for (const t of session.runtime?.tasks?.running() || []) { session.runtime.tasks.kill(t.id); ended++; }
    }
    this.check();
    return { ended };
  }

  // A session asks for a restart (the Restart tool, /restart, an update): done when all sessions are idle.
  restartFor(session, request) {
    this.requests.set(session, request || {});
    this.check();
  }

  restartWaits(session) { return this.requests.has(session); }

  // Ready for the restart: not working (a turn, a question open, something queued, a background shell or agent). The
  // session that asked is ready once its turn is over: what it queued goes along, and it said what may be stopped.
  ready(session) {
    if (session.exiting) return true;
    if (!session.runtime) return false; // still starting
    if (this.requests.has(session)) return !session.isTurnRunning() && !session.dialogs.length;
    return !session.working() && !session.restartRequest;
  }

  check() {
    if (this.restarting || this.checking || this.updating || this.launching || this.recovering) return;
    clearTimeout(this.timer);
    const sourceDue = this.source && this.source.key !== this.failed;
    if (!this.requests.size && !sourceDue) return;
    if (!this.requests.size && !this.source.inTurn && !this.source.update && Date.now() < this.source.quietAt) {
      this.timer = setTimeout(() => this.check(), this.source.quietAt - Date.now() + 50);
      this.timer.unref?.();
      return;
    }
    const busy = [...this.sessions].filter((a) => !this.ready(a));
    if (busy.length) {
      const names = busy.map((a) => `@${a.peerLabel()}`).join(', ');
      for (const session of this.requests.keys()) {
        if (this.told.get(session) === names) continue;
        this.told.set(session, names);
        session.notice(`The restart waits until ${names} ${busy.length === 1 ? 'is' : 'are'} idle: the web console restarts all its sessions together.`);
      }
      // a turn's end checks again (idle()); a background shell or agent that ends does not
      this.timer = setTimeout(() => this.check(), hostTiming.recheckMs);
      this.timer.unref?.();
      return;
    }
    this.restart().catch((e) => { this.restarting = false; this.log(e, 'restart'); });
  }

  async restart() {
    this.checking = true;
    let check;
    try { check = await runSelfCheck(); } finally { this.checking = false; }
    if (!check.ok) {
      this.failed = this.source?.key ?? null;
      const asked = [...this.requests.keys()];
      this.requests.clear();
      for (const session of this.sessions) {
        session.notice(`The new code of ${APP_NAME} does not start, so the web console was not restarted${asked.includes(session) ? ' (as this session asked)' : ''}:\n${check.output.split('\n').slice(0, 12).join('\n')}\nFix it; the restart follows by itself (or run /restart).`, 'warn');
      }
      return;
    }
    if (this.launching || this.recovering || [...this.sessions].some((a) => !this.ready(a))) { this.check(); return; } // something started meanwhile
    const now = Date.now();
    this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restartTimes.length >= MAX_RESTARTS) {
      this.failed = this.source?.key ?? null;
      this.requests.clear();
      for (const session of this.sessions) session.notice(`The web console restarted ${this.restartTimes.length} times in the last ${Math.round(RESTART_WINDOW_MS / 60_000)} minutes, so it does not restart again by itself now: that looks like a loop. A change after that window loads it, or /restart once it has passed.`, 'warn');
      return;
    }
    this.restarting = true;
    clearTimeout(this.timer);
    const why = this.source?.update ? `updated to ${APP_NAME} ${this.source.update}` : this.source ? 'source changed' : '';
    const asked = [...this.requests.values()][0];
    const states = [];
    for (const session of this.sessions) {
      if (session.exiting) continue;
      const own = this.requests.get(session);
      // the others: why the console restarted (a change of the source, or what another session asked for)
      const request = own || { reason: why || `web console restarted${asked?.reason ? ` (${asked.reason})` : ''}` };
      try { states.push(session.restartState(request, { counts: Boolean(own) })); } catch (e) { this.log(e, 'restart state'); }
    }
    try {
      writeJson(handoffFile(), { at: now, states, restarts: [...this.restartTimes, now] }, { mode: 0o600 });
    } catch (e) {
      this.restarting = false;
      this.requests.clear();
      for (const session of this.sessions) session.notice(`Could not restart the web console: ${e.message}`, 'warn');
      return;
    }
    const closing = [...this.sessions];
    for (const session of closing) {
      try { this.closeSession(session, RESTART_EXIT_CODE, { restart: true }); } catch (e) { this.log(e, 'exit'); }
    }
    await Promise.allSettled(closing.flatMap((s) => [s.runtime?.trace?.flush(), s.store?.flush()]));
    this.restartProcess();
  }

  close() {
    clearTimeout(this.timer);
    clearInterval(this.rosterTimer);
    clearInterval(this.reapTimer);
    clearInterval(this.lagTimer);
    this.lag.disable();
    this.watcher?.close();
  }
}

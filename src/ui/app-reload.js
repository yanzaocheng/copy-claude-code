// The terminal session's process: it follows the program's own source and loads a change by a restart, and installs
// an update from npm (/update). Methods of App (see repl.js). (In the web console its SessionHost does this for all
// of its sessions: web/host.js.)

import { INSTALL_DIR, VERSION, APP_NAME } from '../config.js';
import { canRestart, watchSource, reloadTiming, runSelfCheck } from '../restart.js';
import { installedVersion, installedByNpm, isNewer, checkForUpdate, installUpdate } from '../updater.js';

export const reloadMethods = {
  // Follow the program's own source: a change to it is loaded by a restart, if the new code starts. A change made
  // while a turn of this session runs is its own work, and is loaded when the turn is over. One that arrives while
  // the session is idle was made elsewhere (another session working on the program, an editor), one step of a
  // change that is not finished: it is loaded once the source has been left alone for a few minutes. (Loaded at
  // once, every edit of one session made each of the other open sessions check and restart, into a half-made
  // change: 8 of them, a dozen times in a day's work.)
  startSourceWatch() {
    if (!canRestart() || this.host) return; // (the web console follows the source for all its sessions: web/host.js)
    const k = this.kernel;
    this.sourceWatch = watchSource(INSTALL_DIR, (file) => {
      this.sourceChanged = file || true;
      if (k.isTurnRunning()) this.sourceChangedInTurn = true;
      else this.sourceQuietAt = Date.now() + reloadTiming.quietMs + Math.random() * reloadTiming.spreadMs; // (not all sessions at the same moment)
      // another window (or npm) installed a new version: say so, and load it once this session is idle. In a
      // source checkout a newer version in package.json is a release being made, not an install.
      const disk = installedVersion();
      if (installedByNpm() && disk !== VERSION && isNewer(disk, VERSION) && this.updateRestart !== disk) {
        this.updateRestart = disk;
        this.pendingUpdate = null;
        k.notice(`${APP_NAME} ${disk} was installed (by another window or npm); this one restarts to load it ${k.working() ? 'once its work is done' : 'now'}.`);
      }
      if (!k.isTurnRunning()) this.maybeAutoReload();
    });
  },

  async maybeAutoReload() {
    if (this.host) { this.host.check(); return; } // all the console's sessions restart together, once all are idle
    const k = this.kernel;
    if (!this.sourceChanged || this.updating || this.reloading || k.isTurnRunning() || k.exiting || k.restartRequest || k.dialogs.length || k.queue.length) return;
    if (this.skipAutoReload) { this.skipAutoReload = false; return; } // the user just interrupted: not now
    if (k.restartBlockers().length) return; // looked at again whenever the program is next idle
    clearTimeout(this.reloadTimer);
    const wait = this.updateRestart || this.sourceChangedInTurn ? 0 : this.sourceQuietAt - Date.now(); // (an installed version is complete)
    if (wait > 0) {
      this.reloadTimer = setTimeout(() => this.maybeAutoReload(), wait + 50);
      this.reloadTimer.unref?.();
      this.screen.schedule();
      return;
    }
    const changed = this.sourceChanged;
    const inTurn = this.sourceChangedInTurn;
    this.sourceChanged = null;
    this.sourceChangedInTurn = false;
    this.reloading = true;
    k.flash(this.updateRestart ? `Updated to ${this.updateRestart}: checking it starts, then restarting…` : 'Source changed: checking the new code…');
    let check;
    try { check = await runSelfCheck(); } finally { this.reloading = false; }
    if (k.exiting) return;
    if (!check.ok) {
      k.notice(`The program's source changed but the new code does not start, so it was not restarted:\n${check.output.split('\n').slice(0, 12).join('\n')}\nFix it; the restart follows by itself (or run /restart).`, 'warn');
      return;
    }
    if (k.isTurnRunning() || k.dialogs.length) { this.sourceChanged = changed; this.sourceChangedInTurn = inTurn; return; } // something started meanwhile: later
    const r = k.requestRestart({ reason: this.updateRestart ? `updated to ${APP_NAME} ${this.updateRestart}` : 'source changed', force: true });
    // refused (too many restarts in a row): say so, or later changes would go unloaded without a word
    if (!r.ok) k.notice(`The program's source changed, but it was not restarted to load it: ${r.message.replace(/ That looks like a loop:.*$/, '')} A change after that window loads it, or /restart once it has passed.`, 'warn');
  },

  // /update: a newer version on npm (see updater.js) is installed once no session of this machine is working, and
  // then loaded by a restart (this session's; the others restart when they see the files change).
  async updateFromNpm() {
    const k = this.kernel;
    if (this.updating) { k.notice(`${APP_NAME} ${this.updating} is being installed.`); return; }
    let r;
    try {
      r = await checkForUpdate();
    } catch (e) {
      r = { status: 'failed', error: e.message };
    }
    if (k.exiting) return;
    if (r.status === 'available') {
      if (this.pendingUpdate !== r.version) {
        this.pendingUpdate = r.version;
        this.screen.schedule();
      }
      if (k.working()) k.notice(`${APP_NAME} ${r.version} is out: it is installed as soon as this session's work is done.`);
      await this.maybeInstallUpdate({ force: true });
    } else if (r.status === 'installed') {
      k.notice(`${APP_NAME} ${r.version} is installed already; this session restarts to load it ${k.working() ? 'once its work is done' : 'now'}.`);
      this.updateRestart = r.version;
      if (k.canRestart()) { this.sourceChanged ||= true; if (!k.isTurnRunning()) this.maybeAutoReload(); }
    } else if (r.status === 'failed') {
      k.notice(`Could not update ${APP_NAME}${r.version ? ` to ${r.version}` : ''}: ${r.error}`, 'warn');
    } else {
      k.notice(r.status === 'dev' ? `This copy runs from a source checkout (${INSTALL_DIR}): update it with git.` : `${APP_NAME} ${VERSION} is the latest version.`);
    }
  },

  // Install the version found (pendingUpdate) if nothing is going on: in this session, and in the other sessions
  // of this machine, whose files it replaces under them. Called again when this session's turn ends, and every
  // half minute while another session works.
  async maybeInstallUpdate({ force = false } = {}) {
    const k = this.kernel;
    const version = this.pendingUpdate;
    if (!version || this.updating || k.exiting || k.restartRequest) return;
    if (k.working()) return; // the end of the turn calls this again
    const local = k.peers?.peers() || [];
    const busy = [];
    for (const p of local) if ((await k.peers.status(p)).busy) busy.push(p.name);
    if (this.pendingUpdate !== version || this.updating || k.exiting) return;
    if (busy.length) {
      if (this.updateWaitingFor !== busy.join(',')) {
        this.updateWaitingFor = busy.join(',');
        this.screen.schedule();
        if (force) k.notice(`${APP_NAME} ${version} is installed once @${busy.join(', @')} ${busy.length === 1 ? 'is' : 'are'} done working.`);
      }
      clearTimeout(this.updateRetry);
      this.updateRetry = setTimeout(() => this.maybeInstallUpdate(), 30_000);
      this.updateRetry.unref?.();
      return;
    }
    if (k.working()) return;
    this.updateWaitingFor = null;
    this.updating = version;
    this.screen.schedule();
    let r;
    try {
      r = await installUpdate(version);
    } catch (e) {
      r = { status: 'failed', version, error: e.message };
    } finally {
      this.updating = null;
      this.screen.schedule();
    }
    if (k.exiting) return;
    if (r.status === 'locked') return; // another window is installing it: its files changing tell this one
    if (r.status === 'updated' || r.status === 'installed') {
      this.pendingUpdate = null;
      this.updateRestart = r.version;
      if (k.canRestart()) {
        k.notice(`${APP_NAME} was updated to ${r.version} (from ${VERSION}); restarting to load it. The conversation carries over.`);
        this.sourceChanged = true;
        this.maybeAutoReload();
      } else {
        k.notice(`${APP_NAME} was updated to ${r.version}: restart the program to use it.`);
      }
      return;
    }
    k.notice(`Could not update ${APP_NAME} to ${version}: ${r.error}`, 'warn');
  },
};

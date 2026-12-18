// A session without a screen: its conversation, its turns and all that runs them. What comes in are the user's messages
// and commands (onSubmit, the page's commands: page.js, the other sessions' messages: peers.js); what goes out are
// events (session/events.js) to its views: the terminal (ui/repl.js) and the web console's live view (live-view.js).
// The agent, its runtime and its tools reach it as their io (core/io.js).
//
// Where it runs is its holder's business: the terminal App (ui/repl.js), which owns its process and its screen, or the
// web console's SessionHost (web/host.js), which runs several sessions in its own process. The holder is
//   width                        the columns the session lays its output out for (commands' tables, sub-agents' lines)
//   shared                       the process runs other sessions too (the tools' state is per owner, see runtime.js)
//   restarting                   the process is about to end (what runs is killed at once, not left to end)
//   host                         the web console's SessionHost, or null (io.host)
//   endable                      the page may end the session
//   canRestart()                 whether it can restart (to load new code, or for /cd)
//   restartSession(kernel, req)  restart it now: req {reason, then, continueTurn, cwd, alone} (see handover.js)
//   end(kernel, code)            the session ends (/exit, the page's end): the holder closes it
//   idle(kernel)                 nothing is left to do (a chance to load new code)
//   turnInterrupted?(kernel)     the user stopped a turn
//   restartWaits?(kernel)        a restart of this session waits for others (the web console)
//   update?()                    /update

import fs from 'node:fs';
import path from 'node:path';
import { c, stripAnsi, truncate } from '../ui/ansi.js';
import { SelectDialog } from '../ui/dialogs.js';
import { DOT, toolHeader, modelInfo, resultLines, formatTokens, formatDuration } from '../ui/render.js';
import { buildCommands, shortcutsHelp } from '../ui/commands.js';
import { createRuntime } from '../core/runtime.js';
import { SessionStore, firstUserText, sessionChoices } from '../core/session.js';
import { SessionControl } from '../core/session-control.js';
import { onShellDone, sweepShells, takeShellEvents } from '../core/shells.js';
import { instructionFile } from '../core/context.js';
import { estimateTokens, messageTokens } from '../core/context-meter.js';
import { TOPIC_TITLE_SYSTEM, topicTitlePrompt } from '../core/prompts.js';
import { defaultEffort, quickQuery } from '../providers/api.js';
import { CONFIG_DIR, CLI_NAME } from '../config.js';
import { gatewayLogin, loadGatewayModels, formatUsd } from '../providers/gateway.js';
import { connectedProviders } from '../providers/providers.js';
import { describePause, resumeText, shouldAnnounce } from '../providers/ratelimit.js';
import { resolvePath, displayPath } from '../utils/paths.js';
import { fitImagesIn } from '../utils/images.js';
import { shutdownBackgroundShells, releaseBackgroundShells } from '../tools/bash.js';
import { shutdownInterpreters } from '../tools/code.js';
import { closeBrowserSession } from '../browser/session.js';
import { resolvePeer } from '../remote/peers.js';
import { LiveFeed } from '../remote/live.js';
import { transcriptItems } from '../remote/remote.js';
import { liveView } from './live-view.js';
import { desktopEnabled, sendDesktopNotification } from './desktop-notifications.js';
import { FileIndex } from './file-index.js';
import { appendHistory } from './input-history.js';
// the kernel's other parts, by what they do (their methods are its own: see the end of the class)
import { peerMethods } from './peers.js';
import { remoteMethods } from './page.js';
import { handoverMethods } from './handover.js';

// The title model's answer about the topic (see topicTitlePrompt) as a clean title, or null when it is not
// a new topic or the answer cannot be used. `required`: there is no title yet, so any title will do.
export function parseTopicTitle(answer, { required = false } = {}) {
  const json = /\{[\s\S]*\}/.exec(String(answer ?? ''))?.[0];
  if (!json) return null;
  let data;
  try { data = JSON.parse(json); } catch { return null; }
  if ((!required && data?.isNewTopic !== true) || typeof data?.title !== 'string') return null;
  const title = data.title
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["'`“”‘’「」『』《》\s]+|["'`“”‘’「」『』《》\s.。!！?？,，:：;；]+$/g, '')
    .trim();
  return title ? truncate(title, 40).replace(/\x1b\[0m$/, '') : null;
}

const imageBlock = (img) => ({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } });

function shellSummary({ id, status, exitCode, duration, unread }) {
  const exit = exitCode === null ? '' : ` (exit ${exitCode})`;
  return `Background shell ${id} ${status}${exit} after ${formatDuration(duration)}. ${unread ? `${unread} bytes unread (BashOutput).` : 'No new output.'}`;
}

const VERBS = ['Thinking', 'Pondering', 'Crafting', 'Brewing', 'Computing', 'Conjuring', 'Cooking', 'Musing', 'Noodling', 'Percolating', 'Ruminating', 'Synthesizing', 'Working', 'Tinkering', 'Mulling', 'Deliberating', 'Churning', 'Forging', 'Hatching', 'Simmering'];

// What a holder must have (see the top of this file).
export const HOLDER_MEMBERS = ['width', 'shared', 'restarting', 'host', 'endable', 'canRestart', 'restartSession', 'end', 'idle'];

export class SessionKernel {
  // `driven`: the tests, which drive the session themselves: no peers, no gateway connection, no update checks.
  // `selfCheck` (see selfcheck.js): starts as a session does, so that code only a real start runs is checked too.
  constructor({ flags, cwd, holder, driven = false, selfCheck = false }) {
    this.flags = flags;
    this.cwd = cwd;
    this.holder = holder;
    this.host = holder.host || null;
    this.driven = driven;
    this.selfCheck = selfCheck;
    this.views = []; // what is told about the session's events (see session/events.js)
    this.reportedTasks = new WeakSet();
    // the session's work: what runs, what stops it, what was queued, the questions open (see session-control.js)
    this.control = new SessionControl({ onChange: () => this.changed(), onIdle: () => this.sendWhatWaited() });
    this.active = []; // running tool entries, in call order
    this.pendingToolBlocks = new Map(); // streaming tool_use blocks, by index
    this.open = { text: false, thinking: false }; // the blocks of the model's reply open now
    this.verbose = !!flags.verbose;
    this.verb = 'Thinking';
    this.topic = null; // what the conversation is about now, named by the title model (see refreshTopic)
    this.firstPrompt = null; // the session's first message: the title until there is a topic
    this.topicSeq = 0; // topic requests sent ...
    this.topicApplied = 0; // ... and the newest one whose answer was used
    this.restarts = []; // when this session was restarted lately (carried over by each restart)
    this.restartRequest = null; // {reason, then, continueTurn}: restart as soon as nothing is running
    this.peers = null; // this session as seen by the other sessions on the machine (see peers.js)
    this.turnPeers = []; // tasks from other sessions that the running turn answers: [{msg}]
    this.userSentToPeers = new Set(flags?.restart?.userSentToPeers || []); // ids of messages the user sent to other sessions with @name
    // messages sent to sessions on other computers that may still be answered ('sessionId:messageId' -> when)
    this.sentToRemote = new Map(flags?.restart?.sentToRemote || []);
    this.remote = null; // the connection to the relay, through which the paired computers reach this session (see relay.js)
    // the local web console's live view of this session (sev web, see live.js and web/server.js)
    this.liveFeed = new LiveFeed({
      seed: () => [
        ...transcriptItems(this.agent?.messages || [], { tools: this.runtime?.tools || [], ctx: this.agent?.makeCtx(), cwd: this.cwd, images: true, turns: this.turnMarks }),
        ...(this.seedOutput.length ? [{ k: 'output', lines: this.seedOutput.slice() }] : []),
      ],
      status: () => this.liveStatus(),
    });
    // run by the web console (a 后台会话): only the console shows it, and ends it
    this.hidden = Boolean(this.host);
    this.remoteDialogs = 0;
    this.remoteStarting = null;
    this.seedOutput = []; // lines the page is shown after the conversation when it starts from it (see resumeAfterRestart)
    // Where the turns of the conversation ended, with their "✻ Done at …" lines: [{after, text, msg}] (`msg`: the
    // message the line follows, to find it again when the messages are replaced), and the array they were made on.
    this.turnMarks = [];
    this.marksBase = null;
    this.sessionName = flags?.restart?.peerName || null; // this session's name when the sessions of this computer do not know it (SEV_PEERS=0)
    this.customTitle = null; // the conversation's name given with /rename: the title, instead of the topic
    this.remotePeers = []; // the sessions on the paired computers, as last listed by the relay (see peers.js)
    this.remotePeersAt = 0;
    this.remotePeersLoading = null;
    this.remotePeersTimer = null;
    this.cost = 0; // what this conversation's requests have cost so far (USD at list prices): the footer and /cost
    // (a listing that came in: what the input box suggests after an @ may have changed)
    this.fileIndex = new FileIndex(cwd, () => this.runtime?.config, () => this.emit('suggestions', { files: true }));
    this.storeError = (e, store) => this.notice(`Could not save the conversation to ${store.file} (${e.code || e.message}): it is written again whole before a restart, but /resume may miss what was not saved.`, 'warn');
    this.attachStore(new SessionStore(cwd));
    this.on(liveView(this));
    if (!this.driven && !this.selfCheck && !flags.print) this.on({
      'task-finished': (event) => {
        if (desktopEnabled()) sendDesktopNotification(event).catch(() => {}); // best effort; never break a turn or ring instead
      },
    });
  }

  attachStore(store) {
    // /clear and /resume reuse the runtime owner. Leave the old conversation's shells with that conversation.
    if (this.owner && this.store && this.store.id !== store.id) {
      clearTimeout(this.adoptTimer);
      releaseBackgroundShells(this.owner, this.store.id);
      // A new conversation never inherits a slash-command opt-in to premium processing or workers.
      if (this.runtime?.config) {
        this.runtime.config.tierOverride = null;
        this.runtime.config.delegationOverride = null;
      }
    }
    store.onError = this.storeError;
    store.choicesOf = () => sessionChoices(this.runtime?.config);
    this.store = store;
    return store;
  }

  // /model, /effort: this conversation's choice, written to its own file (never a default for the others).
  saveChoices() { this.store?.saveChoices(); }

  // A conversation opened again continues with its own model and effort. --model / --effort given for this run win;
  // a model whose provider is no longer connected gives way to the default.
  restoreChoices(saved) {
    if (!saved) return;
    const cfg = this.config;
    if (saved.modelChoice && !this.flags.model) {
      try {
        if (cfg.providerConnected(cfg.resolveModel(saved.modelChoice).provider)) cfg.modelOverride = saved.modelChoice;
      } catch { /* not a model any more: the default */ }
    }
    // (a 24-hour persistent window is chosen again for a session, never carried into a later one)
    if (!this.flags.effort) cfg.effortOverride = saved.effortChoice && saved.effortChoice !== 'persistent' ? saved.effortChoice : null;
    cfg.effortBoost = null;
  }

  // Whether this session can restart (to load new code, or for /cd): under the supervisor, or in the web console.
  canRestart() { return Boolean(this.holder.canRestart()); }
  // Whether the conversation is being worked on, not only looked at: a session the web console took up because its
  // conversation was opened is not, until it runs a turn (`used`, carried over by a restart).
  inUse() { return !this.holder.shared || Boolean(this.used); }
  get width() { return this.holder.width; }

  // ---------------------------------------------------------------- lifecycle

  // Up to where the session can take messages: its peer server (the tools it gets depend on it, see runtime.js),
  // the runtime, the commands. Then the holder's views listen, and resume() and begin() follow.
  async start() {
    if (this.exiting) return;
    await this.startPeer();
    if (this.exiting) return;
    const runtime = await createRuntime({ cwd: this.cwd, flags: this.flags, io: this, sessionId: this.store.id });
    if (this.exiting) {
      this.closeRuntime(runtime); // close could not clean up the runtime while it was still being built
      return;
    }
    this.runtime = runtime;
    // The conversation's id, sent to the gateway with each request (see streamMessage); it follows /clear and /resume.
    Object.defineProperty(this.runtime.config, 'sessionId', { get: () => this.store.id, configurable: true });
    this.stopShellEvents = onShellDone(this.owner, () => this.showShellEvents());
    // Every request's cost (the conversation's, its sub-agents', side queries'), kept with the session.
    this.runtime.config.onCost = (usd) => {
      this.cost += usd;
      this.store.setCost(this.cost);
      this.changed();
    };
    this.commands = buildCommands(this);
    // The window of the model in use may come from the gateway's model list (see Config.resolveModel): asked for now,
    // so that the footer shows it before the first request.
    // not in the self-check a restart runs first: that would ask the gateway once more for every restart
    if (!this.driven && !this.selfCheck) loadGatewayModels(this.runtime.config).then(() => this.changed());
    // background shells nobody took up (a session that crashed, or was never opened again): ended after a while
    if (!this.selfCheck) setTimeout(() => sweepShells().catch(() => {}), 30_000).unref?.();
  }

  // The conversation it goes on with: the one a restart left, --resume's, or the one picked (-r).
  async resume() {
    const restart = this.flags.restart || null;
    const resumable = Boolean(restart?.sessionFile && fs.existsSync(restart.sessionFile));
    const skipped = this.config.settings.projectTrust;
    if (skipped?.needed && (!restart || restart.changedDirectory)) {
      const kinds = { mcp: 'MCP servers', hooks: 'hooks', env: 'env' };
      const what = Object.entries(kinds).map(([k, label]) => [label, skipped.items.filter((i) => i.kind === k).map((i) => i.name)]).filter(([, n]) => n.length).map(([label, n]) => `${label} ${n.join(', ')}`).join('; ');
      this.notice(`This project's ${what} are off: the project is not trusted (yet). If it is yours or you trust it, /trust turns them on.`, 'warn');
    }
    if (restart) await this.resumeAfterRestart(restart, resumable);
    else if (this.flags.resumeFile) await this.loadSession(this.flags.resumeFile, this.flags.resumeId);
    else if (this.flags.resume) await this.commands.get('resume').run('');
    if (this.exiting) return;
    if (!restart && this.flags.name?.trim()) this.renameSession(this.flags.name); // --name, as /rename does
    this.autoStartRemote(restart);
  }

  // What it does first: go on after a restart, the prompt given on the command line, or /connect when nothing is
  // configured yet. From then on it follows this computer's pairings.
  begin(initialPrompt) {
    const restart = this.flags.restart || null;
    if (restart) this.continueAfterRestart(restart);
    else if (initialPrompt?.trim()) this.onSubmit(initialPrompt, initialPrompt);
    // Nothing configured yet (no gateway login, no provider): /connect, where the gateway comes first.
    else if (!gatewayLogin(this.config.gatewayUrl) && !connectedProviders().length) {
      Promise.resolve(this.commands.get('connect').run('')).catch((e) => this.logError(e)).finally(() => { this.changed(); this.sendWhatWaited(); });
    }
    if (!this.driven) {
      // connected or not as this computer's pairings change (/pair or /devices in another window, the web console)
      this.loginTimer = setInterval(() => this.syncRemote(), 10_000);
      this.loginTimer.unref?.();
    }
  }

  // The session asks to end (/exit, the page's end): its holder closes it.
  exit(code = 0) { this.holder.end(this, code); }

  // The holder ends the session: what runs stops, its tools' processes end (or keep running for the next process to
  // take up: `restart`), its connections close. Returns {farewell: lines to leave in the terminal, settled: a
  // promise of the relay connection's end, or null}.
  close({ code = 0, restart = false } = {}) {
    if (this.exiting) return { farewell: [], settled: null };
    this.exiting = true;
    this.exitCode = code;
    this.controller?.abort();
    this.closeRuntime(this.runtime, { restart });
    this.peers?.close();
    this.liveFeed?.close();
    clearInterval(this.remotePeersTimer);
    clearInterval(this.loginTimer);
    this.pairing?.abort();
    const settled = Promise.allSettled([this.remote?.close(), this.runtime?.trace?.flush(), this.store?.flush()]);
    const farewell = [];
    const agent = this.runtime?.agent;
    const u = agent?.totalUsage();
    if (!restart && u?.requests) {
      farewell.push(c.dim(`Total usage: ${formatTokens(u.input + u.cacheRead + u.cacheWrite)} input (${formatTokens(u.cacheRead)} cached), ${formatTokens(u.output)} output, ${u.requests + u.compactions} requests`));
    }
    if (!restart && agent?.messages.length) farewell.push(c.dim(`Resume this session with: ${CLI_NAME} --resume ${this.store.id}`));
    return { farewell, settled };
  }

  // /update: the holder installs it (the web console's page may not send it).
  updateFromNpm() {
    if (this.holder.update) return this.holder.update();
    this.notice('Update Sev from the terminal (/update) or the web console\'s version button.');
    return undefined;
  }

  // The session's state changed (busy, a dialog, the cost…): what shows it is drawn again.
  changed() {
    this.emit('change');
  }

  get agent() { return this.runtime?.agent; }

  // The state of the session's work, read here as it always was; started and ended only through this.control.
  get busy() { return this.control.busy; }

  get turnStarting() { return this.control.starting; }

  get controller() { return this.control.controller; }

  get queue() { return this.control.queue; }

  get dialogs() { return this.control.dialogs; }

  get status() { return this.control.status; } // what the spinner says instead of the verb (compacting)

  set status(v) { this.control.status = v; }

  get rateWait() { return this.control.rateWait; }

  set rateWait(v) { this.control.rateWait = v; }

  get turnStart() { return this.control.startedAt; }

  get turnTokens() { return this.control.tokens; }

  set turnTokens(v) { this.control.tokens = v; }

  get owner() { return this.runtime?.config?.owner; }

  get config() { return this.runtime.config; }

  isTurnRunning() { return this.control.running; }

  // What the session is about now: the current model named the topic last, or else the first thing asked
  // (kept when the conversation is compacted afterwards). Cleared by /clear, replaced by /resume.
  sessionLabel() {
    if (this.customTitle) return this.customTitle;
    if (this.topic) return this.topic;
    if (!this.firstPrompt) {
      const first = this.agent?.messages.find((m) => m.role === 'user' && firstUserText(m));
      this.firstPrompt = first ? firstUserText(first) : null;
    }
    return this.firstPrompt;
  }

  // The newest message the user typed in this conversation (not a tool result, a reminder or a summary).
  latestPrompt() {
    const messages = this.agent?.messages || [];
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== 'user') continue;
      const text = firstUserText(messages[i]);
      if (text && !text.startsWith('This session is being continued')) return text;
    }
    return null;
  }

  // Keep the title on the topic of the conversation: ask the current model, in the background, whether
  // `message` starts a new topic and what to call it (as the official client does). Nothing waits for the
  // answer, and when there is none (a rate limit, no network) the title just stays as it is.
  refreshTopic(message) {
    const text = String(message ?? '').trim();
    if (!text || this.customTitle || /^(1|true|yes)$/i.test(this.config.env.SEV_DISABLE_TOPIC_TITLE || '')) return;
    const store = this.store;
    const seq = ++this.topicSeq;
    const current = this.topic;
    quickQuery(this.config, {
      model: this.config.model, system: TOPIC_TITLE_SYSTEM, prompt: topicTitlePrompt(current, text.slice(0, 2000)), maxTokens: 2048,
    }).then((answer) => {
      // another session meanwhile, or an answer about a newer message already in use
      if (store !== this.store || this.exiting || seq < this.topicApplied) return;
      const title = parseTopicTitle(answer, { required: !current });
      if (!title) return;
      this.topicApplied = seq;
      if (title === this.topic) return;
      this.topic = title;
      store.setTopic(title);
      this.changed();
    }, () => { /* only the title: not worth a word */ });
  }

  // `restart`: the session goes on in a next process (a restart, the web console taking up new code, a /cd, the move
  // into the console): its background shells keep running for it to take up (shells.js); else they end with it.
  closeRuntime(runtime, { restart = false } = {}) {
    this.stopShellEvents?.();
    // In the console process, no owner means there is nothing to clean up, not every session. And there nothing
    // blocks: the process goes on with the other sessions (a supervised session kills before it exits).
    // (but when the console itself restarts, its process exits right after: killed before that, or left running)
    const shared = Boolean(this.holder.shared);
    const owner = runtime?.config?.owner;
    const sync = !shared || Boolean(this.holder.restarting);
    if (owner) {
      if (restart && this.store?.id) releaseBackgroundShells(owner, this.store.id);
      else shutdownBackgroundShells(owner, { sync });
      shutdownInterpreters(owner, { sync });
    }
    clearTimeout(this.adoptTimer);
    if (shared && owner) closeBrowserSession(owner);
    runtime?.tasks?.killAll();
    runtime?.mcp?.close({ sync });
    runtime?.releaseSession?.();
  }

  // `view`: handlers by event type. Returns what stops it.
  on(view) {
    this.views.push(view);
    return () => { this.views = this.views.filter((v) => v !== view); };
  }

  // Each view in turn; one that fails is told about and does not stop the others, nor the session (a tool's result
  // must not turn into an error because a view could not draw it).
  emit(type, payload = {}) {
    for (const view of this.views) {
      const handler = view[type];
      if (typeof handler !== 'function') continue;
      try { handler.call(view, payload); } catch (e) { this.viewFailed(e, type); }
    }
  }

  viewFailed(e, type) {
    if (this.reportingViewError) return;
    this.reportingViewError = true;
    try { this.notice(`Could not show a ${type} event: ${e?.message || e}`, 'error'); } finally { this.reportingViewError = false; }
  }

  // What the session says that is not the conversation itself (a command's answer, the line under a turn), laid out
  // for this.width: in the terminal, and on the web console's page.
  print(...items) {
    this.emit('output', { items });
  }

  // A message of the user in the transcript (typed in the terminal, sent from the page, or by another session).
  echoUser(text) {
    this.emit('user', { text: String(text) });
  }

  interrupt() { this.control.interrupt(); }

  // `quiet`: do not print the transcript (a restart: it is still on screen).
  suggest(text, cursor, { quiet = false } = {}) {
    if (text.startsWith('/') && !/\s/.test(text) && cursor === text.length) {
      const q = text.slice(1).toLowerCase();
      const all = [...this.commands.values()].filter((cmd) => !cmd.hidden);
      const pref = all.filter((cmd) => cmd.name.startsWith(q) || cmd.aliases?.some((a) => a.startsWith(q)));
      const incl = q ? all.filter((cmd) => !pref.includes(cmd) && cmd.name.includes(q)) : [];
      const items = [...pref, ...incl].map((cmd) => ({
        value: '/' + cmd.name,
        label: '/' + cmd.name + (cmd.argHint ? ' ' + cmd.argHint : ''),
        description: cmd.description,
        submitOnEnter: !cmd.argRequired,
      }));
      if (items.length === 1 && items[0].value === text && !items[0].submitOnEnter) return null;
      return { items, from: 0, to: text.length };
    }
    // One `@` namespace serves both files and sessions. A quoted token is a file path; session names are
    // never quoted because cleanName() removes spaces from them.
    const before = text.slice(0, cursor);
    const m = /(^|\s)@(?:"([^"@]*)|([^\s@"]*))$/.exec(before);
    if (!m) return null;
    const quoted = m[2] !== undefined;
    const q = quoted ? m[2] : m[3];
    const fileQuery = q.replace(/^\.\/+/, '');
    const filePrefix = q.startsWith('./') ? './' : '';
    const files = this.fileIndex.search(fileQuery);
    const peerResult = quoted ? null : this.peerSuggestions(q, cursor, m.index === 0 && !m[1], { quiet: true });
    const peers = peerResult?.items || [];
    const peerRefs = new Set(peers.map((item) => item.value.slice(1)));
    // A name with spaces has to be quoted for the mention to be read back as one file. A directory
    // leaves the quote open, so that completion goes on inside it. When a file and session have the
    // same name, the file completion uses ./ so the session-priority submit rule cannot misroute it.
    const fileItems = files.map((f) => {
      const conflict = !quoted && !filePrefix && peerRefs.has(f);
      const ref = conflict ? `./${f}` : `${filePrefix}${f}`;
      const value = quoted || /\s/.test(f) ? (f.endsWith('/') ? `@"${ref}` : `@"${ref}"`) : '@' + ref;
      return {
        value,
        label: conflict ? `@./${f}` : f,
        description: f.endsWith('/') ? 'directory' : 'file',
        noSpace: f.endsWith('/'),
      };
    });
    const items = [...peers, ...fileItems];
    if (!items.length) {
      if (!q && m.index === 0 && !m[1] && !quiet && !this.fileIndex.loading) this.flash(this.remote ? 'No file or session is available here or on your paired computers' : 'No file or other session is available on this computer');
      return null;
    }
    return { items, from: cursor - q.length - (quoted ? 2 : 1), to: cursor };
  }

  // `display`: how the message shows in the transcript when that is not `value` (a quote shows its first lines).
  onSubmit(value, raw, images = [], display = undefined, parts = null) {
    const text = value.trim();
    if (!text) { this.changed(); return; }
    appendHistory(this.cwd, raw, parts);
    if (this.sendTypedToPeer(text)) return;
    if (this.isTurnRunning() && !this.modelSwitchAtPause(text)) {
      if (text.startsWith('/')) { this.notice('Wait for the current task to finish (or press Esc) before running commands.', 'warn'); return; }
      this.control.enqueue({ text: value, images, ...(display ? { display } : {}) });
      return;
    }
    if (images.length) { this.startTurn(value, { images, display }); return; }
    if (text === '?') { this.print(shortcutsHelp()); return; }
    if (raw.startsWith('!')) { this.runBashMode(value.slice(1).trim()); return; }
    if (raw.startsWith('#')) { this.addMemory(value.slice(1).trim()); return; }
    if (text.startsWith('/')) {
      const [name, ...rest] = text.slice(1).split(/\s+/);
      const args = text.slice(1 + name.length).trim();
      const cmd = this.commands.get(name.toLowerCase()) || [...this.commands.values()].find((x) => x.aliases?.includes(name.toLowerCase()));
      if (cmd) {
        this.echoUser(text);
        // (what was typed during a command's checks goes out when the command is over: see SessionControl.run's idle)
        Promise.resolve(cmd.run(args, rest)).catch((e) => this.logError(e)).finally(() => { this.changed(); this.sendWhatWaited(); });
        return;
      }
      if (!/^\/[\w:-]+$/.test(text.split(/\s/)[0])) { this.startTurn(value, { display }); return; } // e.g. a path like /usr/bin
      this.notice(`Unknown command: /${name}. Type / and press Tab for the list of commands, or /help.`, 'warn');
      return;
    }
    this.startTurn(value, { display });
  }

  // /model while the turn's request is paused for a rate limit: the one command that runs in a turn. The request
  // then goes on with the model chosen instead of waiting hours for the limit of the other (the user had to stop
  // the turn, change the model and say "go on" for that).
  modelSwitchAtPause(text) {
    return /^\/model(?:\s|$)/i.test(text) && this.agent.pausedForLimit;
  }

  // Where a mentioned path is (null when there is no such file): relative to the project root, which is
  // where the autocomplete lists files from, or else relative to where the shell is now (a `cd` in a
  // Bash tool call moves that). Nothing at all is not a path: it would mean the directory itself.
  resolveMention(ref) {
    if (!ref.trim()) return null;
    for (const base of [this.cwd, this.agent.cwd]) {
      const file = resolvePath(ref, base);
      if (fs.existsSync(file)) return file;
    }
    return null;
  }

  // The file a mention `@...` stands for. A quoted name is exactly what is inside the quotes. A plain name
  // that exists as written is that file; otherwise the punctuation prose puts behind a mention ("see
  // @a.js, then", "(@a.js)") is not part of it.
  mentionedFile(token) {
    if (token.startsWith('"')) return this.resolveMention(token.slice(1, -1));
    return this.resolveMention(token) || this.resolveMention(token.replace(/[,.;:!?)]+$/, ''));
  }

  // Expand @file mentions into attached file contents, like Claude Code: what the model would have
  // seen had it called Read itself. Going through the Read tool is what keeps this honest: binary files
  // are refused, images become images, and the file is recorded as read, as only partly read when it
  // was cut (so Write will not overwrite lines the model was never shown).
  async attachments(text) {
    const blocks = [];
    const seen = new Set();
    const read = this.runtime.tools.find((t) => t.name === 'Read');
    const skipped = (file, why) => this.print(c.dim(`  ⎿  Skipped ${displayPath(file, this.cwd)}: ${why}`));
    const localPeers = this.peers?.peers() || [];
    for (const m of text.matchAll(/(?:^|\s)@("[^"]+"|[^\s"]+)/g)) {
      const token = m[1];
      const peerRef = token.startsWith('"') ? null : token.replace(/[,.;:!?)]+$/, '');
      const peer = peerRef ? resolvePeer(localPeers, this.remotePeers, peerRef, { ids: false }) : null;
      if (peer?.peer || peer?.ambiguous) continue; // a peer wins over a same-named file; use @./name for the file
      const file = this.mentionedFile(token);
      if (!file || seen.has(file)) continue; // @someone, @..., a file that is not there: not a mention
      seen.add(file);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (st.isDirectory()) {
        let entries;
        try {
          const all = fs.readdirSync(file, { withFileTypes: true });
          entries = all.slice(0, 200).map((e) => (e.isDirectory() ? e.name + '/' : e.name));
          if (all.length > 200) entries.push(`(${all.length - 200} more entries not shown)`);
        } catch (e) { skipped(file, e.message); continue; }
        blocks.push({ type: 'text', text: `<system-reminder>Called the Bash tool with the following input: {"command":"ls ${file}"}\nResult:\n${entries.join('\n')}</system-reminder>` });
        this.print(c.dim(`  ⎿  Listed directory ${displayPath(file, this.cwd)}/`));
        continue;
      }
      if (!read || !st.isFile()) continue;
      const isImage = /\.(png|jpe?g|gif|webp)$/i.test(file);
      if (!isImage && st.size >= 512 * 1024) { skipped(file, `${Math.round(st.size / 1024)}KB is too large to attach; ask for the part you need`); continue; }
      const input = { file_path: file, limit: 2000 };
      let result;
      try { result = await read.call(input, this.agent.makeCtx()); } catch (e) { skipped(file, e.message); continue; }
      if (result.isError) { skipped(file, String(result.content).split('\n')[0]); continue; }
      blocks.push(typeof result.content === 'string'
        ? { type: 'text', text: `<system-reminder>Called the Read tool with the following input: ${JSON.stringify(input)}\nResult of calling the Read tool:\n${result.content}</system-reminder>` }
        : { type: 'text', text: `<system-reminder>The user attached ${file}:</system-reminder>` });
      if (typeof result.content !== 'string') blocks.push(...result.content);
      this.print(c.dim(`  ⎿  ${result.display?.summary || 'Read'}: ${displayPath(file, this.cwd)}`));
    }
    return blocks;
  }

  // `topic`: what to name the conversation's topic after (default: the message as shown).
  // `peers`: tasks of other sessions that this turn answers.
  async startTurn(prompt, { echo = true, display, images = [], topic, peers = [], task } = {}) {
    // Claim the turn synchronously. attachments() below awaits filesystem work, and a second
    // submit can otherwise enter here before runAgent() has a chance to start the work.
    if (!this.control.claim()) {
      this.control.enqueue({ text: prompt, images, display: display ?? prompt, peer: peers.length === 1 ? peers[0] : null });
      return;
    }
    this.verb = VERBS[Math.floor(Math.random() * VERBS.length)];
    if (echo) this.echoUser(display ?? prompt);
    this.refreshTopic(topic ?? display ?? prompt);
    let content;
    try {
      const sources = images.map((i) => i.source).filter(Boolean);
      content = [
        { type: 'text', text: prompt },
        ...images.map(imageBlock),
        ...(sources.length ? [{ type: 'text', text: `(The attached image${sources.length === 1 ? ' is the file' : 's are the files'} ${sources.join(', ')})` }] : []),
        ...(await this.attachments(prompt)),
        ...(await this.peerMentions(prompt)),
      ];
      await fitImagesIn(content); // a dropped or attached image file at full size would be refused later
    } catch (e) {
      this.logError(e); // nobody awaits this method: an error left to escape would end the program
      this.control.release();
      return;
    }
    await this.runAgent(content, { peers, claimed: true, task });
  }

  // The status line under each answer: "✻ Done at 14:05 · worked 1m 3s · $0.12 (total $3.40) · ctx 45k/1M · opus-5-5 max".
  doneText() {
    const at = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
    const parts = [`✻ Done at ${at}`, `worked ${formatDuration(Date.now() - this.turnStart)}`];
    const spent = this.cost - (this.turnCostStart || 0);
    if (spent > 0) parts.push(this.cost > spent + 0.005 ? `${formatUsd(spent)} (total ${formatUsd(this.cost)})` : formatUsd(spent));
    try {
      const cfg = this.config;
      const k = (n) => formatTokens(n).replace(/\.0([kM])$/, '$1');
      parts.push(`ctx ${k(this.agent.contextEstimate)}/${k(cfg.model.contextWindow)}`);
      const { model, effort } = modelInfo(cfg);
      const level = effort || defaultEffort(cfg.model, cfg);
      parts.push(level ? `${model} ${level}` : model);
    } catch { /* no model information: the time and the cost are enough */ }
    return parts.join(' · ');
  }

  // A turn ended with `text` under its answer: kept with the conversation, so that the web console shows it again
  // when it rebuilds the view from the messages (a reload, a restart of the session or of the console).
  markTurn(text) {
    const msgs = this.agent?.messages || [];
    if (!msgs.length) return;
    if (this.marksBase !== msgs) { this.marksBase = msgs; this.turnMarks = this.turnMarks.filter((m) => msgs[m.after - 1] === m.msg); }
    this.turnMarks.push({ after: msgs.length, text, msg: msgs[msgs.length - 1] });
    this.store.turnEnd(msgs.length, text);
  }

  // A short message about something the user just did (a paste, a copy, a completion with nothing to offer): a
  // line of its own, as there is no footer to show it in.
  flash(text, kind = 'info') {
    this.notice(text, kind);
  }

  // Completion is a task boundary, not a change to idle. A worker report or a restart
  // may resume the same task. Never forward a prompt, answer or error to a lock screen.
  reportTaskEnd(result, error, signal) {
    const task = this.agent?.lastTask;
    if (!task || this.reportedTasks.has(task) || this.exiting || this.selfCheck || signal.aborted || this.restartRequest?.continueTurn ||
        result?.interrupted || result?.rejected || task.phase === 'waiting_agent' || task.phase === 'cancelled') return;
    let status;
    if (task.phase === 'paused') status = 'attention';
    else if (error || task.phase === 'failed') status = 'failed';
    else if (result && task.phase === 'completed') {
      status = result.incomplete || ['pending', 'failed', 'blocked', 'unverified'].includes(task.verification?.status) ? 'attention' : 'completed';
    } else return;
    this.reportedTasks.add(task);
    this.emit('task-finished', { id: task.id, status, sessionId: this.store.id, hosted: Boolean(this.host),
      dir: path.basename(this.store.dir), project: path.basename(this.cwd) || 'Sev' });
  }

  // `claimed`: the turn startTurn claimed (see SessionControl.claim).
  async runAgent(content, { peers = [], claimed = false, task } = {}) {
    this.used = true; // (see inUse)
    this.turnCostStart = this.cost;
    this.verb = VERBS[Math.floor(Math.random() * VERBS.length)];
    let result = null;
    let error = null;
    // (what waited is sent when the work ends: see SessionControl.run)
    await this.control.run({ claimed }, async (signal) => {
      this.turnPeers.push(...peers);
      try {
        result = await this.agent.run(content, { signal, task });
        if (result.interrupted) {
          this.flushStreaming();
          this.flushActive(true);
          this.print(resultLines([c.red('Interrupted by user')]), '');
          if (this.restartRequest) {
            this.restartRequest = null;
            this.notice('The restart was cancelled with the turn. Run /restart to load the new code.');
          }
          this.holder.turnInterrupted?.(this);
        }
      } catch (e) {
        error = e;
        this.flushStreaming();
        this.logError(e);
      } finally {
        this.flushStreaming();
        this.flushActive(true);
        // When the answer came and how long the turn took, under the answer (the user asked for the time, 2026-11-21),
        // with what there is no footer for: the cost, the context in use, the model.
        if (result && !result.interrupted && !error && this.agent.lastTask?.phase === 'waiting_agent') {
          this.notice('Waiting for background work. Results will resume this task automatically.');
        } else if (result && !result.interrupted && !error && !result.rejected) {
          const text = this.doneText();
          this.print(c.dim(text), '');
          this.markTurn(text);
        }
        this.answerPeers(result, error);
        this.reportTaskEnd(result, error, signal);
      }
    }).catch((e) => this.logError(e)); // (refused: other work holds the session, which is a bug to show)
  }

  // The app has stopped being busy (a turn, a compaction, a command): send what was typed in the
  // meantime as the next turn, or else tell the model about background agents that finished after the
  // last check. Everything that makes the app busy has to end with this, or what waited stays queued.
  sendWhatWaited() {
    if (this.isTurnRunning() || this.exiting) return;
    // A restart that was asked for goes first; what waited is carried over and sent by the new process.
    if (this.restartRequest) { this.restartNow(); return; }
    this.showShellEvents(); // no next tool step (including cancellation): tell the user, never start a report
    if (this.queue.length) {
      const next = this.queue.splice(0);
      this.startTurn(next.map((q) => q.text).join('\n\n'), {
        images: next.flatMap((q) => q.images),
        display: next.map((q) => q.display ?? q.text).join('\n\n'),
        peers: next.map((q) => q.peer).filter(Boolean),
      });
    } else if (this.agent.notifications.length) {
      this.runReport();
    } else {
      this.holder.idle?.(this); // (a chance to load new code)
    }
  }

  runReport() {
    const { content, task } = this.agent.nextReport();
    this.runAgent(content, { task });
  }

  // Unlike background agents, a server exit is never permission to resume a goal. Keep events for the current
  // task until its next tool step; all others (including those left at the end of a turn) are view-only.
  showShellEvents() {
    if (this.exiting || this.restartRequest || this.turnStarting || !this.owner) return;
    const task = this.agent?.task;
    const pending = takeShellEvents(this.owner, this.store.id, (id) => !id || id !== task?.id);
    for (const event of pending) {
      const line = `${shellSummary(event)} No new model turn was started.`;
      this.notice(line, event.exitCode === 0 ? 'info' : 'warn');
      // A hosted session may have no viewer at the time. Keep recent notices for the page's next snapshot.
      this.seedOutput = [...this.seedOutput, line].slice(-20);
    }
    if (pending.length) this.changed();
  }

  takeShellResults() {
    const task = this.agent?.task;
    // takeQueued is also called after a final answer (waiting_model), where even one block would buy
    // another request. Only piggyback on an existing tool-result step, scoped to the original task id.
    if (!this.owner || !task?.id || !['waiting_tools', 'waiting_agent', 'waiting_user'].includes(task.phase)
      || this.exiting || this.controller?.signal.aborted || task.signal?.aborted) return [];
    return takeShellEvents(this.owner, this.store.id, (id) => id === task.id)
      .map((event) => ({ type: 'text', text: `<system-reminder>${shellSummary(event)}</system-reminder>` }));
  }

  // A background agent ended. If nothing is running, start a turn so the model sees its
  // report right away; otherwise the running turn picks it up at its next step.
  backgroundTaskDone(task) {
    const secs = Math.round((task.ended - task.started) / 1000);
    const color = task.status === 'completed' ? c.green : c.red;
    this.print(`${color(DOT)} ${c.bold('Background agent')} ${task.id} ${c.dim(`"${task.description}"`)} ${task.status} ${c.dim(`(${formatDuration(secs * 1000)})`)}`, '');
    if (!this.isTurnRunning() && !this.exiting && this.agent.notifications.length) this.runReport();
    else this.changed();
  }

  async runBashMode(command) {
    if (!command) return;
    this.print(c.magenta('! ') + command);
    const tool = this.runtime.tools.find((t) => t.name === 'Bash');
    await this.control.run({ status: 'Running' }, (signal) => this.bashModeCommand(tool, command, signal)).catch((e) => this.logError(e));
  }

  async bashModeCommand(tool, command, signal) {
    const ctx = this.agent.makeCtx(signal);
    const entry = { tool, input: { command }, status: 'running', progress: '', sub: [], subCount: 0, ctx, started: Date.now() };
    this.active.push(entry);
    let result;
    try {
      ctx.onProgress = (p, meta) => { entry.progress = p; entry.progressLines = meta?.lines; };
      result = await tool.call({ command }, ctx);
    } catch (err) {
      const partial = stripAnsi(err?.partialOutput ?? entry.progress ?? '').replace(/\r\n/g, '\n').trimEnd(); // all of it, not just the end the progress shows
      result = { isError: true, content: `${partial ? partial + '\n' : ''}Interrupted by user`, interrupted: true };
    }
    this.active = this.active.filter((e) => e !== entry);
    const out = typeof result.content === 'string' ? result.content : '';
    let lines = out.split('\n');
    if (lines.length > 40) lines = [...lines.slice(0, 20), c.dim(`… +${lines.length - 40} lines`), ...lines.slice(-20)];
    this.print(resultLines(lines.map((l) => (result.isError && l === lines[lines.length - 1] ? c.red(l) : c.dim(l)))), '');
    this.agent.pushMessage({
      role: 'user',
      content: [{ type: 'text', text: `<bash-input>${command}</bash-input>\n<bash-stdout>${out}</bash-stdout>\n<system-reminder>The user ran this command directly in bash mode. Take its output into account in later answers.</system-reminder>` }],
    });
  }

  addMemory(text) {
    if (!text) return;
    const files = {
      project: instructionFile(this.cwd),
      local: instructionFile(this.cwd, true),
      user: instructionFile(CONFIG_DIR),
    };
    this.showDialog(new SelectDialog({
      title: 'Save memory',
      body: [c.dim(truncate(text, this.width - 10))],
      question: 'Where should this memory be saved?',
      color: c.blue,
      options: [
        { label: `Project memory  ${c.dim(displayPath(files.project, this.cwd))}`, value: 'project', description: 'Checked in and shared with your team' },
        { label: `Project memory (local)  ${c.dim(displayPath(files.local, this.cwd))}`, value: 'local', description: 'Just for you in this project' },
        { label: `User memory  ${c.dim(displayPath(files.user, this.cwd))}`, value: 'user', description: 'Your instructions for all projects' },
      ],
    })).then((choice) => {
      if (!choice) return;
      const file = files[choice];
      // This runs outside any handler: an error here (a read-only directory) would end the program.
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        let existing = '';
        try { existing = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
        fs.appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}- ${text}\n`);
        // The system prompt stays as it is until the conversation starts over (/clear or a compaction): a prompt
        // that changes in the middle of it cannot be read from the prompt cache.
        this.runtime.deferSystemPromptRefresh();
        this.print(resultLines([c.dim(`Saved to ${displayPath(file, this.cwd)} · the model sees it from the next /clear or /compact`)]));
      } catch (e) {
        this.notice(`Could not save the memory to ${displayPath(file, this.cwd)}: ${e.message}`, 'error');
      }
    });
  }

  // `quiet`: do not print the transcript (a restart: it is still on screen).
  async loadSession(file, id, { quiet = false, reset = false, signal, choices = true } = {}) {
    const loaded = await this.runtime.useSession(id, async () => {
      const data = await SessionStore.loadAsync(file);
      signal?.throwIfAborted();
      if (this.exiting) throw new Error('Session closed during resume');
      return data;
    });
    if (this.exiting) return;
    if (reset) this.agent.resetConversation();
    // (a restart brings back the choices the process before had in memory, newer than the file's: see handover)
    if (choices) this.restoreChoices(loaded.choices);
    this.previousSession = null; // the conversation before a /clear: resuming another one ends the offer
    this.seedOutput = [];
    this.attachStore(new SessionStore(this.cwd, id));
    this.adoptShells(id);
    this.store.choicesJson = loaded.choices ? JSON.stringify(loaded.choices) : null;
    this.runtime.trace?.setSessionId(id);
    this.topic = loaded.topic;
    this.customTitle = loaded.name;
    // a conversation that was given a name brings it back: the other sessions reach this one by it again
    if (loaded.name && loaded.name !== this.peerLabel()) {
      if (this.peers) this.peers.setName(loaded.name);
      else this.sessionName = loaded.name;
      this.remote?.flush();
    }
    this.firstPrompt = loaded.title;
    this.cost = loaded.cost;
    this.agent.cache.clockUntil = this.store.cacheUntil = loaded.cacheUntil;
    this.agent.messages = loaded.messages;
    this.marksBase = loaded.messages;
    this.turnMarks = (loaded.turns || []).map((t) => ({ ...t, msg: loaded.messages[t.after - 1] }));
    this.agent.restoreFileState(loaded.messages, loaded.times);
    this.agent.lastActivityAt = loaded.lastAt; // a long pause before this turn clears old tool results, as it would have
    this.agent.lastContextTokens = messageTokens(loaded.messages);
    // Continue behind the system prompt the conversation had (and its cache), not a freshly built one.
    this.store.systemPrompt = loaded.systemPrompt;
    this.store.promptCode = loaded.promptCode;
    this.runtime.resumeSystemPrompt(loaded.systemPrompt, loaded.promptCode);
    // Its cache still warm (a restart, a quick resume): known as such, for the footer's clock and /cost.
    // (in the web console a conversation is taken up as soon as it is opened: one only looked at costs nothing, no
    // title request, until it is used)
    this.agent.restoreCacheState(loaded.cacheState);
    if (!this.topic && this.inUse()) this.refreshTopic(this.latestPrompt()); // a session from before topics were kept
    this.emit('conversation', { reason: 'resume', quiet });
  }

  newSession() {
    const store = new SessionStore(this.cwd);
    this.runtime.useSession(store.id);
    this.attachStore(store);
    this.runtime.trace?.setSessionId(this.store.id);
    this.seedOutput = [];
    this.turnMarks = [];
    this.marksBase = this.agent?.messages || null;
    this.topic = null;
    this.customTitle = null;
    this.firstPrompt = null;
    this.cost = 0;
  }

  showDialog(dialog) { return this.control.ask(dialog); }

  async askQuestion(q) {
    const answer = await this.showDialog(new SelectDialog({
      title: q.header || 'Question',
      question: c.bold(q.question),
      color: c.blue,
      multi: !!q.multiSelect,
      otherOption: true,
      options: (q.options || []).map((o) => ({ label: o.label, value: o.label, description: o.description })),
    }));
    if (answer === null || answer === undefined) return null;
    return Array.isArray(answer) ? answer.join(', ') : answer;
  }

  isMain(agent) { return !agent || agent === this.runtime?.agent; }

  streamEvent(ev, agent) {
    if (!this.isMain(agent)) return;
    switch (ev.type) {
      case 'block_start':
        if (ev.block.type === 'text') {
          this.flushThinking();
          this.open.text = true;
          this.emit('start', { kind: 'text' });
        } else if (ev.block.type === 'thinking') {
          this.open.thinking = true;
          this.emit('start', { kind: 'thinking' });
        } else if (ev.block.type === 'tool_use') {
          this.flushThinking();
          this.pendingToolBlocks.set(ev.index, { name: ev.block.name, partial: '' });
        }
        break;
      case 'text':
        this.turnTokens += estimateTokens(ev.text);
        if (this.open.text) this.emit('delta', { kind: 'text', text: ev.text });
        break;
      case 'thinking':
        this.turnTokens += estimateTokens(ev.text);
        if (this.open.thinking) this.emit('delta', { kind: 'thinking', text: ev.text });
        break;
      case 'tool_input': {
        this.turnTokens += 1;
        const p = this.pendingToolBlocks.get(ev.index);
        if (p) p.partial = ev.partial;
        break;
      }
      case 'block_stop':
        if (ev.block.type === 'text' && this.open.text) {
          this.open.text = false;
          this.emit('stop', { kind: 'text' });
        } else if (ev.block.type === 'thinking') {
          this.flushThinking();
        } else if (ev.block.type === 'tool_use') {
          this.pendingToolBlocks.delete(ev.index);
        }
        break;
      case 'retry':
        this.notice(`API error: ${truncate(ev.error.message, 200)} · retrying in ${Math.round(ev.delayMs / 1000)}s (attempt ${ev.attempt}${ev.maxRetries ? `/${ev.maxRetries}` : ''})`, 'warn');
        break;
      case 'rate_limit_wait':
      case 'rate_limit_resume':
        this.rateLimitEvent(ev);
        break;
      case 'reset':
        if (this.open.text || this.open.thinking) {
          this.open.text = this.open.thinking = false;
          this.emit('stop', { discard: true });
        }
        this.pendingToolBlocks.clear();
        break;
      default:
        break;
    }
    this.changed();
  }

  // A rate limit pause or its end, from a model request of the main agent (a turn or a compaction).
  rateLimitEvent(ev) {
    if (ev.type === 'rate_limit_resume') {
      this.rateWait = null;
      this.notice(resumeText(ev));
      return;
    }
    // Say it once; later waits of the same pause only move the countdown (unless the reset moved a lot).
    const prev = this.rateWait;
    this.rateWait = { resumeAt: ev.resumeAt, label: ev.label, polling: ev.polling, overloaded: Boolean(ev.overloaded) };
    if (shouldAnnounce(prev, ev)) this.notice(`${describePause(ev)} Esc cancels${!ev.overloaded && this.agent.pauseControl ? '; /model goes on with another model at once' : ''}.`, 'warn');
    this.changed();
  }

  flushThinking() {
    if (!this.open.thinking) return;
    this.open.thinking = false;
    this.emit('stop', { kind: 'thinking' });
  }

  flushStreaming() {
    this.flushThinking();
    if (this.open.text) {
      this.open.text = false;
      this.emit('stop', { kind: 'text', flushed: true });
    }
    this.pendingToolBlocks.clear();
  }

  toolBatchStart() {
    this.flushStreaming();
  }

  toolStart(tu, tool, input, agent) {
    if (!this.isMain(agent)) return {};
    const entry = { tu, tool, input, status: 'running', progress: '', sub: [], subCount: 0, ctx: agent.makeCtx(), started: Date.now() };
    this.active.push(entry);
    this.emit('tool', { entry });
    this.changed();
    return {
      progress: (p, meta) => {
        // `all`: the whole output so far (the progress is its end), for the page's "the whole output"
        if (typeof p === 'string') { entry.progress = p; entry.progressLines = meta?.lines; entry.progressAll = meta?.all; this.emit('tool-progress', { entry }); }
        else if (p?.type === 'subtool') { entry.sub.push(p.header); entry.subCount++; this.emit('tool-sub', { entry, head: p.header }); }
        this.changed();
      },
      done: (result) => {
        entry.result = result;
        entry.status = result.isError ? 'error' : 'done';
        this.emit('tool-done', { entry });
        this.flushActive();
      },
    };
  }

  toolRejected(tu, tool, message, agent) {
    if (!this.isMain(agent)) return;
    const entry = { tu, tool, input: tu.input, status: 'rejected', rejected: true, rejectMessage: message, ctx: agent.makeCtx() };
    this.emit('tool', { entry });
    this.emit('tool-done', { entry });
    this.emit('tool-settled', { entry });
  }

  // Move finished tool entries (in call order) from the live region to the transcript.
  flushActive(all = false) {
    while (this.active.length && (all || this.active[0].status !== 'running')) {
      const entry = this.active.shift();
      if (entry.status === 'running') { entry.status = 'error'; entry.result = { isError: true, content: 'Interrupted', interrupted: true }; }
      this.emit('tool-done', { entry });
      this.emit('tool-settled', { entry });
    }
    this.changed();
  }

  // IO object for a sub-agent: reports its tool calls into the parent's Task entry.
  subagentIo({ def, parentCtx }) {
    const app = this;
    let paused = null; // the rate limit wait last announced for this agent
    // The spinner belongs to the main agent (a background agent can be paused while it keeps working),
    // so a sub-agent's pause is only announced, once, and its end too. This covers the agent's turns
    // and the compaction of its own conversation alike.
    const rateLimit = (ev) => {
      if (ev.type === 'rate_limit_wait') {
        if (shouldAnnounce(paused, ev)) app.notice(`[${def.name}] ${describePause(ev)}`, 'warn');
        paused = { resumeAt: ev.resumeAt };
      }
      if (ev.type === 'rate_limit_resume') {
        paused = null;
        app.notice(`[${def.name}] ${resumeText(ev)}`);
      }
    };
    return {
      askQuestion: async () => null,
      notice: (text, kind) => app.notice(`[${def.name}] ${text}`, kind),
      toolStart(tu, tool, input, agent) {
        parentCtx.onProgress?.({ type: 'subtool', header: toolHeader(tool, input, agent.makeCtx(), { status: 'done', width: app.width - 8, dot: false }) });
        return {};
      },
      streamEvent(ev) {
        if (ev.type === 'text' || ev.type === 'thinking') app.turnTokens += estimateTokens(ev.text);
        if (ev.type === 'retry') app.notice(`[${def.name}] API error, retrying: ${truncate(ev.error.message, 120)}`, 'warn');
        rateLimit(ev);
      },
      compactProgress: rateLimit,
      takeQueued: () => [],
    };
  }

  takeQueued() {
    const events = this.takeShellResults();
    if (!this.queue.length) return events;
    const items = this.queue.splice(0);
    for (const q of items) this.echoUser(q.display ?? q.text);
    this.turnPeers.push(...items.map((q) => q.peer).filter(Boolean));
    this.refreshTopic(items.map((q) => q.display ?? q.text).join('\n\n'));
    // Content blocks for the agent: each queued message's text followed by its images.
    return [...items.flatMap((q) => [{ type: 'text', text: q.text }, ...q.images.map(imageBlock)]), ...events];
  }

  toolStep(index, id, result) { return this.store.toolStep(index, id, result, true); }

  messageAdded(msg, agent) {
    if (!this.isMain(agent)) return;
    const write = this.store.message(msg, !!agent?.task);
    if (msg.role !== 'user' || !Array.isArray(msg.content)) return write;
    const count = msg.content.filter((b) => b.type === 'image').length;
    if (!count) return write;
    // Told after pushMessage adds the fitted images: the page can fetch them at once (liveImage).
    const end = this.conversationImages().length;
    for (let n = end - count; n < end; n++) this.emit('image', { n });
    return write;
  }

  systemPrompt(text, agent) { if (this.isMain(agent)) this.store.setSystemPrompt(text, this.runtime.promptCodeVersion?.()); }

  messagesReplaced(msgs, agent) {
    if (!this.isMain(agent)) return;
    this.store.reset(msgs);
    // The turn lines go with their messages: where the same message is (a rewind keeps a prefix, a partial compaction
    // the other part), or where they were when only messages' contents changed (cleared tool results, lighter images);
    // those of what was summarized go. Written again: the reset drops them from the file.
    const before = this.marksBase;
    this.marksBase = msgs;
    if (!this.turnMarks.length) return;
    const sameLength = before === msgs || before?.length === msgs.length;
    const kept = [];
    for (const m of this.turnMarks) {
      let at = msgs[m.after - 1] === m.msg ? m.after : msgs.indexOf(m.msg) + 1;
      if (!at && sameLength && m.after <= msgs.length) at = m.after;
      if (at > 0) kept.push({ after: at, text: m.text, msg: msgs[at - 1] });
    }
    this.turnMarks = kept.sort((a, b) => a.after - b.after);
    if (kept.length) this.store.setTurns(kept);
  }

  usage(_u, agent) {
    if (this.isMain(agent)) this.store.setCacheUntil(agent.cache.clockUntil, agent.cacheState()); // for a resumed or restarted conversation
    this.changed();
  }

  compactStart(auto, agent) {
    if (!this.isMain(agent)) return;
    this.flushStreaming();
    this.status = auto ? 'Auto-compacting conversation' : 'Compacting conversation';
    this.changed();
  }

  compactProgress(ev) {
    if (ev.type === 'text' || ev.type === 'thinking') { this.turnTokens += estimateTokens(ev.text); this.changed(); }
    // A compaction can hit the limit too: say so instead of sitting on "Compacting conversation" for hours.
    else if (ev.type === 'rate_limit_wait' || ev.type === 'rate_limit_resume') this.rateLimitEvent(ev);
  }

  compactEnd(_summary, agent, err, { part } = {}) {
    if (!this.isMain(agent)) return;
    this.status = null;
    if (err) return;
    this.store.setCacheUntil(agent.cache.clockUntil, agent.cacheState());
    const what = part === 'before' ? 'The earlier part of the conversation was summarized' : part === 'after' ? 'The conversation from that message on was summarized' : 'Conversation compacted';
    this.print(c.dim(`✻ ${what} (the summary is in context; /context to see usage)`), '');
  }

  // esc esc on an empty prompt: the rewind menu, as in Claude Code (/rewind). Not while a turn runs (esc stops it).
  openRewind() {
    if (this.isTurnRunning() || this.dialogs.length || this.exiting) return;
    if (!this.runtime.checkpoints.list().length && !this.previousSession) { this.flash('Nothing to rewind yet: every prompt you send makes a point to go back to'); return; }
    Promise.resolve(this.commands.get('rewind').run('')).catch((e) => this.logError(e)).finally(() => this.changed());
  }

  notice(text, kind = 'info') {
    this.emit('notice', { text: String(text), kind });
  }

  logError(e) {
    const msg = e?.message || String(e);
    this.print(c.red(`${DOT} API Error: ${msg}`), '');
    if ((process.env.SEV_DEBUG ?? process.env.CLAUDE_PRO_DEBUG) && e?.stack) this.print(c.dim(e.stack));
  }
}

// SessionKernel is written in parts, one file each (see the imports): their methods are its own, as if written in the
// class.
for (const part of [peerMethods, remoteMethods, handoverMethods]) Object.defineProperties(SessionKernel.prototype, Object.getOwnPropertyDescriptors(part));

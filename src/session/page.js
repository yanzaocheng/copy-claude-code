// The session's connection to the relay through which the paired computers reach it (relay.js), and what the web
// console's live view shows and sends (its status, dialogs, messages, images, the directory and suggestion lists). A
// part of SessionKernel, see kernel.js, which puts these methods on it.

import fs from 'node:fs';
import path from 'node:path';
import { c, stripAnsi } from '../ui/ansi.js';
import { modelInfo } from '../ui/render.js';
import { CONFIG_DIR } from '../config.js';
import { messageTokens } from '../core/context-meter.js';
import { webModelChoices, effortChoices, shownEffort } from '../providers/choices.js';
import { modelCapabilities } from '../providers/model-routing.js';
import { listDirectory, recentDirectories } from '../utils/dirs.js';
import { formatClock } from '../providers/ratelimit.js';
import { estimateTokens, INTERRUPT_MESSAGE } from '../core/agent.js';
import { promptOptionsList } from '../core/prompts.js';
import { imageSize } from '../utils/images.js';
import { machineName } from '../remote/peers.js';
import { RelayClient, onlineEnabled, newSessionId } from '../remote/relay.js';
import { pairedIds, pairedDevice, unseal, takeMessage, removePaired, notePairedSeen } from '../remote/devices.js';

// What the page may not send (see App.remoteSend): ending or restarting the session, or updating Sev (which
// restarts it), with or without arguments. The gateway uses the same pattern.
const TERMINAL_ONLY = /^\s*\/(exit|quit|restart|reload|update)(?:\s|$)/i;

// The images the remote page sends with a message ({media_type, data: base64}), checked as the API would: at most
// REMOTE_MAX_IMAGES, each a PNG, JPEG, GIF or WebP of at most 5 MB. Throws what to tell the page.
const REMOTE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const REMOTE_MAX_IMAGES = 6;
const REMOTE_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export function remoteImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new Error('images must be a list.');
  if (images.length > REMOTE_MAX_IMAGES) throw new Error(`At most ${REMOTE_MAX_IMAGES} images can be sent at a time (this message has ${images.length}).`);
  return images.map((img, i) => {
    const n = images.length > 1 ? `Image ${i + 1}` : 'The image';
    const type = String(img?.media_type || '').toLowerCase();
    if (!REMOTE_IMAGE_TYPES.includes(type)) throw new Error(`${n} is ${type || 'of no type'}: only PNG, JPEG, GIF and WebP images can be sent.`);
    const data = typeof img.data === 'string' ? img.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '') : '';
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error(`${n} is not base64 data.`);
    const buf = Buffer.from(data, 'base64');
    if (buf.length > REMOTE_MAX_IMAGE_BYTES) throw new Error(`${n} is ${(buf.length / 1024 / 1024).toFixed(1)} MB: at most 5 MB.`);
    if (!imageSize(buf)) throw new Error(`${n} is not a readable ${type.slice(6).toUpperCase()} image.`);
    return { media_type: type, data };
  });
}

export { shownEffort };

export const remoteMethods = {
  // The images of the user's messages, in order (what transcriptItems numbers {k: 'image', n}).
  conversationImages() {
    const out = [];
    for (const m of this.agent?.messages || []) {
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      for (const b of m.content) if (b.type === 'image') out.push(b);
    }
    return out;
  },

  // The n-th image of the conversation, for the web console: {mediaType, data (Buffer)} or null.
  liveImage(n) {
    const b = this.conversationImages()[n];
    return b?.source?.type === 'base64' ? { mediaType: b.source.media_type, data: Buffer.from(b.source.data, 'base64') } : null;
  },

  // Whether this session connects to the relay (relay.js): when this computer is paired with another (/pair), so that
  // the sessions there reach it. SEV_ONLINE=0 keeps it off (the self-check sets it); the tests, which drive the
  // App themselves, connect only with SEV_ONLINE=1.
  onlineWanted() {
    const env = this.config.env;
    if (!onlineEnabled(env)) return false;
    if (this.driven && !/^(1|true|yes|on)$/i.test(env.SEV_ONLINE || '')) return false;
    return pairedIds().length > 0;
  },

  // Connected from the start when this computer is paired, after a restart with the same session id (an answer on
  // its way finds it again).
  autoStartRemote(restart) {
    if (!this.onlineWanted()) return;
    this.startRemote({ id: restart?.remote?.id || null }).catch((e) => this.notice(`Your other computers cannot reach this session: ${e.message}`, 'warn'));
  },

  startRemote({ id } = {}) {
    if (this.remote) return Promise.resolve(this.remote);
    this.remoteStarting ??= this.connectRemote({ id }).finally(() => { this.remoteStarting = null; });
    return this.remoteStarting;
  },

  // Connected or not as this computer's pairings are now: after /pair and /devices, and every few seconds (a pairing
  // made in another window or in the web console). Resolves with the connection, or null.
  syncRemote() {
    if (this.exiting) return Promise.resolve(null);
    if (this.remoteStarting) return this.remoteStarting.catch(() => null);
    if (this.remote && !this.onlineWanted()) this.stopRemote();
    if (this.remote) { this.remote.syncAllow().catch(() => {}); return Promise.resolve(this.remote); }
    if (!this.onlineWanted()) return Promise.resolve(null);
    return this.startRemote().catch(() => null);
  },

  async connectRemote({ id }) {
    const remote = new RelayClient({
      session: id || newSessionId(),
      handlers: {
        // (what the paired computers' sessions are shown, compared twice a second, sealed for each)
        status: () => ({
          busy: this.isTurnRunning(), name: this.peerLabel(), title: this.sessionLabel() || path.basename(this.cwd),
          cwd: (this.agent?.cwd || this.cwd).replace(/\\/g, '/'), model: modelInfo(this.config).model, machine: machineName(this.config.env),
        }),
        message: (frame) => (this.exiting ? false : this.onRelayMessage(frame)),
        changed: () => {
          this.changed();
          if (remote.online && Date.now() - this.remotePeersAt > 10_000) this.refreshRemotePeers();
        },
      },
    }).start();
    if (this.exiting) { remote.close(); return remote; }
    this.remote = remote;
    this.remotePeersTimer ??= setInterval(() => { if (this.remote?.online) this.refreshRemotePeers(); }, 60_000);
    this.remotePeersTimer.unref?.();
    this.changed();
    return remote;
  },

  stopRemote() {
    this.remote?.close();
    this.remote = null;
    this.remotePeers = [];
    this.changed();
  },

  // A message from a paired computer: opened with the key only the two of them have (a message that does not open is
  // not from it, and is dropped), taken once, and handed on as a message of another session. Its notice that it is no
  // longer paired with this one removes it here too.
  onRelayMessage(frame) {
    const p = unseal(frame.from, frame.data);
    if (!p || typeof p !== 'object') return;
    if (p.t === 'unpair') {
      const gone = removePaired(frame.from, { notify: false });
      if (gone.length) this.notice(`${gone[0].name} is no longer paired with this computer (it was unpaired there).`, 'warn');
      this.syncRemote();
      return;
    }
    if (!['task', 'reply', 'notice'].includes(p.t) || p.to !== this.remote?.session || !takeMessage(p.id, p.at)) return;
    const device = pairedDevice(frame.from);
    // (what the other side calls itself is shown to the user and said to the model: one plain line each)
    const plain = (v, max) => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f<>"]/g, ' ').trim().slice(0, max);
    const machine = plain(p.from?.machine, 60) || device?.name || 'computer';
    notePairedSeen(frame.from, p.from?.machine);
    return this.onPeerMessage({
      id: p.id,
      kind: p.t,
      text: String(p.text ?? ''),
      inReplyTo: typeof p.inReplyTo === 'string' ? p.inReplyTo : null,
      from: { id: plain(p.from?.session, 64), device: frame.from, name: `${machine}/${plain(p.from?.name, 80) || 'session'}`, cwd: plain(p.from?.cwd, 500), machine, remote: true },
    });
  },

  // A message for a session on a paired computer, as onRelayMessage reads it there.
  relayPayload(t, text, { to, inReplyTo = null } = {}) {
    return {
      t, id: newSessionId(), at: Date.now(), to, text, ...(inReplyTo ? { inReplyTo } : {}),
      from: { session: this.remote?.session, name: this.peerLabel(), machine: machineName(this.config.env), cwd: (this.agent?.cwd || this.cwd).replace(/\\/g, '/') },
    };
  },

  // The connection to the paired computers, for /status: {text}.
  remoteState() {
    const n = pairedIds().length;
    if (!n) return { text: c.dim('not paired with another computer (/pair pairs one)') };
    if (!onlineEnabled(this.config.env)) return { text: c.dim('off (SEV_ONLINE=0)') };
    const r = this.remote;
    if (r?.online) return { text: `${c.green('connected')}${c.dim(` · ${n} paired computer${n === 1 ? '' : 's'} can send it tasks (/devices)`)}` };
    if (r || this.remoteStarting) return { text: c.yellow(`connecting to the relay ${r?.base || ''}…`) };
    return { text: c.dim('not connected') };
  },

  // The state the page shows below the transcript; sent whenever it changes.
  remoteStatus() {
    const cfg = this.config;
    const { model } = modelInfo(cfg);
    const w = this.rateWait;
    let rateWait = null;
    if (w) {
      const label = w.label.charAt(0).toUpperCase() + w.label.slice(1);
      rateWait = {
        text: `${w.overloaded ? label : `${label} reached`}${w.polling ? ' · checking again' : ` · resumes at ${formatClock(w.resumeAt)}`}`,
        resumeIn: w.resumeAt - Date.now(),
      };
    }
    return {
      busy: this.isTurnRunning(),
      verb: this.status || (this.open.thinking ? 'Thinking' : this.verb),
      elapsed: this.isTurnRunning() ? Date.now() - this.turnStart : 0,
      tokens: this.turnTokens,
      aborting: Boolean(this.controller?.signal.aborted),
      rateWait,
      todos: (this.agent.todos || []).map((t) => ({ content: t.content, status: t.status })),
      queue: this.queue.map((q) => q.display ?? q.text),
      dialog: this.remoteDialog(),
      model,
      effort: shownEffort(cfg),
      prompt: this.runtime?.promptInfo?.() || { id: 'default', name: '默认提示词', mode: 'default', scope: 'default' },
      title: this.sessionLabel() || path.basename(this.cwd),
      cwd: (this.agent.cwd || this.cwd).replace(/\\/g, '/'),
      name: this.peerLabel(),
      tasks: this.runtime.tasks.running().length,
      taskPhase: (this.agent.task || this.agent.lastTask)?.phase || null,
      verification: (this.agent.task || this.agent.lastTask)?.verification?.status || 'inactive',
      background: this.backgroundWork(),
      restarting: Boolean(this.restartRequest || this.holder.restartWaits?.(this)),
      asking: this.dialogs.length > 0, // a question waits for an answer (the page reminds the user of it)
      conversationId: this.store.id,
      cost: Number(this.cost.toFixed(6)),
      context: { used: this.contextUsed(), window: cfg.model.contextWindow },
      kind: 'terminal',
    };
  },

  // The tokens the conversation takes now, as /context counts them: what the last request used and what came
  // since, or before any request an estimate (kept until the conversation changes: the status is asked for often).
  contextUsed() {
    const a = this.agent;
    if (a.lastContextTokens) return a.contextEstimate;
    // not built yet: the prompt is counted once git has answered in the background (building it here blocked on git)
    const ready = this.runtime.systemPromptReady?.() ?? true;
    const key = `${a.messages.length}|${this.runtime.tools.length}|${ready}`;
    if (this.contextGuess?.key !== key) {
      if (!ready) this.runtime.prepareSnapshot().then(() => this.changed());
      let used = 0;
      try { used = (ready ? estimateTokens(this.runtime.systemPrompt()) : 0) + estimateTokens(a.toolSchemas()) + messageTokens(a.messages); } catch { /* 0 */ }
      this.contextGuess = { key, used };
    }
    return this.contextGuess.used;
  },

  // The dialog open in the terminal, for the page to answer (options by index: values need not be strings).
  remoteDialog() {
    const d = this.dialogs[0];
    if (!d) return null;
    d.remoteId ??= ++this.remoteDialogs;
    const base = { id: d.remoteId, title: d.title || '', question: d.question || '', body: d.body || [], markdown: d.markdown || null };
    if (!Array.isArray(d.options)) return base;
    return { ...base, multi: Boolean(d.multi), options: d.options.map((o) => ({ label: String(o.label ?? ''), description: o.description || '', other: o.value === '__other__' })) };
  },

  // The answer to the dialog the status showed the page (remoteDialog): {id, index}, {id, indices}, {id, text,
  // indices?} (its "other" option) or {id, cancel: true}.
  answerDialog({ id, index, indices, text, cancel } = {}) {
    // (the open one, or a computer asking to run a task, which the console shows whatever else is open)
    const d = this.dialogs.find((x, i) => x.remoteId === id && (i === 0 || x.peerAuth));
    if (!d) throw new Error('That question is no longer open.');
    if (cancel) { d.resolve(d.cancelValue); return {}; }
    if (!Array.isArray(d.options)) throw new Error('This dialog cannot be answered from the page.');
    const valueAt = (i) => {
      const o = d.options[i];
      if (!Number.isInteger(i) || !o || o.value === '__other__') throw new Error('No such option.');
      return o.value;
    };
    if (typeof text === 'string') {
      if (!text.trim()) throw new Error('Type an answer first.');
      d.resolve(d.multi ? [...(indices || []).map(valueAt), text.trim()] : text.trim());
    } else if (d.multi) {
      if (!indices?.length) throw new Error('Choose at least one option.');
      d.resolve(indices.map(valueAt));
    } else {
      d.resolve(valueAt(index));
    }
    this.changed();
    return {};
  },

  // Drop a turn that was stopped before any tool ran (a typo seen too late, then Esc / 停止, and the user edited and
  // sent it again): the typo and "[Request interrupted by user]" leave the conversation cleanly, and the page resyncs
  // before the corrected message joins it. Refused (returns false) if tools ran, files changed, or images/task reports
  // were part of that message.
  rewindInterruptedTurn() {
    const msgs = this.agent?.messages || [];
    if (!msgs.length) return false;
    const blocksOf = (m) => (typeof m?.content === 'string' ? [{ type: 'text', text: m.content }] : (Array.isArray(m?.content) ? m.content : []));
    const lastBlocks = blocksOf(msgs[msgs.length - 1]);
    if (msgs[msgs.length - 1].role !== 'user' || !lastBlocks.length || !lastBlocks.every((b) => b.type === 'text' && b.text === INTERRUPT_MESSAGE)) return false;
    let idx = msgs.length - 2;
    if (idx >= 0 && msgs[idx].role === 'assistant') {
      if (blocksOf(msgs[idx]).some((b) => b.type === 'tool_use')) return false;
      idx--;
    }
    if (idx < 0 || msgs[idx].role !== 'user') return false;
    const userBlocks = blocksOf(msgs[idx]);
    if (userBlocks.some((b) => b.type === 'tool_result' || b.type === 'image' || (b.type === 'text' && String(b.text || '').startsWith('<task-notification>')))) return false;
    const firstText = userBlocks.find((b) => b.type === 'text')?.text || '';
    if (!firstText || firstText.startsWith('<system-reminder>') || firstText.startsWith('This session is being continued')) return false;
    const entry = this.runtime?.checkpoints?.list?.()[0];
    if (entry && entry.messageIndex >= idx) {
      if (!entry.conversationValid || entry.files.length > 0 || entry.messageIndex !== idx) return false;
    }
    const before = msgs.slice(0, idx);
    this.agent.replaceMessages(before);
    if (!before.length) { this.agent.lastContextTokens = 0; this.firstPrompt = null; }
    this.agent.tokensSinceUsage = 0;
    if (this.agent.userTurns > 0) this.agent.userTurns--;
    if (entry && entry.messageIndex === idx) this.runtime.checkpoints.discardFrom(entry.id);
    this.emit('conversation', { reason: 'rewind', quiet: true });
    return true;
  },

  // A message from the page: as if typed in the input box and sent (a turn, queued while one runs; /commands, !,
  // #, @session), its images as if pasted there. Images alone go as their placeholders, which is what the input box
  // sends for them.
  // `now` (立即发送, Ctrl+Enter): while a turn runs, the message does not wait for it to end: the turn stops, and the
  // message goes as the next one with whatever else waited.
  // `replaceInterrupted` (重新编辑): when idle after an interrupted turn with no tool calls, replace that stopped turn.
  remoteSend(text, images, { now = false, replaceInterrupted = false } = {}) {
    const pictures = remoteImages(images);
    let value = String(text ?? '').replace(/\r\n/g, '\n');
    if (!value.trim() && pictures.length) value = pictures.map((_, i) => `[Image #${i + 1}]`).join(' ');
    if (!value.trim()) throw new Error('The message is empty.');
    // The user's rule: the page does not end or restart the session, nor update Sev; only the terminal does
    // (the automatic update goes on as before: it is not a command of the page). The gateway refuses these too, with
    // the same pattern and message; this holds when it does not (another gateway, or one that misses them).
    if (TERMINAL_ONLY.test(value)) throw new Error('结束、重启会话和更新 Sev 只能在终端里操作');
    if (this.exiting) throw new Error('The session is ending.');
    if (this.isTurnRunning() && value.trim().startsWith('/') && !this.modelSwitchAtPause(value.trim())) throw new Error('Commands wait until the current task is done (or stopped).');
    if (this.dialogs.length && !this.isTurnRunning()) throw new Error('A question is open: answer it first.');
    const queued = this.isTurnRunning();
    const replaced = !queued && replaceInterrupted ? this.rewindInterruptedTurn() : false;
    const waiting = this.queue.length;
    this.onSubmit(value, value, pictures);
    if (queued && now && this.queue.length > waiting) { this.remoteInterrupt(); return { queued: false, now: true }; }
    this.changed();
    return { queued, ...(replaced ? { replaced: true } : {}) };
  },

  // The page's buttons on a message waiting in the queue (`index`, `text` as the status showed it, so that a queue
  // changed meanwhile is refused): 立即发送 (`send`: the turn stops, and what waited goes as the next turn, this one
  // first) or 取消 (`cancel`: it leaves the queue; its text is given back for the page's message box).
  remoteQueue({ action, index, text } = {}) {
    const q = Number.isInteger(index) ? this.queue[index] : null;
    if (!q || (typeof text === 'string' && String(q.display ?? q.text) !== text)) throw new Error('这条消息已经不在排队中了');
    if (action === 'cancel') {
      this.queue.splice(index, 1);
      this.changed();
      return { text: q.peer ? '' : q.text, images: q.peer ? 0 : (q.images || []).length };
    }
    if (action === 'send') {
      this.queue.splice(index, 1);
      this.queue.unshift(q);
      if (this.isTurnRunning()) this.remoteInterrupt();
      else { this.sendWhatWaited(); this.changed(); }
      return { sent: true };
    }
    throw new Error('Unknown queue action.');
  },

  // Esc: the turn stops, and the questions waiting for an answer are cancelled.
  remoteInterrupt() {
    this.control.cancelDialogs();
    this.interrupt();
    this.changed();
    return {};
  },

  // The page's model and effort menus, from the kept lists. The page sends /model or /effort with the choice. The
  // effort menu is the levels the model's provider lists and nothing else (the user's call, 2026-12-01: no auto or
  // default there, /effort in the terminal keeps them), the one in effect checked (see shownEffort).
  async remoteOptions() {
    const cfg = this.config;
    const [models, efforts] = await Promise.all([webModelChoices(cfg), effortChoices(cfg, { cached: true })]);
    const effort = shownEffort(cfg);
    const caps = modelCapabilities(cfg.model, cfg);
    const budget = cfg.persistentBudgetUsd === 0 ? '单轮预算不限' : `约 $${cfg.persistentBudgetUsd} 软预算`;
    return {
      model: cfg.model.id,
      models,
      effort,
      efforts: efforts.levels.map((e) => ({ value: e, label: e, ...(e === effort ? { current: true } : {}),
        ...(e === 'persistent' ? { description: `${caps.persistentMode === 'hosted' ? 'OpenAI 托管' : 'Sev 本地限时，最高固定强度'} · 最长 24 小时 · ${budget}` } : {}) })),
      delegation: cfg.delegation,
      fast: caps.fast && effort !== 'persistent' ? cfg.serviceTier === 'fast' : null,
      prompt: this.runtime?.promptInfo?.() || { id: 'default', name: '默认提示词', mode: 'default', scope: 'default' },
      prompts: promptOptionsList(this.cwd, { id: cfg.promptOverride }),
    };
  },

  // Switch which saved prompt this running session uses (id: 'default' | preset id | '' to follow settings).
  remoteSetPrompt({ id } = {}) {
    if (this.flags?.systemPrompt !== undefined) throw new Error('命令行 --system-prompt 参数正在生效，无法在这里切换');
    const wanted = typeof id === 'string' ? id.trim() : '';
    if (wanted && wanted !== 'default') {
      const exists = promptOptionsList(this.cwd, { id: wanted }).some((p) => p.value === wanted);
      if (!exists) throw new Error('找不到这份提示词，可能已被删除');
    }
    this.config.promptOverride = wanted || null;
    this.runtime?.invalidateSystemPrompt?.();
    this.changed();
    return { prompt: this.runtime?.promptInfo?.() || { id: 'default', name: '默认提示词', mode: 'default', scope: 'default' } };
  },

  // For the page's input box: what the input box here would suggest (/commands, @files and @sessions), in plain
  // text, without anything happening here. Sessions on the other computers are asked for first when the list is old.
  async remoteSuggest(body = {}) {
    const text = String(body.text ?? '');
    const cursor = Number.isInteger(body.cursor) ? Math.max(0, Math.min(text.length, body.cursor)) : text.length;
    if (/(^|\s)@[^\s@"]*$/u.test(text.slice(0, cursor)) && this.remote?.online && Date.now() - this.remotePeersAt > 10_000) {
      await Promise.race([this.refreshRemotePeers(), new Promise((r) => setTimeout(r, 3000))]);
    }
    const found = this.suggest(text, cursor, { quiet: true });
    // (not the commands the page may not send: see remoteSend)
    const items = (found?.items || []).filter((it) => !TERMINAL_ONLY.test(String(it.value)));
    if (!items.length) return { items: [] };
    const plain = (s) => (s == null ? '' : stripAnsi(String(s)));
    return {
      items: items.slice(0, 50).map((it) => ({ value: it.value, label: plain(it.label ?? it.value), description: plain(it.description), submitOnEnter: Boolean(it.submitOnEnter), noSpace: Boolean(it.noSpace) })),
      from: found.from,
      to: found.to,
    };
  },

  // For the page's directory browser (/cd): the directories in `path` ("": this session's working directory), with
  // the drives, the home directory and where sessions ran lately.
  remoteList(body = {}) {
    const wanted = typeof body.path === 'string' && body.path.trim() ? body.path : (this.agent.cwd || this.cwd);
    return listDirectory(wanted, {
      recent: () => {
        if (!this.recentDirs || Date.now() - this.recentDirs.at > 30_000) this.recentDirs = { at: Date.now(), list: recentDirectories({ projects: path.join(CONFIG_DIR, 'projects') }) };
        return this.recentDirs.list;
      },
    });
  },

  // For the page's "the whole output": the full result of the tool call `id` ({text, truncated, running?}, at most
  // 1 MB of UTF-8): the file it was saved to when it was too long for the conversation or cleared from it later,
  // and what it printed so far while it runs.
  remoteOutput({ id } = {}) {
    if (typeof id !== 'string' || !id) throw new Error('Which tool call?');
    const MAX = 1024 * 1024;
    const cut = (text, running = false) => {
      const buf = Buffer.from(text, 'utf8');
      const truncated = buf.length > MAX;
      // (a character cut at the end decodes as U+FFFD, which is then dropped)
      const shown = truncated ? buf.subarray(0, MAX).toString('utf8').replace(/\ufffd$/, '') : text;
      return { text: shown, truncated, ...(running ? { running } : {}) };
    };
    let result = null;
    for (const m of this.agent.messages) {
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      for (const b of m.content) if (b.type === 'tool_result' && b.tool_use_id === id) result = b;
    }
    if (!result) {
      const live = this.active.find((e) => e.tu?.id === id);
      if (live) return cut(live.progressAll?.() ?? String(live.progress || ''), true);
      throw new Error('There is no such tool call in this conversation.');
    }
    let text = typeof result.content === 'string' ? result.content
      : (Array.isArray(result.content) ? result.content : []).map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).join('\n');
    // saved whole in the project's tool-results (a large result, a Bash output, a result cleared after a pause)
    const saved = /(?:saved to:?|saved at)\s+(\S+?\.txt)\b/.exec(text)?.[1];
    const results = path.join(CONFIG_DIR, 'projects');
    if (saved && path.resolve(saved).startsWith(results + path.sep) && path.resolve(saved).includes(`${path.sep}tool-results${path.sep}`)) {
      try { text = fs.readFileSync(saved, 'utf8'); } catch { /* the reference is what there is */ }
    }
    return cut(text);
  },

  // What the local web console shows of this session: its list and the status under the live view.
  liveStatus() {
    let status = {};
    try { status = this.remoteStatus(); } catch { /* the basics below */ }
    // computers asking to run a task here (see askPeerTask): the console shows them at the top of every page
    const authRequests = this.dialogs.filter((d) => d.peerAuth).map((d) => ({
      id: (d.remoteId ??= ++this.remoteDialogs), ...d.peerAuth, options: d.options.map((o, index) => ({ index, value: o.value })),
    }));
    return { ...status, busy: this.working() || this.runningShells() > 0, turn: this.isTurnRunning(), sessionId: this.store?.id, pid: process.pid, hidden: this.hidden, authRequests,
      ...(this.recentFinishes?.length ? { recentFinishes: this.recentFinishes } : {}) };
  },

  // A command of the local web console's live view: the same ones the gateway's page sends (see remote.js).
  pageCommand(type, body = {}) {
    const handlers = {
      send: (b) => this.remoteSend(b.text, b.images, { now: b.now === true, replaceInterrupted: b.replaceInterrupted === true }),
      interrupt: () => this.remoteInterrupt(),
      queue: (b) => this.remoteQueue(b),
      prompt: (b) => this.remoteSetPrompt(b),
      dialog: (b) => this.answerDialog(b),
      options: () => this.remoteOptions(),
      suggest: (b) => this.remoteSuggest(b),
      list: (b) => this.remoteList(b),
      output: (b) => this.remoteOutput(b),
      refreshPrompt: () => { this.runtime?.invalidateSystemPrompt?.(); this.changed(); return {}; },
      end: (b) => this.pageEnd(b),
    };
    if (!Object.hasOwn(handlers, type)) throw new Error(`Unknown command: ${type}`);
    if (['send', 'interrupt', 'queue', 'prompt', 'dialog', 'end'].includes(type)) {
      if (this.exiting) throw new Error('The session is ending.');
    }
    return handlers[type](body);
  },

  // The web console only ends sessions it owns. The host process survives and the current HTTP request can reply.
  pageEnd({ force = false } = {}) {
    if (!this.holder.endable) throw new Error('请在对应的终端结束这个会话');
    if (!force && (this.working() || this.runningShells())) throw new Error('会话正在工作或有后台程序：先停止它们，或选择强制结束');
    this.exit(0);
    return { ending: true };
  },
};

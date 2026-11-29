// claude-pro's own browser shared by the agent (the Browser tool) and the user (the web console's 浏览器 panel,
// web/browser-view.js), in one process: which tab the agent works in (the panel shows it), who has the browser now, and
// what the user did in it and the files it downloaded, told to the agent at its next call.
//
// The user can take the browser (我来操作): the agent's calls then wait until they hand it back, or until they have
// kept it maxWaitMs. Without taking it, a call also waits while the user is acting in the panel (input in the last
// graceMs): the agent does not click elsewhere while they type a password.

export const panelTiming = { graceMs: 8000, maxWaitMs: 20 * 60_000, pollMs: 250, keep: 60, told: 25 };

const panel = { user: false, lastInput: 0, waiting: 0 };
const log = []; // {seq, targetId, text, chars?, field?, kind?: 'download'}
let seq = 0;

const changeListeners = new Set();
const changed = () => { for (const fn of changeListeners) { try { fn(); } catch { /* only a view */ } } };
export function onPanelChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

export const panelState = () => ({ user: panel.user, waiting: panel.waiting });
// The user is acting in the panel, or has taken the browser.
export const userActive = () => panel.user || Date.now() - panel.lastInput < panelTiming.graceMs;

// `why`: said to the agent with the handing back when the user did not do it themselves.
export function setUserControl(on, why = '') {
  if (panel.user === Boolean(on)) return;
  panel.user = Boolean(on);
  if (!on) panel.lastInput = 0; // (handed back: the agent goes on at once)
  logPanel(null, on ? 'took over the browser' : `handed the browser back to you${why ? ` (${why})` : ''}`);
  changed();
}

// Input of the user's (a click, a key, typing, a toolbar action; not the pointer moving or the wheel).
export function noteUserInput() { panel.lastInput = Date.now(); }

// What the user did, for the agent. Typing into the same field one after the other is one entry (`chars` added up).
export function logPanel(targetId, text, { chars = 0, field = '' } = {}) {
  const last = log[log.length - 1];
  if (chars && last?.chars && last.targetId === targetId && last.field === field) {
    last.chars += chars;
    last.text = `typed ${last.chars} character${last.chars === 1 ? '' : 's'}${field ? ` into ${field}` : ''}`;
    return;
  }
  log.push({ seq: ++seq, targetId, chars, field, text: chars ? `typed ${chars} character${chars === 1 ? '' : 's'}${field ? ` into ${field}` : ''}` : text });
  if (log.length > panelTiming.keep) log.splice(0, log.length - panelTiming.keep);
}

// A file the browser downloaded (while a panel was open: browser-view.js keeps the downloads then), whoever started it.
export function noteDownload(text) {
  log.push({ seq: ++seq, targetId: null, kind: 'download', text });
  if (log.length > panelTiming.keep) log.splice(0, log.length - panelTiming.keep);
}

export const panelSeq = () => seq;

// What the user did since `since` (a panelSeq), as a note for the agent; `tabName(targetId)` names a tab the way the
// agent knows it. Null when nothing.
export function panelNote(since, tabName) {
  let fresh = log.filter((e) => e.seq > since);
  if (!fresh.length) return null;
  const missed = (log[0].seq > since + 1 ? log[0].seq - since - 1 : 0) + Math.max(0, fresh.length - panelTiming.told);
  fresh = fresh.slice(-panelTiming.told);
  const dropped = missed ? ` (the last ones; ${missed} before them left out)` : '';
  const parts = [];
  const files = [];
  let tab;
  for (const e of fresh) {
    if (e.kind === 'download') { files.push(e.text); continue; }
    const where = e.targetId && e.targetId !== tab ? `in tab ${tabName(e.targetId)}: ` : '';
    if (e.targetId) tab = e.targetId;
    parts.push(where + e.text);
  }
  const out = [];
  if (parts.length) out.push(`The user acted in the browser panel since your last call${dropped} (names and text in quotes come from the page): ${parts.join('; ')}. The pages may have changed: refs from before may be gone.`);
  if (files.length) out.push(`Files the browser downloaded since your last call (names come from the sites): ${files.join('; ')}.`);
  return out.join(' ') || null;
}

// Before the agent acts in claude-pro's own browser: waits while the user has it or is acting in it. `onProgress`
// says so in the transcript. Resolves {waited, gaveUp}; throws an AbortError when `signal` is aborted.
export async function waitForPanel({ signal, onProgress } = {}) {
  if (!userActive()) return { waited: false };
  panel.waiting++;
  changed();
  const start = Date.now();
  let told = '';
  try {
    while (userActive()) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (Date.now() - start > panelTiming.maxWaitMs) return { waited: true, gaveUp: true };
      const text = panel.user
        ? 'Waiting for the user, who took over the browser in the 浏览器 panel (they hand it back there)…'
        : 'Waiting while the user acts in the 浏览器 panel…';
      if (text !== told) { onProgress?.(text); told = text; }
      await new Promise((resolve) => {
        const t = setTimeout(done, panelTiming.pollMs);
        function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return { waited: true };
  } finally {
    panel.waiting--;
    changed();
  }
}

// The tab the panel shows while one is open (null: none open): where the agent works when it has selected none, the
// page the user is looking at (an element they quoted from it, "this page").
let panelTab = null;
export const panelShownTab = () => panelTab;
export function setPanelShownTab(targetId) { panelTab = targetId || null; }

// The tab a session's Browser tool works in now, in claude-pro's own browser: the panel shows it.
const selectListeners = new Set();
export function onOwnBrowserSelect(fn) {
  selectListeners.add(fn);
  return () => selectListeners.delete(fn);
}
export function announceOwnTab(s) {
  if (!s?.browser?.own || !s.current) return;
  for (const fn of selectListeners) { try { fn(s.current.targetId); } catch { /* only a view */ } }
}

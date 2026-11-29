// The web console's 浏览器 panel (web/js/dock-browser.js): claude-pro's own browser, the one the sessions' Browser tool
// uses here (see ownBrowserOptions), shown live, with the user's clicks, keys and typing sent into it. Nothing is drawn
// again here: the page's own frames (Page.startScreencast) go to the panel as they are, and its input goes back as the
// DevTools input events the page takes as a person's. A page's scripts never run in the console's page (an iframe or a
// webview would let a page reach the console: Cursor's built-in browser had that hole, EMBRACE, 2026-10).
//
// One view for every panel open on it: one page is shown at a time (the one the agent selected last, a tab that was
// just opened, or the one the user picked), and frames are made only while a panel shows it, at the size of the
// largest one, at most frameMs apart (Chrome makes the next one only once the last is acknowledged). A panel that
// cannot take frames as fast (远程访问 from a phone) gets the newest when it is ready, never a queue. Input comes as
// ordered batches (POST), as the terminals' does: the tunnel of 远程访问 carries no WebSocket.
//
// The user and the agent share the browser (browser/panel.js): the user can take it (the agent's calls wait), the
// view does not jump to the agent's tab while the user acts, and what the user does is written down for the agent:
// what they clicked and in which field they typed (how much, never what), the pages they went to.

import { Cdp } from '../browser/cdp.js';
import { ownBrowserUrl, safeUrl } from '../browser/session.js';
import { onOwnBrowserSelect, onPanelChange, panelState, setUserControl, noteUserInput, userActive, logPanel } from '../browser/panel.js';

export const browserViewTiming = { frameMs: 66, closeMs: 30_000, pollMs: 2000, resizeMs: 200, stateMs: 150 };
const MAX_W = 2560, MAX_H = 1600;
const OFFSCREEN = -32000;
// macOS takes editing shortcuts from its text system, which synthetic key events do not reach (as in session.js)
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };

const viewers = new Set(); // {id, res, w, h, writing, frame (newest not sent yet)}
let viewerSeq = 0;
const v = {
  cdp: null, connecting: null, url: null,
  pages: new Map(), // targetId -> {id, title, url, at (when it was last shown or selected)}
  shown: null, session: null, // the page shown and the DevTools session attached to it
  cast: null, // the size frames are made at: {w, h}
  frame: null, // the newest: {d, w, h}
  history: { back: false, forward: false },
  dialog: null, // {type, message, defaultPrompt}: an alert, confirm or prompt open in the page shown
  onScreen: false, error: '', starting: false,
};
let switching = Promise.resolve();
let want = null; // the page to show: the newest choice (the switches in a row show the last one)
let ackTimer = 0, lastAck = 0, closeTimer = 0, pollTimer = 0, resizeTimer = 0, stateTimer = 0;
let lastAgain = 0;
let agentTarget = null; // the tab a session's Browser tool selected last
let field = null; // the field the focus is in on the page shown, from the last caret looked up: {role, name, password}
const dialogWaiters = new Set();

const send = (method, params = {}, opts = {}) => v.cdp.send(method, params, { timeoutMs: 10_000, ...opts });
const onPage = (method, params = {}) => send(method, params, { sessionId: v.session });

// ---------------------------------------------------------------- what the panels are told

function state() {
  return {
    t: 'state',
    running: Boolean(v.cdp), starting: v.starting, error: v.error,
    pages: [...v.pages.values()].map((p) => ({ id: p.id, title: p.title, url: p.url })),
    shown: v.shown, url: v.pages.get(v.shown)?.url || '', title: v.pages.get(v.shown)?.title || '',
    back: v.history.back, forward: v.history.forward, dialog: v.dialog, onScreen: v.onScreen,
    control: panelState(),
  };
}

// A message to one panel: a frame that finds it still taking the one before waits as the newest, and replaces it.
function deliver(viewer, msg, { frame = false } = {}) {
  if (viewer.res.destroyed) return;
  if (viewer.writing && frame) { viewer.frame = msg; return; }
  if (viewer.res.write(`data: ${JSON.stringify(msg)}\n\n`) || viewer.writing) return;
  viewer.writing = true;
  viewer.res.once('drain', () => {
    viewer.writing = false;
    const next = viewer.frame;
    viewer.frame = null;
    if (next) deliver(viewer, next, { frame: true });
  });
}
const broadcast = (msg, opts) => { for (const viewer of viewers) deliver(viewer, msg, opts); };
// (titles change often while a page loads: told at most every stateMs)
function stateChanged() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => { stateTimer = 0; broadcast(state()); }, browserViewTiming.stateMs);
}

// ---------------------------------------------------------------- the connection to the browser

function reset(reason = '') {
  clearTimeout(ackTimer);
  v.cdp = null;
  v.pages.clear();
  v.shown = v.session = v.cast = v.frame = v.dialog = null;
  v.history = { back: false, forward: false };
  v.error = reason;
}

async function connect() {
  if (v.cdp) return;
  if (v.connecting) return v.connecting;
  v.connecting = (async () => {
    const url = await ownBrowserUrl();
    if (!url) { reset(); return; }
    const cdp = await Cdp.connect(url, { timeoutMs: 10_000 });
    if (!viewers.size) { cdp.close(); return; }
    v.cdp = cdp;
    v.url = url;
    v.error = '';
    // (the pages there are first: turning discovery on reports each as created, and a page created takes the view)
    const { targetInfos } = await send('Target.getTargets');
    for (const t of targetInfos) track(t);
    cdp.on(onEvent);
    await send('Target.setDiscoverTargets', { discover: true });
    await choose(pickPage());
  })().catch((e) => { try { v.cdp?.close(); } catch { /* gone */ } reset(`连不上 claude-pro 的浏览器：${e.message}`); })
    .finally(() => { v.connecting = null; broadcast(state()); watch(); });
  return v.connecting;
}

// While a panel is open and the browser is not there (not started yet, or closed): looked for again now and then,
// since an agent may start it any time.
function watch() {
  clearTimeout(pollTimer);
  if (!viewers.size || v.cdp) return;
  pollTimer = setTimeout(() => { if (viewers.size && !v.cdp) connect(); }, browserViewTiming.pollMs);
  pollTimer.unref?.();
}

function disconnect() {
  const cdp = v.cdp;
  reset();
  try { cdp?.close(); } catch { /* gone */ }
}

function track(info) {
  if (info.type !== 'page' || /^(devtools|chrome-extension):/.test(info.url || '')) return null;
  let p = v.pages.get(info.targetId);
  if (!p) v.pages.set(info.targetId, (p = { id: info.targetId, title: '', url: '', at: 0 }));
  p.title = info.title || '';
  p.url = info.url || '';
  return p;
}

// The page to show when there is no choice: the agent's, else the one shown or picked last, else one with something
// on it (the browser's first tab stays blank when the agent opens its own).
function pickPage() {
  if (agentTarget && v.pages.has(agentTarget)) return agentTarget;
  const blank = (p) => (!p.url || p.url === 'about:blank' ? 1 : 0);
  const pages = [...v.pages.values()].sort((a, b) => b.at - a.at || blank(a) - blank(b));
  return pages[0]?.id || null;
}

function onEvent(method, params, sessionId) {
  if (method === 'Cdp.closed') {
    if (!v.cdp) return;
    reset();
    broadcast(state());
    watch();
    return;
  }
  if (method === 'Target.targetCreated') {
    const fresh = !v.pages.has(params.targetInfo.targetId);
    if (track(params.targetInfo) && fresh) {
      // a tab opened (by a link, a script, the agent): it takes the view, as it would in a browser
      choose(params.targetInfo.targetId);
    }
    stateChanged();
    return;
  }
  if (method === 'Target.targetInfoChanged') { track(params.targetInfo); stateChanged(); return; }
  if (method === 'Target.targetDestroyed') {
    v.pages.delete(params.targetId);
    if (params.targetId === v.shown) { v.shown = v.session = v.cast = null; v.dialog = null; choose(pickPage()); }
    stateChanged();
    return;
  }
  // (detached by something else than a switch: the browser's own reasons; attached again)
  if (method === 'Target.detachedFromTarget' && params.sessionId === v.session) {
    v.session = v.cast = null;
    // (at most once a second: a page that keeps going away is not chased in a loop)
    if (v.shown && v.pages.has(v.shown) && Date.now() - lastAgain > 1000) { lastAgain = Date.now(); choose(v.shown, { again: true }); }
    return;
  }
  if (sessionId !== v.session || !v.session) return;
  switch (method) {
    case 'Page.screencastFrame': frameCame(params); break;
    case 'Page.frameNavigated': if (!params.frame.parentId) refreshHistory(); break;
    case 'Page.navigatedWithinDocument': refreshHistory(); break;
    case 'Page.javascriptDialogOpening':
      v.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt || '' };
      for (const fn of dialogWaiters) fn();
      broadcast(state());
      break;
    case 'Page.javascriptDialogClosed': v.dialog = null; broadcast(state()); break;
    default: break;
  }
}

function refreshHistory() {
  if (!v.session) return;
  onPage('Page.getNavigationHistory').then(({ currentIndex, entries }) => {
    v.history = { back: currentIndex > 0, forward: currentIndex < entries.length - 1 };
    stateChanged();
  }, () => {});
}

// ---------------------------------------------------------------- the page shown, and its frames

// Show `targetId`: one switch at a time, each to the newest choice (a choice made while one switches wins over it:
// the first page picked when the panel connects, then the tab the agent selects meanwhile).
function choose(targetId, { again = false } = {}) {
  want = targetId;
  switching = switching.then(() => showPage(want, { again })).catch(() => {});
  return switching;
}

async function showPage(targetId, { again = false } = {}) {
  if (!v.cdp || !targetId || !v.pages.has(targetId)) { broadcast(state()); return; }
  if (targetId === v.shown && v.session && !again) return;
  // (the session let go first: its detachedFromTarget is then not taken for the page's going away, see onEvent)
  const before = v.session;
  v.shown = targetId;
  v.session = v.cast = v.dialog = v.frame = field = null; // (the page before's last frame is not this one's)
  if (before) {
    await send('Page.stopScreencast', {}, { sessionId: before }).catch(() => {});
    await send('Target.detachFromTarget', { sessionId: before }).catch(() => {});
  }
  v.pages.get(targetId).at = Date.now();
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  if (v.shown !== targetId) { await send('Target.detachFromTarget', { sessionId }).catch(() => {}); return; }
  v.session = sessionId;
  if (want !== targetId) return; // (another was chosen meanwhile: the next switch shows it)
  // (a background tab draws nothing: the one shown is brought to the front of its window)
  await send('Target.activateTarget', { targetId }).catch(() => {});
  await Promise.all([
    onPage('Page.enable'),
    onPage('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}),
    onPage('Page.setWebLifecycleState', { state: 'active' }).catch(() => {}),
  ]);
  refreshHistory();
  await placeKnown();
  broadcast(state());
  if (viewers.size) await startCast();
}

// The size frames are made at: the largest panel's, in device pixels.
function wanted() {
  let w = 0, h = 0;
  for (const viewer of viewers) { w = Math.max(w, viewer.w || 0); h = Math.max(h, viewer.h || 0); }
  return { w: Math.round(Math.min(MAX_W, Math.max(320, w || 1280))), h: Math.round(Math.min(MAX_H, Math.max(200, h || 800))) };
}

async function startCast() {
  if (!v.session) return;
  const size = wanted();
  if (v.cast && v.cast.w === size.w && v.cast.h === size.h) return;
  if (v.cast) await onPage('Page.stopScreencast').catch(() => {});
  v.cast = size;
  await onPage('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: size.w, maxHeight: size.h }).catch((e) => { v.cast = null; v.error = `画面取不到：${e.message}`; broadcast(state()); });
}

async function stopCast() {
  if (!v.cast) return;
  v.cast = null;
  if (v.session) await onPage('Page.stopScreencast').catch(() => {});
}

function frameCame(p) {
  const m = p.metadata || {};
  v.frame = { t: 'frame', d: p.data, w: m.deviceWidth, h: m.deviceHeight, top: m.offsetTop || 0 };
  broadcast(v.frame, { frame: true });
  // the next frame comes once this one is acknowledged: at most one every frameMs
  const session = v.session;
  clearTimeout(ackTimer);
  ackTimer = setTimeout(() => {
    lastAck = Date.now();
    if (v.session === session) onPage('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  }, Math.max(0, lastAck + browserViewTiming.frameMs - Date.now()));
}

// ---------------------------------------------------------------- the panels

// A panel's event stream: the state, the newest frame, then the changes and the frames as they come.
export function openView(res, { w = 0, h = 0 } = {}) {
  const viewer = { id: `v${++viewerSeq}`, res, w: Number(w) || 0, h: Number(h) || 0, writing: false, frame: null };
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write('retry: 2000\n\n');
  viewers.add(viewer);
  clearTimeout(closeTimer);
  deliver(viewer, { t: 'hello', id: viewer.id });
  deliver(viewer, state());
  if (v.frame) deliver(viewer, v.frame, { frame: true });
  const ping = setInterval(() => { if (!viewer.writing) res.write(': ping\n\n'); }, 25_000);
  res.once('close', () => {
    clearInterval(ping);
    viewers.delete(viewer);
    if (viewers.size) { resized(); return; }
    // nobody looks: no frames; the connection goes a while later (the panel shown again soon takes it up as it is),
    // and a browser the user had taken goes back to the agent (else its calls waited for someone who left)
    stopCast();
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (viewers.size) return;
      disconnect();
      if (panelState().user) setUserControl(false, 'nobody had the panel open any more');
    }, browserViewTiming.closeMs);
    closeTimer.unref?.();
  });
  if (v.cdp) { if (v.session) resized(); else choose(want && v.pages.has(want) ? want : pickPage()); } else connect();
}

function resized() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (viewers.size) startCast(); }, browserViewTiming.resizeMs);
}

// The panel's size changed (device pixels).
export function viewSize(id, w, h) {
  const viewer = [...viewers].find((x) => x.id === id);
  if (!viewer) return { ok: false };
  viewer.w = Number(w) || 0;
  viewer.h = Number(h) || 0;
  resized();
  return { ok: true };
}

// ---------------------------------------------------------------- what the panel does

const need = () => { if (!v.cdp || !v.session) throw Object.assign(new Error('浏览器没有在显示页面'), { status: 409 }); };
const mods = (n) => (Number.isInteger(n) && n >= 0 && n < 16 ? n : 0);
const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

// Input to the page shown, its reply; or null as soon as the page opens an alert, confirm or prompt (the page is then
// stopped in it, and the reply, of the click that opened it, only comes once it is answered: see viewAction dialog).
function pageInput(method, params) {
  const command = onPage(method, params).catch(() => {});
  if (v.dialog) return Promise.resolve(null);
  return new Promise((resolve) => {
    const opened = () => { dialogWaiters.delete(opened); resolve(null); };
    dialogWaiters.add(opened);
    command.then((r) => { dialogWaiters.delete(opened); resolve(r); });
  });
}

// What is at a point of the page (CSS pixels), for the agent: {role, name}. Runs in the page; null when nothing is
// known (a frame of another site, a page loading).
const DESCRIBE_AT = `(x, y) => {
  let el = document.elementFromPoint(x, y);
  while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
  if (!el) return null;
  if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return { role: 'frame', name: el.title || '' };
  const t = el.closest('a[href],button,input,textarea,select,summary,label,[role],[contenteditable=""],[contenteditable="true"]') || el;
  const tag = t.tagName.toLowerCase();
  const type = tag === 'input' ? String(t.type || 'text').toLowerCase() : '';
  const role = t.getAttribute('role') || (t.isContentEditable ? 'editor' : tag === 'a' ? 'link' : tag === 'input' ? (['button', 'submit', 'reset', 'checkbox', 'radio'].includes(type) ? (type === 'submit' || type === 'reset' ? 'button' : type) : type === 'password' ? 'password field' : 'field') : tag === 'textarea' ? 'field' : tag === 'select' ? 'list' : tag);
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
  let name = clean(t.getAttribute('aria-label') || t.getAttribute('title') || t.getAttribute('alt'));
  if (!name && (tag === 'input' || tag === 'textarea')) name = clean(t.placeholder || (t.labels && t.labels[0] && t.labels[0].innerText) || t.name || (['button', 'submit', 'reset'].includes(type) ? t.value : ''));
  if (!name && tag !== 'input' && tag !== 'textarea' && t !== document.body && t !== document.documentElement && t.childElementCount < 30) name = clean(t.innerText);
  return { role, name };
}`;

// Where the caret is in the page (CSS pixels), and the field it is in: {x, y, h, field: {role, name, password}}, or
// null when the focus is in no field. The panel's hidden text box goes there, and with it an input method's window.
// In a text field the caret is measured on a copy of its text up to the caret, laid out the same way.
const CARET = `() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement || el.tagName === 'IFRAME') return null;
  const tag = el.tagName;
  const type = tag === 'INPUT' ? String(el.type || 'text').toLowerCase() : '';
  const textual = tag === 'TEXTAREA' || (tag === 'INPUT' && ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(type));
  if (!textual && !el.isContentEditable) return null;
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
  const field = { role: el.isContentEditable ? 'editor' : type === 'password' ? 'password field' : 'field', name: clean(el.getAttribute('aria-label') || el.placeholder || (el.labels && el.labels[0] && el.labels[0].innerText) || el.name || el.title), password: type === 'password' };
  const b = el.getBoundingClientRect();
  let x = b.left + 2, y = b.top, h = Math.min(b.height, 24);
  if (el.isContentEditable) {
    const sel = getSelection();
    if (sel.rangeCount) {
      const r = sel.getRangeAt(0).cloneRange();
      r.collapse(false);
      const rr = r.getClientRects()[0] || r.getBoundingClientRect();
      if (rr && (rr.height || rr.left)) { x = rr.left; y = rr.top; h = rr.height || 16; }
    }
  } else if (typeof el.selectionEnd === 'number') {
    const cs = getComputedStyle(el);
    const m = document.createElement('div');
    for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'textTransform', 'wordSpacing', 'textIndent', 'paddingLeft', 'paddingTop', 'paddingRight', 'borderLeftWidth', 'borderTopWidth', 'borderStyle', 'boxSizing', 'lineHeight', 'tabSize']) m.style[p] = cs[p];
    Object.assign(m.style, { position: 'fixed', visibility: 'hidden', left: '0', top: '0', whiteSpace: tag === 'TEXTAREA' ? 'pre-wrap' : 'pre', overflowWrap: 'break-word', width: tag === 'TEXTAREA' ? b.width + 'px' : 'auto' });
    m.textContent = type === 'password' ? '\\u2022'.repeat(el.selectionEnd) : el.value.slice(0, el.selectionEnd);
    const mark = document.createElement('span');
    mark.textContent = '\\u200b';
    m.appendChild(mark);
    document.documentElement.appendChild(m);
    const mr = mark.getBoundingClientRect(), base = m.getBoundingClientRect();
    m.remove();
    h = mr.height || parseFloat(cs.fontSize) * 1.2 || 16;
    x = Math.min(Math.max(b.left + (mr.left - base.left) - el.scrollLeft, b.left), b.right - 2);
    y = tag === 'TEXTAREA' ? Math.min(Math.max(b.top + (mr.top - base.top) - el.scrollTop, b.top), b.bottom - h) : b.top + (b.height - h) / 2;
  }
  return { x, y, h, field };
}`;

// The text selected in the page shown (none in a password field), for the user's clipboard.
const SELECTION = `() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
    if (el.type === 'password') return '';
    if (typeof el.selectionStart === 'number' && el.selectionEnd > el.selectionStart) return el.value.slice(el.selectionStart, el.selectionEnd);
  }
  return String(getSelection() || '');
}`;

async function inPage(fn, args = []) {
  if (!v.session || v.dialog) return null;
  const r = await onPage('Runtime.evaluate', { expression: `(${fn})(${args.map((a) => JSON.stringify(a)).join(',')})`, returnByValue: true }, { timeoutMs: 1500 }).catch(() => null);
  return r && !r.exceptionDetails ? r.result?.value ?? null : null;
}

const named = (what) => (what ? `${what.role}${what.name ? ` ${JSON.stringify(what.name)}` : ''}` : '');
const fieldName = () => named(field);

async function lookUpCaret() {
  const c = await inPage(CARET);
  const ok = c && [c.x, c.y, c.h].every(Number.isFinite);
  field = ok && c.field ? { role: String(c.field.role || 'field').slice(0, 20), name: String(c.field.name || '').slice(0, 60), password: Boolean(c.field.password) } : null;
  return ok ? { x: c.x, y: c.y, h: c.h } : null;
}

const KEY_NAMES = new Set(['Enter', 'Tab', 'Escape']);
const keyName = (key, m) => [m & 2 ? 'Ctrl' : '', m & 4 ? (process.platform === 'darwin' ? 'Cmd' : 'Meta') : '', m & 1 ? 'Alt' : '', m & 8 ? 'Shift' : '', key.length === 1 ? key.toUpperCase() : key].filter(Boolean).join('+');

// The user's input, in order: [{type: 'mouse', kind: down|up|move, x, y, button, buttons, count, mods},
// {type: 'wheel', x, y, dx, dy, mods}, {type: 'key', kind: down|up, key, code, keyCode, text, mods}, {type: 'text', text},
// {type: 'selection'}] with x, y in the page's CSS pixels. Replies {caret} after input that may have moved it (where
// the panel puts its hidden text box) and {selection} for a selection asked for (the text selected then).
export async function viewInput(events) {
  need();
  let caretMoved = false, fieldStale = false, selection;
  for (const e of (Array.isArray(events) ? events : []).slice(0, 500)) {
    if (!e || typeof e !== 'object') continue;
    if (v.dialog) break; // (the page runs nothing, input included, until its dialog is answered)
    if (e.type === 'mouse') {
      const type = e.kind === 'down' ? 'mousePressed' : e.kind === 'up' ? 'mouseReleased' : 'mouseMoved';
      const button = ['left', 'middle', 'right', 'back', 'forward'].includes(e.button) ? e.button : 'none';
      if (type === 'mousePressed') {
        noteUserInput();
        if (num(e.count) <= 1) {
          const what = named(await inPage(DESCRIBE_AT, [num(e.x), num(e.y)]));
          logPanel(v.shown, `${button === 'right' ? 'right-clicked' : 'clicked'} ${what || `at ${Math.round(num(e.x))},${Math.round(num(e.y))}`}`);
        }
      }
      if (type !== 'mouseMoved') caretMoved = fieldStale = true;
      await pageInput('Input.dispatchMouseEvent', { type, x: num(e.x), y: num(e.y), button: type === 'mouseMoved' && !e.buttons ? 'none' : button, buttons: mods(e.buttons) || 0, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, Math.min(3, num(e.count) || 1)), modifiers: mods(e.mods) });
    } else if (e.type === 'wheel') {
      await pageInput('Input.dispatchMouseEvent', { type: 'mouseWheel', x: num(e.x), y: num(e.y), deltaX: num(e.dx), deltaY: num(e.dy), modifiers: mods(e.mods) });
    } else if (e.type === 'key') {
      const key = String(e.key || '').slice(0, 30);
      const text = typeof e.text === 'string' ? e.text.slice(0, 4) : '';
      const down = e.kind !== 'up';
      if (down) {
        noteUserInput();
        if (fieldStale) { await lookUpCaret(); fieldStale = false; }
        const m = mods(e.mods);
        if (text && text !== '\r' && !(m & 6)) logPanel(v.shown, '', { chars: [...text].length, field: fieldName() });
        else if (KEY_NAMES.has(key) || ((m & 6) && key.length === 1)) logPanel(v.shown, `pressed ${keyName(key, m)}${key === 'Enter' && field ? ` in ${fieldName()}` : ''}`);
        caretMoved = true;
      }
      const params = { type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp', key, code: String(e.code || '').slice(0, 30), windowsVirtualKeyCode: num(e.keyCode), nativeVirtualKeyCode: num(e.keyCode), modifiers: mods(e.mods), ...(text && down ? { text, unmodifiedText: text } : {}) };
      const command = process.platform === 'darwin' && down && (mods(e.mods) & 4) ? MAC_COMMANDS[key.toLowerCase()] : null;
      if (command) params.commands = [command];
      await pageInput('Input.dispatchKeyEvent', params);
    } else if (e.type === 'text' && typeof e.text === 'string' && e.text) {
      noteUserInput();
      if (fieldStale) { await lookUpCaret(); fieldStale = false; }
      logPanel(v.shown, '', { chars: [...e.text].length, field: fieldName() });
      caretMoved = true;
      await pageInput('Input.insertText', { text: e.text.slice(0, 100_000) });
    } else if (e.type === 'selection') {
      selection = String((await inPage(SELECTION)) ?? '').slice(0, 1_000_000);
    }
  }
  const out = { ok: true };
  if (caretMoved && !v.dialog) out.caret = await lookUpCaret();
  if (selection !== undefined) out.selection = selection;
  return out;
}

// What the address bar takes: an address, a host (https://), or else words to search for, as a browser does.
export function addressOf(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (/^[a-z][\w+.-]*:/i.test(s) && !/^[\w.-]+:\d+(\/|$)/.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|\[[\da-f:]+\])(:\d+)?(\/|$)/i.test(s) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) || /^[\w.-]+:\d+(\/|$)/.test(s)) {
    return `${/^(localhost|127\.|\[)/i.test(s) || /:\d+/.test(s.split('/')[0]) ? 'http' : 'https'}://${s}`;
  }
  return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
}

// The toolbar: {do: back|forward|reload|stop|navigate (url)|select (id)|new|close (id)|dialog (accept, text)|window (show)
// |control (on: the user takes the browser, or hands it back)|selection (the text selected, for the clipboard)}
export async function viewAction(body = {}) {
  const what = body.do;
  if (what === 'start') return startBrowser();
  if (what === 'control') { setUserControl(Boolean(body.on)); return state(); }
  if (!v.cdp) throw Object.assign(new Error('claude-pro 的浏览器没有在运行'), { status: 409 });
  const pageName = (id) => { const p = v.pages.get(id); return p ? `${JSON.stringify((p.title || '').slice(0, 60))} (${safeUrl(p.url)})` : ''; };
  if (['select', 'new', 'close', 'navigate', 'back', 'forward', 'reload', 'dialog'].includes(what)) noteUserInput();
  if (what === 'select') {
    if (!v.pages.has(body.id)) throw Object.assign(new Error('没有这个标签页了'), { status: 404 });
    if (body.id !== v.shown) logPanel(body.id, `switched to this tab, ${pageName(body.id)}`);
    await choose(body.id);
    return state();
  }
  if (what === 'new') {
    const url = addressOf(body.url) || 'about:blank';
    const { targetId } = await send('Target.createTarget', { url });
    track({ targetId, type: 'page', title: '', url: 'about:blank' });
    logPanel(targetId, `opened a new tab${url === 'about:blank' ? '' : ` at ${safeUrl(url)}`}`);
    await choose(targetId);
    return state();
  }
  if (what === 'close') {
    const id = body.id || v.shown;
    if (v.pages.has(id)) logPanel(id, `closed this tab, ${pageName(id)}`);
    await send('Target.closeTarget', { targetId: id }).catch(() => {});
    return { ok: true };
  }
  if (what === 'quit') { logPanel(null, 'closed the browser'); await send('Browser.close').catch(() => {}); return { ok: true }; }
  if (what === 'window') { await placeWindow(Boolean(body.show)); return state(); }
  need();
  if (what === 'selection') return { text: String((await inPage(SELECTION)) ?? '').slice(0, 1_000_000) };
  if (what === 'navigate') {
    const url = addressOf(body.url);
    if (!url) throw Object.assign(new Error('请输入网址或要搜索的字'), { status: 400 });
    logPanel(v.shown, `went to ${safeUrl(url)}`);
    const r = await onPage('Page.navigate', { url });
    if (r.errorText) throw Object.assign(new Error(`打不开 ${url}：${r.errorText}`), { status: 400 });
    return { ok: true, url };
  }
  if (what === 'back' || what === 'forward') {
    const { currentIndex, entries } = await onPage('Page.getNavigationHistory');
    const entry = entries[currentIndex + (what === 'back' ? -1 : 1)];
    if (entry) {
      logPanel(v.shown, `went ${what} to ${safeUrl(entry.url)}`);
      await onPage('Page.navigateToHistoryEntry', { entryId: entry.id });
    }
    return { ok: true };
  }
  if (what === 'reload') { logPanel(v.shown, 'reloaded the page'); await onPage('Page.reload', { ignoreCache: Boolean(body.hard) }); return { ok: true }; }
  if (what === 'stop') { await onPage('Page.stopLoading'); return { ok: true }; }
  if (what === 'dialog') {
    if (!v.dialog) return { ok: true };
    const accept = body.accept !== false;
    logPanel(v.shown, `answered the page's ${v.dialog.type} ${JSON.stringify(String(v.dialog.message || '').slice(0, 60))} with ${accept ? 'OK' : 'Cancel'}`);
    await onPage('Page.handleJavaScriptDialog', { accept, ...(typeof body.text === 'string' ? { promptText: body.text } : {}) });
    v.dialog = null;
    broadcast(state());
    return { ok: true };
  }
  throw Object.assign(new Error(`unknown action ${what}`), { status: 400 });
}

// The browser started from the panel (its window off the screen: ownBrowserOptions.panel), then shown.
async function startBrowser() {
  if (v.cdp) return state();
  v.starting = true;
  broadcast(state());
  try {
    await ownBrowserUrl({ start: true });
  } catch (e) {
    v.error = `启动不了浏览器：${e.message}`;
    throw Object.assign(new Error(v.error), { status: 500 });
  } finally {
    v.starting = false;
  }
  await connect();
  return state();
}

// The browser's window on the screen (to use it there: a file to drag in, a window of its own) or off it again.
async function placeWindow(show) {
  if (!v.shown) return;
  const { windowId, bounds } = await send('Browser.getWindowForTarget', { targetId: v.shown });
  if (bounds.windowState === 'minimized' || bounds.windowState === 'maximized') await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await send('Browser.setWindowBounds', { windowId, bounds: show ? { left: 80, top: 60 } : { left: OFFSCREEN, top: OFFSCREEN } });
  v.onScreen = show;
}

async function placeKnown() {
  try {
    const { bounds } = await send('Browser.getWindowForTarget', { targetId: v.shown });
    v.onScreen = bounds.windowState !== 'minimized' && (bounds.left ?? 0) > -10_000;
  } catch { /* as it was */ }
}

// The agent selected a tab in claude-pro's own browser (session.js): it takes the view, unless the user acts in the
// panel or has taken the browser (the view stays where they are).
onOwnBrowserSelect((targetId) => {
  agentTarget = targetId;
  if (userActive()) return;
  if (v.cdp && v.shown !== targetId) {
    if (!v.pages.has(targetId)) track({ targetId, type: 'page', title: '', url: '' });
    choose(targetId);
  }
});

// who has the browser, and agents waiting for it: the panels show it
onPanelChange(() => stateChanged());

export function closeBrowserView() {
  for (const viewer of viewers) { try { viewer.res.end(); } catch { /* gone */ } }
  viewers.clear();
  clearTimeout(closeTimer);
  clearTimeout(pollTimer);
  disconnect();
}

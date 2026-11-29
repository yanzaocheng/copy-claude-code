// The web console's 浏览器 panel (web/js/dock-browser.js): claude-pro's own browser, the one the sessions' Browser tool
// uses here (see ownBrowserOptions), shown live, with the user's clicks, keys and typing sent into it. Nothing is drawn
// again here: the page's own frames (Page.startScreencast) go to the panel as they are, and its input goes back as the
// DevTools input events the page takes as a person's. A page's scripts never run in the console's page (an iframe or a
// webview would let a page reach the console: Cursor's built-in browser had that hole, EMBRACE, 2026-10).
//
// One view for every panel open on it: one page is shown at a time (the one the agent selected last, a tab that was
// just opened, or the one the user picked), and frames are made only while a panel shows it, at most frameMs apart
// (Chrome makes the next one only once the last is acknowledged). A panel that cannot take frames as fast (远程访问
// from a phone) gets the newest when it is ready, never a queue.
// The page is laid out at the panel's size, at its pixel density (Emulation.setDeviceMetricsOverride on the page shown,
// the largest panel's when several look): it fills the panel, one pixel of the page to one of the screen, as a page in a
// window of that size would be, not a 1280-wide one shrunk into it. The override is the panel's session's: it goes
// with the panel (the page is then as wide as the browser's window again, for the agent), and is let go while the
// window is on the desktop (the page then fits that window, the panel shrinks it). Frames are of better quality while
// no panel is 远程访问 (no bandwidth to spare there). Input comes as
// ordered batches (POST), as the terminals' does: the tunnel of 远程访问 carries no WebSocket.
//
// The user and the agent share the browser (browser/panel.js): the user can take it (the agent's calls wait), the
// view does not jump to the agent's tab while the user acts, and what the user does is written down for the agent:
// what they clicked and in which field they typed (how much, never what), the pages they went to.
//
// Also: 选取元素 (an element of the page pointed at, described for the conversation, with the ref the Browser tool
// takes); pages of this machine opened here (a link to localhost in the conversation, the servers listening here);
// files between the page and the user's device: the browser's downloads land in the Downloads folder and can be
// fetched to the device, and a file field of the page (its chooser, or files dropped on it) takes files sent up from
// the device.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Cdp } from '../browser/cdp.js';
import { ownBrowserUrl, restartOwnBrowser, safeUrl } from '../browser/session.js';
import { onOwnBrowserSelect, onPanelChange, panelState, setUserControl, noteUserInput, userActive, logPanel, noteDownload, setPanelShownTab } from '../browser/panel.js';
import { CONFIG_DIR } from '../config.js';
import { runAsync } from '../utils/shell.js';
import { spawn } from '../utils/proc.js';

export const browserViewTiming = { frameMs: 66, closeMs: 30_000, pollMs: 2000, resizeMs: 200, stateMs: 150 };
const MAX_W = 2560, MAX_H = 1600; // CSS pixels
const QUALITY = { local: 85, remote: 70 };
const OFFSCREEN = -32000;
// macOS takes editing shortcuts from its text system, which synthetic key events do not reach (as in session.js)
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };

const viewers = new Set(); // {id, res, w, h (device pixels), dpr, remote, writing, frame (newest not sent yet)}
let viewerSeq = 0;
const v = {
  cdp: null, connecting: null, url: null,
  pages: new Map(), // targetId -> {id, title, url, at (when it was last shown or selected)}
  shown: null, session: null, // the page shown and the DevTools session attached to it
  cast: null, // how frames are made: {w, h, dpr, quality, fit (the page laid out at the panel's size)}
  frame: null, // the newest: {d, w, h}
  history: { back: false, forward: false },
  dialog: null, // {type, message, defaultPrompt}: an alert, confirm or prompt open in the page shown
  chooser: null, // {multiple, backendNodeId}: the page shown asks for files (its file field was clicked)
  onScreen: false, error: '', starting: false,
  marked: false, // its pages see it as automated (navigator.webdriver): an older claude-pro started it, see session.js
};
let switching = Promise.resolve();
let want = null; // the page to show: the newest choice (the switches in a row show the last one)
let ackTimer = 0, lastAck = 0, closeTimer = 0, pollTimer = 0, resizeTimer = 0, stateTimer = 0;
let lastAgain = 0;
let agentTarget = null; // the tab a session's Browser tool selected last
let field = null; // the field the focus is in on the page shown, from the last caret looked up: {role, name, password}
const dialogWaiters = new Set();

const failWith = (status, message) => Object.assign(new Error(message), { status });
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
    marked: v.marked,
    chooser: v.chooser ? { multiple: v.chooser.multiple } : null,
    downloads: [...downloads.values()].map((d) => ({ id: d.id, name: d.name, state: d.state, received: d.received, total: d.total, path: d.path, error: d.error })),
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
  v.shown = v.session = v.cast = v.frame = v.dialog = v.chooser = null;
  v.history = { back: false, forward: false };
  v.marked = false;
  v.error = reason;
}

// `keep`: connected although no panel is open yet (a page to open in it, the panel coming): let go a while later if
// none comes.
async function connect({ keep = false } = {}) {
  if (v.cdp) return;
  if (v.connecting) return v.connecting;
  v.connecting = (async () => {
    const url = await ownBrowserUrl();
    if (!url) { reset(); return; }
    const cdp = await Cdp.connect(url, { timeoutMs: 10_000 });
    if (!viewers.size && !keep) { cdp.close(); return; }
    v.cdp = cdp;
    v.url = url;
    v.error = '';
    // (the pages there are first: turning discovery on reports each as created, and a page created takes the view)
    const { targetInfos } = await send('Target.getTargets');
    for (const t of targetInfos) track(t);
    cdp.on(onEvent);
    await send('Target.setDiscoverTargets', { discover: true });
    await takeDownloads();
    await choose(pickPage());
    if (!viewers.size) closeLater();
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
  if (method === 'Browser.downloadWillBegin') { downloadBegan(params); return; }
  if (method === 'Browser.downloadProgress') { downloadProgressed(params); return; }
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
    case 'Page.fileChooserOpened':
      if (params.backendNodeId) { v.chooser = { multiple: params.mode === 'selectMultiple', backendNodeId: params.backendNodeId }; broadcast(state()); }
      break;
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
  v.session = v.cast = v.dialog = v.chooser = v.frame = field = null; // (the page before's last frame is not this one's)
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
  // (a file field clicked here opens no window of the browser's, off the screen where nobody sees it: the panel asks)
  await onPage('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
  refreshHistory();
  await placeKnown();
  v.marked = (await inPage('() => navigator.webdriver')) === true;
  broadcast(state());
  if (viewers.size) { setPanelShownTab(targetId); await startCast(); }
}

// How frames are made: the largest panel's size (CSS pixels) and pixel density, and their quality.
function wanted() {
  let big = null;
  for (const viewer of viewers) if (!big || viewer.w * viewer.h > big.w * big.h) big = viewer;
  const dpr = Math.min(3, Math.max(1, Number(big?.dpr) || 1));
  const w = Math.round(Math.min(MAX_W, Math.max(320, (big?.w || 1280 * dpr) / dpr)));
  const h = Math.round(Math.min(MAX_H, Math.max(200, (big?.h || 800 * dpr) / dpr)));
  const remote = [...viewers].some((x) => x.remote);
  return { w, h, dpr, quality: remote ? QUALITY.remote : QUALITY.local, fit: !v.onScreen };
}

async function startCast() {
  if (!v.session) return;
  const want = wanted();
  const c = v.cast;
  if (c && c.w === want.w && c.h === want.h && c.dpr === want.dpr && c.quality === want.quality && c.fit === want.fit) return;
  if (c) await onPage('Page.stopScreencast').catch(() => {});
  v.cast = want;
  if (want.fit) await onPage('Emulation.setDeviceMetricsOverride', { width: want.w, height: want.h, deviceScaleFactor: want.dpr, mobile: false }).catch(() => {});
  else if (c?.fit) await onPage('Emulation.clearDeviceMetricsOverride').catch(() => {});
  await onPage('Page.startScreencast', { format: 'jpeg', quality: want.quality, maxWidth: Math.round(want.w * want.dpr), maxHeight: Math.round(want.h * want.dpr) }).catch((e) => { v.cast = null; v.error = `画面取不到：${e.message}`; broadcast(state()); });
}

// (nobody looks: no frames, and the page as wide as the window again, for the agent)
async function stopCast() {
  if (!v.cast) return;
  const fitted = v.cast.fit;
  v.cast = null;
  if (!v.session) return;
  await onPage('Page.stopScreencast').catch(() => {});
  if (fitted) await onPage('Emulation.clearDeviceMetricsOverride').catch(() => {});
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
// `remote`: through 远程访问.
export function openView(res, { w = 0, h = 0, dpr = 1, remote = false } = {}) {
  const viewer = { id: `v${++viewerSeq}`, res, w: Number(w) || 0, h: Number(h) || 0, dpr: Number(dpr) || 1, remote, writing: false, frame: null };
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
    stopCast();
    closeLater();
  });
  if (v.cdp) { if (v.session) resized(); else choose(want && v.pages.has(want) ? want : pickPage()); } else connect();
}

// Nobody looks: no frames; the connection goes a while later (the panel shown again soon takes it up as it is), and a
// browser the user had taken goes back to the agent (else its calls waited for someone who left).
function closeLater() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (viewers.size) return;
    setPanelShownTab(null);
    disconnect();
    if (panelState().user) setUserControl(false, 'nobody had the panel open any more');
  }, browserViewTiming.closeMs);
  closeTimer.unref?.();
}

function resized() {
  if (v.session) setPanelShownTab(v.shown);
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (viewers.size) startCast(); }, browserViewTiming.resizeMs);
}

// The panel's size changed (device pixels, and how many of them a CSS pixel is).
export function viewSize(id, w, h, dpr) {
  const viewer = [...viewers].find((x) => x.id === id);
  if (!viewer) return { ok: false };
  viewer.w = Number(w) || 0;
  viewer.h = Number(h) || 0;
  if (Number(dpr) > 0) viewer.dpr = Number(dpr);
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
  const role = t.getAttribute('role') || (t.isContentEditable ? 'editor' : tag === 'a' ? 'link' : tag === 'input' ? (['button', 'submit', 'reset', 'checkbox', 'radio'].includes(type) ? (type === 'submit' || type === 'reset' ? 'button' : type) : type === 'password' ? 'password field' : type === 'file' ? 'file field' : 'field') : tag === 'textarea' ? 'field' : tag === 'select' ? 'list' : tag);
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

// 选取元素: the element at a point (CSS pixels of the page), into frames of the same site: the element itself, or the
// control around it when that is a small one (a button of an icon and a word), as a person points at it. Returns
// {el, ox, oy} (where its frame is in the page) or null.
const FIND_AT = `(x, y) => {
  let doc = document, ox = 0, oy = 0, el = null;
  for (let depth = 0; depth < 6; depth++) {
    let hit = doc.elementFromPoint(x - ox, y - oy);
    while (hit && hit.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x - ox, y - oy); if (!inner || inner === hit) break; hit = inner; }
    if (!hit) break;
    el = hit;
    if (hit.tagName !== 'IFRAME' && hit.tagName !== 'FRAME') break;
    let inner = null;
    try { inner = hit.contentDocument; } catch (e) { inner = null; }
    if (!inner) break;
    const r = hit.getBoundingClientRect(), cs = getComputedStyle(hit);
    ox += r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
    oy += r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
    doc = inner;
  }
  if (!el) return null;
  const control = el.closest && el.closest('a[href],button,summary,label,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option]');
  return { el: control && control !== el && control.querySelectorAll('*').length <= 8 ? control : el, ox, oy };
}`;

// What the panel outlines while the pointer moves in 选取元素: {x, y, w, h, label} (page CSS pixels).
const HOVER_AT = `(x, y) => {
  const f = (${FIND_AT})(x, y);
  if (!f) return null;
  const el = f.el, r = el.getBoundingClientRect();
  let label = el.tagName.toLowerCase();
  if (el.id) label += '#' + el.id;
  else { const cls = [...el.classList].slice(0, 2); if (cls.length) label += '.' + cls.join('.'); }
  return { x: r.left + f.ox, y: r.top + f.oy, w: r.width, h: r.height, label: label.slice(0, 80) + '  ' + Math.round(r.width) + '\u00d7' + Math.round(r.height) };
}`;

// The element picked, described for the conversation (runs on it): its role and name, its text, a CSS selector (up to
// the nearest ancestor with an id), its tag as HTML (no password, long values cut), its size.
const DESCRIBE_EL = `function () {
  const el = this;
  const clean = (s, n) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, n);
  const tag = el.tagName.toLowerCase();
  const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
  const role = el.getAttribute('role') || (el.isContentEditable ? 'editor' : tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? (['button', 'submit', 'reset'].includes(type) ? 'button' : ['checkbox', 'radio'].includes(type) ? type : type === 'password' ? 'password field' : 'field') : tag === 'textarea' ? 'field' : tag === 'select' ? 'list' : tag === 'img' ? 'image' : /^h[1-6]$/.test(tag) ? 'heading' : tag);
  let name = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt'), 80);
  if (!name && (tag === 'input' || tag === 'textarea')) name = clean(el.placeholder || (el.labels && el.labels[0] && el.labels[0].innerText) || el.name || (['button', 'submit', 'reset'].includes(type) ? el.value : ''), 80);
  const text = tag === 'input' || tag === 'textarea' || tag === 'select' ? '' : clean(el.innerText, 160);
  if (!name && text.length <= 80) name = text;
  const safe = (s) => /^[A-Za-z_][\\w-]*$/.test(s);
  const part = (e) => {
    let s = e.tagName.toLowerCase();
    if (e.id && safe(e.id)) return s + '#' + e.id;
    const cls = [...e.classList].filter((c) => safe(c) && c.length <= 40).slice(0, 3);
    if (cls.length) s += '.' + cls.join('.');
    const p = e.parentElement;
    if (p) { const same = [...p.children].filter((c) => c.tagName === e.tagName); if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(e) + 1) + ')'; }
    return s;
  };
  const parts = [];
  for (let e = el; e && e.nodeType === 1 && parts.length < 6; e = e.parentElement) {
    const p = part(e);
    parts.unshift(p);
    if (p.includes('#') || e.tagName === 'BODY') break;
  }
  const shallow = el.cloneNode(false);
  if (type === 'password' || type === 'hidden') shallow.removeAttribute('value');
  for (const a of [...shallow.attributes]) if (a.value.length > 120) shallow.setAttribute(a.name, a.value.slice(0, 117) + '...');
  let html = shallow.outerHTML;
  const close = /<\\/[\\w-]+>$/.exec(html);
  if (close && text) html = html.slice(0, close.index) + text.slice(0, 120) + close[0];
  else if (close && el.children.length) html = html.slice(0, close.index) + '\u2026' + close[0];
  const r = el.getBoundingClientRect();
  return { role, name, text, selector: parts.join(' > '), html: html.slice(0, 400), w: Math.round(r.width), h: Math.round(r.height), frame: el.ownerDocument !== document };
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

// The tab's id as the Browser tool names it (session.js relabel): "t" and the start of its targetId, as long as it
// takes to tell it from the other tabs.
function tabIdOf(targetId) {
  const hex = /^[0-9a-f]{8,}$/i.test(targetId || '') ? targetId.toLowerCase() : null;
  if (!hex) return null;
  const others = [...v.pages.keys()].filter((k) => k !== targetId && /^[0-9a-f]{8,}$/i.test(k)).map((k) => k.toLowerCase());
  let len = 4;
  while (len < hex.length && others.some((o) => o.startsWith(hex.slice(0, len)))) len++;
  return `t${hex.slice(0, len)}`;
}

// The element picked at a point: DESCRIBE_EL's description, with its ref (the Browser tool's [ref=e…]: the node's id in
// the browser, the same in every connection), its tab and the page.
async function pickAt(x, y) {
  if (!v.session || v.dialog) return null;
  const group = 'claude-pro-panel';
  const r = await onPage('Runtime.evaluate', { expression: `((${FIND_AT})(${x}, ${y}) || {}).el || null`, objectGroup: group }, { timeoutMs: 3000 }).catch(() => null);
  const objectId = r?.result?.objectId;
  if (!objectId) return null;
  try {
    const [described, d] = await Promise.all([
      onPage('DOM.describeNode', { objectId }).catch(() => null),
      onPage('Runtime.callFunctionOn', { objectId, functionDeclaration: DESCRIBE_EL, returnByValue: true }),
    ]);
    const info = d?.exceptionDetails ? null : d?.result?.value;
    if (!info) return null;
    const page = v.pages.get(v.shown);
    const id = described?.node?.backendNodeId;
    return { ...info, ref: id ? `e${id}` : null, tab: tabIdOf(v.shown), url: page?.url || '', title: page?.title || '' };
  } catch { return null; } finally {
    onPage('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {});
  }
}

const KEY_NAMES = new Set(['Enter', 'Tab', 'Escape']);
const keyName = (key, m) => [m & 2 ? 'Ctrl' : '', m & 4 ? (process.platform === 'darwin' ? 'Cmd' : 'Meta') : '', m & 1 ? 'Alt' : '', m & 8 ? 'Shift' : '', key.length === 1 ? key.toUpperCase() : key].filter(Boolean).join('+');

// The user's input, in order: [{type: 'mouse', kind: down|up|move, x, y, button, buttons, count, mods},
// {type: 'wheel', x, y, dx, dy, mods}, {type: 'key', kind: down|up, key, code, keyCode, text, mods}, {type: 'text', text},
// {type: 'selection'}, {type: 'hover', x, y}, {type: 'pick', x, y}] with x, y in the page's CSS pixels. Replies {caret}
// after input that may have moved it (where the panel puts its hidden text box), {selection} for a selection asked for
// (the text selected then), {hover} (the outline of 选取元素, for the last hover of the batch) and {picked} (the element
// picked; null: none there). Hovering and picking do not reach the page.
export async function viewInput(events) {
  need();
  let caretMoved = false, fieldStale = false, selection, hover = null, picked;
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
    } else if (e.type === 'hover') {
      hover = { x: num(e.x), y: num(e.y) };
    } else if (e.type === 'pick') {
      hover = null;
      picked = await pickAt(num(e.x), num(e.y));
    }
  }
  const out = { ok: true };
  if (hover) out.hover = await inPage(HOVER_AT, [hover.x, hover.y]);
  if (picked !== undefined) out.picked = picked;
  if (caretMoved && !v.dialog) out.caret = await lookUpCaret();
  if (selection !== undefined) out.selection = selection;
  return out;
}

// What the address bar takes: an address, a host (https://), or else words to search for, as a browser does.
// (0.0.0.0, which a dev server says it listens on, is no address to go to: this machine's own instead)
export function addressOf(text) {
  const s = String(text || '').trim().replace(/^(https?:\/\/)?0\.0\.0\.0(?=[:/]|$)/i, (m, scheme) => `${scheme || ''}localhost`);
  if (!s) return null;
  if (/^[a-z][\w+.-]*:/i.test(s) && !/^[\w.-]+:\d+(\/|$)/.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|\[[\da-f:]+\])(:\d+)?(\/|$)/i.test(s) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) || /^[\w.-]+:\d+(\/|$)/.test(s)) {
    return `${/^(localhost|127\.|\[)/i.test(s) || /:\d+/.test(s.split('/')[0]) ? 'http' : 'https'}://${s}`;
  }
  return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
}

// The toolbar: {do: back|forward|reload|stop|navigate (url)|select (id)|new|close (id)|dialog (accept, text)|window (show)
// |control (on: the user takes the browser, or hands it back)|selection (the text selected, for the clipboard)
// |open (url: a page of this machine, see openPage)|files (paths: for the page's file chooser)|chooser (it is let be)
// |drop (x, y, paths: files dropped on the page)|reveal (id: a download in its folder)|clear (the finished downloads)}
// Paths of files are the ones receiveUpload gave.
export async function viewAction(body = {}) {
  const what = body.do;
  if (what === 'start') return startBrowser();
  if (what === 'restart') {
    logPanel(null, 'restarted the browser (its tabs were closed)');
    v.starting = true;
    broadcast(state());
    try { await restartOwnBrowser(); } catch (e) { v.error = `重新启动不了浏览器：${e.message}`; } finally { v.starting = false; }
    disconnect();
    await connect({ keep: true });
    return state();
  }
  if (what === 'control') { setUserControl(Boolean(body.on)); return state(); }
  if (what === 'open') return openPage(body.url);
  if (what === 'reveal') {
    const d = downloads.get(body.id);
    if (!d?.path || !fs.existsSync(d.path)) throw failWith(404, '文件已经不在了');
    reveal(d.path);
    return { ok: true };
  }
  if (what === 'clear') {
    for (const [id, d] of downloads) if (d.state !== 'running') downloads.delete(id);
    broadcast(state());
    return { ok: true };
  }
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
  if (what === 'chooser') { v.chooser = null; broadcast(state()); return { ok: true }; }
  if (what === 'files') {
    const chooser = v.chooser;
    if (!chooser) throw failWith(409, '网页已经不在等文件了');
    const paths = uploaded(body.paths);
    noteUserInput();
    v.chooser = null;
    await onPage('DOM.setFileInputFiles', { files: paths, backendNodeId: chooser.backendNodeId });
    logPanel(v.shown, `chose ${filesNamed(paths)} for the page's file field`);
    broadcast(state());
    return { ok: true };
  }
  if (what === 'drop') {
    const paths = uploaded(body.paths);
    const x = num(body.x), y = num(body.y);
    noteUserInput();
    const on = named(await inPage(DESCRIBE_AT, [x, y]));
    const data = { items: [], files: paths, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await pageInput('Input.dispatchDragEvent', { type, x, y, data, modifiers: 0 });
    logPanel(v.shown, `dropped ${filesNamed(paths)} on ${on || 'the page'}`);
    return { ok: true };
  }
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

// The browser started from the panel (its window off the screen: ownBrowserOptions.panel), then shown. `keep`: see
// connect.
async function startBrowser({ keep = false } = {}) {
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
  await connect({ keep });
  return state();
}

// A page of this machine (a link to localhost in the conversation, a server the address bar lists): in the tab that
// shows it already, loaded again (the agent changed the code), else in a new tab; the browser started when it is not
// running. The panel opens with it (dock.js).
async function openPage(text) {
  const url = addressOf(text);
  if (!url) throw failWith(400, '请给出网址');
  noteUserInput();
  if (!v.cdp) await startBrowser({ keep: true });
  if (!v.cdp) throw failWith(500, v.error || '连不上 claude-pro 的浏览器');
  const bare = (u) => String(u || '').replace(/\/$/, '');
  const same = [...v.pages.values()].find((p) => bare(p.url) === bare(url));
  if (same) {
    logPanel(same.id, `opened ${safeUrl(url)} again (loaded again)`);
    await choose(same.id);
    if (v.shown === same.id && v.session) await onPage('Page.reload').catch(() => {});
  } else {
    const { targetId } = await send('Target.createTarget', { url });
    track({ targetId, type: 'page', title: '', url });
    logPanel(targetId, `opened ${safeUrl(url)} in a new tab`);
    await choose(targetId);
  }
  return state();
}

// The browser's window on the screen (to use it there: a file to drag in, a window of its own) or off it again.
async function placeWindow(show) {
  if (!v.shown) return;
  const { windowId, bounds } = await send('Browser.getWindowForTarget', { targetId: v.shown });
  if (bounds.windowState === 'minimized' || bounds.windowState === 'maximized') await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await send('Browser.setWindowBounds', { windowId, bounds: show ? { left: 80, top: 60 } : { left: OFFSCREEN, top: OFFSCREEN } });
  v.onScreen = show;
  if (viewers.size) await startCast(); // (on the desktop the page fits its window; off it again, the panel)
}

async function placeKnown() {
  try {
    const { bounds } = await send('Browser.getWindowForTarget', { targetId: v.shown });
    v.onScreen = bounds.windowState !== 'minimized' && (bounds.left ?? 0) > -10_000;
  } catch { /* as it was */ }
}

// ---------------------------------------------------------------- files: downloads and uploads

// While a panel is open, the browser downloads for the console: each file under its download's id in a staging folder
// (Browser.setDownloadBehavior), then, done, moved to the user's Downloads folder under the site's name for it (made
// unique). The panel lists them and offers each to the device (远程访问) or in its folder (this machine); the agent is
// told where they went (browser/panel.js). Without a panel the browser downloads as it would by itself.
const DOWNLOADS_KEPT = 20;
const downloads = new Map(); // guid -> {id, name, url, state: running|done|failed|canceled, received, total, path, error}
let finishing = Promise.resolve();
const stagingDir = () => path.join(CONFIG_DIR, 'browser-downloads');
const uploadsDir = () => path.join(CONFIG_DIR, 'browser-uploads');
export const browserFileLimits = { uploadBytes: 1024 * 1024 * 1024, keepMs: 24 * 3600_000 };

function downloadsDir() {
  const dir = path.join(os.homedir(), 'Downloads');
  try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* none */ }
  return stagingDir();
}

// A file name from a site or a device, as one of this machine's: no folders in it, nothing Windows refuses.
export function cleanName(name, fallback = 'download') {
  // eslint-disable-next-line no-control-regex
  let s = String(name || '').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 180);
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = `_${s}`;
  return s || fallback;
}

function uniquePath(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const p = path.join(dir, i ? `${base} (${i})${ext}` : name);
    if (!fs.existsSync(p)) return p;
  }
  return path.join(dir, `${base} (${Date.now()})${ext}`);
}

const fmtSize = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
const filesNamed = (paths) => `${paths.length} file${paths.length === 1 ? '' : 's'} (${paths.slice(0, 5).map((p) => JSON.stringify(path.basename(p))).join(', ')}${paths.length > 5 ? ', …' : ''})`;

// (files of the folder older than keepMs: what a download or an upload left behind)
async function sweep(dir) {
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch { return; }
  for (const name of names) {
    const p = path.join(dir, name);
    try { if (Date.now() - (await fs.promises.stat(p)).mtimeMs > browserFileLimits.keepMs) await fs.promises.rm(p, { recursive: true, force: true }); } catch { /* in use */ }
  }
}

async function takeDownloads() {
  try {
    await fs.promises.mkdir(stagingDir(), { recursive: true });
    await send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: stagingDir(), eventsEnabled: true });
  } catch { /* the browser downloads by itself */ }
  sweep(stagingDir());
}

function downloadBegan(p) {
  downloads.set(p.guid, { id: p.guid, name: cleanName(p.suggestedFilename), url: p.url || '', state: 'running', received: 0, total: 0, path: '', error: '' });
  while (downloads.size > DOWNLOADS_KEPT) downloads.delete(downloads.keys().next().value);
  stateChanged();
}

function downloadProgressed(p) {
  const d = downloads.get(p.guid);
  if (!d || d.state !== 'running' || d.finishing) return;
  d.received = p.receivedBytes || 0;
  d.total = p.totalBytes || 0;
  if (p.state === 'canceled') {
    d.state = 'canceled';
    fs.promises.unlink(path.join(stagingDir(), d.id)).catch(() => {});
  } else if (p.state === 'completed') {
    d.finishing = true;
    finishing = finishing.then(() => finishDownload(d)).catch(() => {});
  }
  stateChanged();
}

async function finishDownload(d) {
  const from = path.join(stagingDir(), d.id);
  // (there once the browser says it is done; a moment given in case)
  for (let i = 0; i < 20 && !fs.existsSync(from); i++) await new Promise((r) => setTimeout(r, 100));
  // (not there: something else connected to the browser changed where it downloads, and it saved the file itself)
  if (!fs.existsSync(from)) { d.state = 'failed'; d.error = '浏览器把它存到了自己的下载位置'; d.finishing = false; stateChanged(); return; }
  try {
    const to = uniquePath(downloadsDir(), d.name);
    try { await fs.promises.rename(from, to); } catch { await fs.promises.copyFile(from, to); await fs.promises.unlink(from).catch(() => {}); }
    d.path = to;
    d.received = d.total = (await fs.promises.stat(to)).size;
    d.state = 'done';
    noteDownload(`${JSON.stringify(d.name)} (${fmtSize(d.received)}) saved to ${to}${d.url && !d.url.startsWith('data:') && !d.url.startsWith('blob:') ? ` (from ${safeUrl(d.url)})` : ''}`);
  } catch (e) {
    d.state = 'failed';
    d.error = e.message;
  }
  d.finishing = false;
  stateChanged();
}

// A download, to the device (GET /api/browser/download/<id>).
export function pipeDownload(id, res) {
  const d = downloads.get(id);
  if (!d || d.state !== 'done' || !d.path) throw failWith(404, '没有这个下载了');
  let st;
  try { st = fs.statSync(d.path); } catch { throw failWith(404, '文件已经不在了'); }
  const ascii = d.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(d.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}` });
  fs.createReadStream(d.path).on('error', () => res.destroy()).pipe(res);
}

// A file from the device for the page (POST /api/browser/upload?name=…, the file as the body): kept in a folder of its
// own a day. Resolves {path, name, size}.
export async function receiveUpload(req, name) {
  const root = uploadsDir();
  sweep(root);
  const dir = path.join(root, crypto.randomBytes(6).toString('hex'));
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, cleanName(name, 'file'));
  let size = 0;
  try {
    await pipeline(req, async function* count(source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > browserFileLimits.uploadBytes) throw failWith(413, '文件太大（最多 1 GB）');
        yield chunk;
      }
    }, fs.createWriteStream(file));
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e.status ? e : failWith(400, `文件没有传完：${e.message}`);
  }
  return { path: file, name: path.basename(file), size };
}

// Paths the panel gives: files receiveUpload made, and only those.
function uploaded(list) {
  const root = path.resolve(uploadsDir()) + path.sep;
  const paths = (Array.isArray(list) ? list : []).slice(0, 50).map((p) => path.resolve(String(p || '')));
  if (!paths.length) throw failWith(400, '没有文件');
  for (const p of paths) if (!p.startsWith(root) || !fs.existsSync(p)) throw failWith(400, '文件不在这里了，请重新选择');
  return paths;
}

// The file selected in its folder, in this machine's file manager.
function reveal(file) {
  const opts = { detached: true, stdio: 'ignore' };
  let child;
  if (process.platform === 'win32') child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [`/select,"${file}"`], { ...opts, windowsVerbatimArguments: true });
  else if (process.platform === 'darwin') child = spawn('open', ['-R', file], opts);
  else child = spawn('xdg-open', [path.dirname(file)], opts);
  child.on('error', () => {});
  child.unref();
}

// ---------------------------------------------------------------- web servers of this machine

// For the address bar: the ports listening on this machine's own address or on every one, each asked for / (one that
// answers HTTP is kept, with its page's title and its program's name): the dev server an agent started, at a glance.
// Not the console's, its terminals', nor a browser's (debugging ports), nor Node's inspector; of other programs than
// the usual servers' (node, python...), only those that answer with a page.
const BROWSERS = /^(chrome|msedge|brave|chromium|firefox|opera|vivaldi)(\.exe)?$/i;
const DEV = /^(node|bun|deno|python\d*|py|php|ruby|java|dotnet|go|caddy|nginx|httpd|hugo)(\.exe)?$/i;
const LOOPBACK = new Set(['0.0.0.0', '127.0.0.1', '[::]', '[::1]', '::', '::1', '*', 'localhost']);
let serversCache = null;

export function localServers({ skipPorts = [] } = {}) {
  if (serversCache && Date.now() - serversCache.at < 3000) return serversCache.value;
  const value = findServers(skipPorts).catch(() => []);
  serversCache = { at: Date.now(), value };
  return value;
}

async function findServers(skipPorts) {
  const ports = new Map(); // port -> {port, pid, name, v4}
  const add = (host, port, pid, name = '') => {
    if (!LOOPBACK.has(host) || port < 80) return;
    const p = ports.get(port) || { port, pid, name, v4: false };
    p.v4 ||= !host.includes(':') && !host.startsWith('[');
    ports.set(port, p);
  };
  if (process.platform === 'win32') {
    const [net, tasks] = await Promise.all([runAsync('netstat', ['-ano', '-p', 'TCP'], { timeout: 5000 }), runAsync('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 5000 })]);
    const net6 = await runAsync('netstat', ['-ano', '-p', 'TCPv6'], { timeout: 5000 });
    for (const line of `${net.out}\n${net6.out}`.split('\n')) {
      const t = line.trim().split(/\s+/);
      const m = t[0] === 'TCP' && t[3] === 'LISTENING' ? /^(.*):(\d+)$/.exec(t[1]) : null;
      if (m) add(m[1], Number(m[2]), Number(t[4]));
    }
    const names = new Map();
    for (const line of tasks.out.split('\n')) { const m = /^"([^"]+)","(\d+)"/.exec(line.trim()); if (m) names.set(Number(m[2]), m[1]); }
    for (const p of ports.values()) p.name = names.get(p.pid) || '';
  } else {
    const r = await runAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], { timeout: 5000 });
    let pid = 0, name = '';
    for (const line of r.out.split('\n')) {
      const k = line[0], val = line.slice(1);
      if (k === 'p') pid = Number(val);
      else if (k === 'c') name = val;
      else if (k === 'n') { const m = /^(.*):(\d+)$/.exec(val); if (m) add(m[1], Number(m[2]), pid, name); }
    }
  }
  const devtools = Number(/:(\d+)\//.exec((await ownBrowserUrl().catch(() => null)) || '')?.[1] || 0);
  const skip = new Set([devtools, ...skipPorts].filter(Boolean));
  const list = [...ports.values()].filter((p) => p.pid !== process.pid && !skip.has(p.port) && !BROWSERS.test(p.name)).slice(0, 60);
  const answers = await Promise.all(list.map((p) => probe(p.v4 ? '127.0.0.1' : '::1', p.port)));
  return list.map((p, i) => ({ ...p, answer: answers[i] }))
    .filter((p) => p.answer && !/WebSockets request was expected/i.test(p.answer.body))
    .map((p) => ({ url: `http://localhost:${p.port}/`, port: p.port, title: titleOf(p.answer.body), process: p.name.replace(/\.exe$/i, ''), dev: DEV.test(p.name) }))
    // (other programs serve on this machine too, a chat app, a proxy, the system: only those with a page of their own)
    .filter((p) => p.dev || (p.title && !/^(not found|404|error|forbidden)\b/i.test(p.title)))
    .sort((a, b) => Number(b.dev) - Number(a.dev) || a.port - b.port)
    .slice(0, 20);
}

// GET / of a port: {status, body (its first 32 KB)}, or null when it answers no HTTP within a moment.
function probe(host, port) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { req.destroy(); resolve(null); }, 1500);
    const req = http.get({ host, port, path: '/', timeout: 1000, headers: { accept: 'text/html,*/*;q=0.8', 'user-agent': 'claude-pro' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      const done = () => { clearTimeout(timer); resolve({ status: res.statusCode, body }); };
      res.on('data', (d) => { body += d; if (body.length > 32_768) res.destroy(); });
      res.on('end', done);
      res.on('close', done);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

function titleOf(html) {
  const m = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html || '');
  if (!m) return '';
  return m[1].replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' })[e]).replace(/\s+/g, ' ').trim().slice(0, 80);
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

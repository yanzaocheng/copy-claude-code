// Local UI evidence. No connection to Browser/session.js, user profile, listening socket or screenshot files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolvePath } from '../utils/paths.js';
import { abortError } from './cdp.js';
import { withRenderContext } from './render.js';

export const views = { desktop: { width: 1366, height: 900 }, mobile: { width: 390, height: 844 } };
export const namedKeys = {
  Enter: 13, Tab: 9, Escape: 27, Space: 32, Backspace: 8, Delete: 46, Home: 36, End: 35,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
};

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

// Check the path both before touching it and after following links/junctions. Never ask the OS to resolve a UNC URL.
function projectFile(root, file, html) {
  if (!inside(root, file) || (html && !/\.html?$/i.test(file))) return null;
  const real = fs.realpathSync(file);
  if (!inside(fs.realpathSync(root), real) || (html && !/\.html?$/i.test(real))) return null;
  return fs.statSync(real).isFile() ? real : null;
}

export function localTarget(raw, cwd) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192 || /[\x00-\x1f]/.test(raw)) return null;
  const value = raw.trim();
  try {
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value);
      if (!/^https?:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)
          || !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) return null;
      return { url, bypass: `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}` };
    }
    if (!cwd || /^[\\/]{2}/.test(value) || /^[\\/]{2}/.test(cwd) || (/^[a-z][\w+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value))) return null;
    const file = projectFile(cwd, resolvePath(value, cwd), true);
    if (file) return { url: pathToFileURL(file), root: fs.realpathSync(cwd) };
  } catch { /* bad URL or unreadable file: do not report paths or credentials */ }
  return null;
}

function allowed(target, value, document = true) {
  try {
    const url = new URL(value);
    if (!document && (url.protocol === 'data:' || url.protocol === 'blob:')) return true;
    if (target.root) return url.protocol === 'file:' && !url.host && !!projectFile(target.root, fileURLToPath(url), document);
    return !url.username && !url.password && /^https?:$/.test(url.protocol) && url.origin === target.url.origin;
  } catch { return false; }
}

// Runs in an isolated JS world. Only measurements and fixed diagnostics cross back, not page text, field values,
// image URLs, exception messages or console arguments. A CSS action must hit its target, not whatever covers it.
function inspect(step) {
  const root = document.documentElement;
  const viewport = document.compatMode === 'BackCompat' && document.body || root;
  const width = viewport.clientWidth || innerWidth;
  const height = viewport.clientHeight || innerHeight;
  function visible(el) {
    if (!el || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    let left = Math.max(0, r.left), right = Math.min(width, r.right);
    let top = Math.max(0, r.top), bottom = Math.min(height, r.bottom);
    // A carousel's next (clipped) slide can still intersect the viewport and pass checkVisibility().
    for (let n = el.parentElement; n && n !== document.body && n !== root; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const box = n.getBoundingClientRect();
      if (style.overflowX !== 'visible') { left = Math.max(left, box.left); right = Math.min(right, box.right); }
      if (style.overflowY !== 'visible') { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
    }
    return right > left && bottom > top;
  }
  if (!step) {
    const clipped = (el) => el && ['hidden', 'clip'].includes(getComputedStyle(el).overflowX);
    const overflow = clipped(root) || (getComputedStyle(root).overflowX === 'visible' && clipped(document.body))
      ? 0 : Math.max(0, (document.scrollingElement || root).scrollWidth - width);
    let broken = 0;
    for (const img of document.images) {
      if (img.complete && !img.naturalWidth && (img.currentSrc || img.hasAttribute('src') || img.hasAttribute('srcset')) && visible(img)) broken++;
    }
    return { width, overflow, broken };
  }
  let el;
  try { el = step.selector ? document.querySelector(step.selector) : document.body; }
  catch { return { error: 'invalid CSS selector' }; }
  if (step.action === 'assert') {
    if (visible(el) !== (step.visible !== false)) return { error: 'visibility assertion failed' };
    if (step.text && !el.innerText?.includes(step.text)) return { error: 'text assertion failed' };
    return {};
  }
  if (!el) return { error: 'selector not found' };
  if (el.matches(':disabled, [aria-disabled="true"]')) return { error: 'target is disabled' };
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  if (!visible(el)) return { error: 'target is not visible' };
  const r = el.getBoundingClientRect();
  const x = (Math.max(0, r.left) + Math.min(width, r.right)) / 2;
  const y = (Math.max(0, r.top) + Math.min(height, r.bottom)) / 2;
  if (!el.contains(document.elementFromPoint(x, y))) return { error: 'target is covered' };
  return { x, y };
}

async function dispatch(send, step, point, mobile) {
  if (step.action === 'press') {
    const name = step.key;
    const key = name === 'Space' ? ' ' : name;
    const code = namedKeys[name] ? name : /\d/.test(name) ? `Digit${name}` : `Key${name.toUpperCase()}`;
    const text = name === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
    const base = { key, code, windowsVirtualKeyCode: namedKeys[name] || key.toUpperCase().charCodeAt(0) };
    await send('Input.dispatchKeyEvent', { ...base, type: text ? 'keyDown' : 'rawKeyDown', text });
    await send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  } else if (mobile || step.action === 'tap') {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    const mouse = { ...point, button: 'left', clickCount: 1 };
    await send('Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed', buttons: 1 });
    await send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased' });
  }
}

// Two views × at most two viewport shots × 768 KiB of base64 = 3 MiB, including for noisy canvas/game screens.
async function screenshot(send) {
  for (const quality of [78, 45, 25]) {
    const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality, captureBeyondViewport: false });
    if (data && data.length <= 768 * 1024) return data;
  }
}

async function run({ cdp, browserContextId, ua, meta }, target, view, steps, signal, result) {
  const { issues, shots } = result;
  const mobile = view === 'mobile';
  const { width, height } = views[view];
  const options = { signal, timeoutMs: 3000 };
  const { targetId } = await cdp.send('Target.createTarget', { browserContextId, url: 'about:blank' }, options);
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, options);
  const send = (method, params = {}) => cdp.send(method, params, { ...options, sessionId });
  let stopped = false; // no more input; a dismissed dialog can still leave useful evidence
  let leftTarget = false; // no more captures either
  let loading = true;
  let exceptionSeen = false;
  const pending = new Set();
  const stop = (message) => { stopped = true; issues.add(message); };
  const outside = () => {
    leftTarget = true;
    stop('Navigation outside the local target blocked; stopped this path.');
  };
  const off = cdp.on((method, p, sid) => {
    if (sid !== sessionId) return;
    if (method === 'Fetch.requestPaused') {
      const doc = p.resourceType === 'Document';
      const ok = allowed(target, p.request.url, doc);
      if (!ok && doc && p.frameId === targetId) outside();
      else if (!ok) issues.add('A resource outside the local target was blocked.');
      const requestId = p.requestId;
      const reply = ok ? send('Fetch.continueRequest', { requestId }) : send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      reply.catch(() => {}); // already cancelled, or the context was disposed
    } else if (method === 'Page.frameRequestedNavigation' && p.frameId === targetId && !allowed(target, p.url)) outside();
    else if (method === 'Page.frameNavigated' && !p.frame.parentId && !allowed(target, p.frame.url)) outside();
    else if (method === 'Page.frameStartedLoading' && p.frameId === targetId) loading = true;
    else if (method === 'Page.frameStoppedLoading' && p.frameId === targetId) loading = false;
    else if (method === 'Page.windowOpen') stop('New window requested; stopped this path.');
    else if (method === 'Page.javascriptDialogOpening') {
      stop('Unexpected dialog dismissed; stopped this path.');
      send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    } else if (method === 'Runtime.exceptionThrown' && !exceptionSeen) {
      exceptionSeen = true;
      const { lineNumber, columnNumber } = p.exceptionDetails;
      issues.add(`Uncaught JavaScript exception or unhandled rejection (first at ${lineNumber + 1}:${columnNumber + 1}).`);
    } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(p.type)) issues.add('Console error or failed console assertion.');
    else if (method === 'Network.requestWillBeSent' && ['XHR', 'Fetch', 'Font', 'Image', 'Script', 'Stylesheet'].includes(p.type)) pending.add(p.requestId);
    else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') pending.delete(p.requestId);
    else if (method === 'Network.responseReceived' && p.type === 'Document' && p.frameId === targetId && p.response.status >= 400) {
      issues.add(`Document returned HTTP ${p.response.status}.`);
    }
  });

  // Recheck the actual top frame before inputs and captures, including non-network navigations. Never act on
  // an error page or read a new site even if the navigation raced a previous command.
  async function here() {
    if (leftTarget) return false;
    const { frameTree } = await send('Page.getFrameTree');
    if (!allowed(target, frameTree.frame.url)) outside();
    return !leftTarget;
  }
  async function settle() {
    const start = Date.now();
    await sleep(180, null, { signal });
    // Briefly allow for data-bound UI after load, without waiting indefinitely on polling or streaming requests.
    while (!stopped && Date.now() - start < (loading ? 2500 : pending.size ? 900 : 0)) await sleep(60, null, { signal });
    if (loading && !stopped) issues.add('Page still loading at the settle deadline.');
  }
  async function probe(step) {
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: targetId, worldName: 'sev-visual-check' });
    const out = await send('Runtime.callFunctionOn', {
      executionContextId, functionDeclaration: inspect.toString(), arguments: [{ value: step }], returnByValue: true,
    });
    if (out.exceptionDetails) throw Error('probe failed');
    return out.result.value;
  }
  async function capture(phase) {
    if (!await here()) return;
    try {
      const { width: layout, overflow, broken } = await probe(null);
      if (overflow > 1) issues.add(`Horizontal overflow by ${overflow}px.`);
      if (mobile && layout > width + 1) issues.add(`Mobile layout is ${layout}px wide; check the viewport meta tag.`);
      if (broken) issues.add(`Broken visible images: ${broken}.`);
    } catch { issues.add('Layout inspection failed.'); }
    if (leftTarget) return;
    try {
      const data = await screenshot(send);
      if (!data) issues.add('Screenshot exceeded the image budget.');
      else if (await here()) shots.push({ phase, data });
    } catch { issues.add('Screenshot failed.'); }
  }
  async function step(s) {
    if (s.action === 'wait') return sleep(s.ms, undefined, { signal });
    const point = s.selector || s.action === 'assert' ? await probe(s) : { x: s.x, y: s.y };
    if (point.error || s.action === 'assert') return point.error;
    if (!await here() || stopped) return;
    await dispatch(send, s, point, mobile);
    result.interacted = true;
    await settle();
  }
  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setBypassServiceWorker', { bypass: true });
    await send('Fetch.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1, screenWidth: width, screenHeight: height });
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, ...(mobile ? { maxTouchPoints: 5 } : {}) });
    await send('Emulation.setUserAgentOverride', {
      userAgent: mobile ? ua.replace(/\([^)]+\)/, '(Linux; Android 13)').replace(' Safari/', ' Mobile Safari/') : ua,
      userAgentMetadata: mobile ? { ...meta, platform: 'Android', architecture: 'arm', mobile: true } : meta,
    });
    const nav = await send('Page.navigate', { url: target.url.href });
    if (nav.errorText) {
      if (!stopped) issues.add('Could not open local page. Check the server and certificate.');
      return;
    }
    await settle();
    await capture(steps.length ? 'before' : 'initial');
    for (const [i, s] of steps.entries()) {
      if (!await here() || stopped) break;
      const error = await step(s).catch(() => 'action failed or timed out');
      if (error) { issues.add(`Step ${i + 1} (${s.action}): ${error}; stopped this path.`); break; }
      if (stopped) break;
      result.completed++;
    }
    if (steps.length) await capture('after');
  } finally { off(); }
}

export async function checkView(target, view, steps, parentSignal) {
  const deadline = AbortSignal.timeout(14_000);
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
  const result = { shots: [], issues: new Set(), interacted: false, completed: 0 };
  // Requests on this page are filtered above. Also fail closed for popups, workers and sockets outside that
  // session: only the exact loopback server may bypass the dead proxy, scoped to this disposable context.
  const proxyBypassList = '<-loopback>' + (target.bypass ? `;${target.bypass}` : '');
  try {
    await withRenderContext({ signal, proxyServer: 'http://127.0.0.1:1', proxyBypassList },
      (browser) => run(browser, target, view, steps, signal, result));
  } catch (e) {
    if (/no Chrome or Edge/.test(e.message)) result.issues.add('Install Chrome, Edge or Chromium for local screenshots.');
    else if (!signal.aborted) result.issues.add('Local browser or navigation failed or timed out.');
  }
  if (parentSignal?.aborted) throw abortError();
  if (deadline.aborted) result.issues.add('View timed out; evidence may be incomplete.');
  return result;
}

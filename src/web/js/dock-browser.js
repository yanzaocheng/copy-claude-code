// The browser of the panel: a tab of its editor area (dock-workbench.js) that shows claude-pro's own browser live, the
// one the sessions' Browser tool works in (src/web/browser-view.js), and takes the user's clicks, scrolling and typing
// into it: to watch what the agent does, and to step in (a login, a check that wants a person, a page to point at).
//
// The page comes as pictures (its own frames, drawn on a canvas, fitted to the room there is); nothing of it runs in
// this page. Input goes back in order, gathered while a request is on its way (through 远程访问 a request takes a
// while), mouse moves and wheel turns merged into the newest. Typing goes through a hidden text box, so that an input
// method (拼音) composes here and its text goes into the page when committed; the box sits where the page's caret is
// (the console looks it up after input), so the input method's window shows by the field, and shows what is being
// composed. Copying (Ctrl+C, or the menu on a phone) puts the page's selected text on this device's clipboard too, for
// 远程访问 (on this machine the page's copy is already there). Only a browser tab shown keeps its stream (a browser opens
// at most six connections to the console, see dock-terminal.js).
//
// 我来操作 takes the browser from the agent: its calls wait until the user hands it back (browser/panel.js).
//
// 选取元素 outlines what is under the pointer and quotes the element clicked into the conversation (role and name, the
// ref the Browser tool takes, a selector, its HTML): "this button". The address bar lists the web servers of the
// console's machine. Files: the browser's downloads (listed, fetched to this device or shown in their folder), and a
// page's file field asking for files (or files dropped on the page) gets them sent up from this device.

import { api, fail, esc, $, toast, fmtBytes } from "./util.js";
import { menuAt } from "./dock-util.js";
import { popMenu } from "./composer.js";

const svg = (d, w = 16) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const GLOBE_ICON = svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>', 15);
const BACK = svg('<path d="M19 12H5M11 6l-6 6 6 6"/>');
const FORWARD = svg('<path d="M5 12h14M13 6l6 6-6 6"/>');
const RELOAD = svg('<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>');
const PLUS = svg('<path d="M12 5v14M5 12h14"/>');
const MORE = svg('<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>');
const PICK = svg('<path d="M12.03 12.68a.5.5 0 0 1 .65-.65l9 3.5a.5.5 0 0 1-.03.94l-3.45 1.07a1 1 0 0 0-.66.66l-1.07 3.44a.5.5 0 0 1-.94.03z"/><path d="M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6"/>');
const DOWNLOAD = svg('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>');
const HAND = svg('<path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-6-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>');
// (the page's own copy lands on this machine's clipboard: only a console reached from elsewhere copies again here)
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const BUTTONS = ["left", "middle", "right"];
const modsOf = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const pressedButton = (b) => (b & 1 ? "left" : b & 2 ? "right" : b & 4 ? "middle" : "none");

// ctx: {setTitle(title, tip), quote(text): into the conversation shown, false when none is}
export function browserPane(ctx) {
  const el = document.createElement("div");
  el.className = "dock-pane bv";
  el.innerHTML = `<div class="bv-bar">
      <button type="button" class="icon-btn" data-b="back" title="后退" aria-label="后退" disabled>${BACK}</button>
      <button type="button" class="icon-btn" data-b="forward" title="前进" aria-label="前进" disabled>${FORWARD}</button>
      <button type="button" class="icon-btn" data-b="reload" title="刷新" aria-label="刷新">${RELOAD}</button>
      <button type="button" class="icon-btn bv-control" data-b="control" title="我来操作：agent 先不用浏览器，等你交还" aria-label="我来操作" aria-pressed="false">${HAND}</button>
      <button type="button" class="icon-btn bv-pickbtn" data-b="pick" title="选取页面元素，引用到对话里" aria-label="选取页面元素" aria-pressed="false">${PICK}</button>
      <form class="bv-url"><input type="text" spellcheck="false" autocomplete="off" placeholder="输入网址或要搜索的字" aria-label="地址"><div class="bv-servers" hidden></div></form>
      <button type="button" class="icon-btn bv-tabs" data-b="tabs" title="标签页" aria-label="标签页" aria-haspopup="menu" aria-expanded="false"><span class="bv-count">0</span></button>
      <button type="button" class="icon-btn" data-b="new" title="新标签页" aria-label="新标签页">${PLUS}</button>
      <button type="button" class="icon-btn bv-dl" data-b="downloads" title="下载" aria-label="下载" hidden>${DOWNLOAD}</button>
      <button type="button" class="icon-btn" data-b="more" title="更多" aria-label="更多">${MORE}</button>
    </div>
    <div class="bv-note" hidden></div>
    <div class="bv-view"><canvas></canvas><div class="bv-pick" hidden><span></span></div><textarea class="bv-keys" aria-label="在页面里输入" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea><div class="bv-empty" hidden></div></div>
    <input type="file" class="bv-file" hidden>`;
  const note = $(".bv-note", el), view = $(".bv-view", el), canvas = $("canvas", el), keys = $(".bv-keys", el), empty = $(".bv-empty", el);
  const urlInput = $(".bv-url input", el), serversBox = $(".bv-servers", el), pickBox = $(".bv-pick", el), fileInput = $(".bv-file", el);
  const g = canvas.getContext("2d");
  let es = null, viewerId = null, st = null, shown = false, disposed = false, idleTimer = 0, sizeTimer = 0, lost = false;
  let bitmap = null, meta = null, rect = null, frameSeq = 0, drawnSeq = 0;
  let queue = [], sending = false;
  let caretAt = null; // where the page's caret is (page CSS pixels): the hidden text box goes there
  const selectionWaiters = []; // copies waiting for the page's selected text, in the order asked
  const pressed = new Set();
  let picking = false; // 选取元素
  let uploading = ""; // what is being sent up to the page, named
  let seenDownloads = null, doneNote = null; // downloads known when this pane heard of them; the one finished last

  // ---- what the console says
  function connect() {
    if (es || disposed) return;
    const { w, h } = pixels();
    const source = new EventSource(`/api/browser/events?w=${w}&h=${h}&dpr=${window.devicePixelRatio || 1}`);
    es = source;
    source.onmessage = (e) => {
      if (source !== es) return;
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.t === "hello") { viewerId = msg.id; lost = false; sendSize(); }
      else if (msg.t === "state") { st = msg; paintState(); }
      else if (msg.t === "frame") drawFrame(msg);
    };
    source.onerror = () => { if (source === es && !disposed) { lost = true; viewerId = null; paintState(); } };
    source.onopen = () => { if (source === es) { lost = false; paintState(); } };
  }
  const disconnect = () => { es?.close(); es = null; viewerId = null; };

  // the room the page is drawn in, in device pixels: the console makes its frames that size
  function pixels() {
    const dpr = window.devicePixelRatio || 1;
    return { w: Math.round((view.clientWidth || 800) * dpr), h: Math.round((view.clientHeight || 600) * dpr) };
  }
  function sendSize() {
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => {
      if (!viewerId) return;
      api("/api/browser/view", { method: "POST", body: { id: viewerId, ...pixels(), dpr: window.devicePixelRatio || 1 } }).catch(() => {});
    }, 250);
  }

  function showNote(html, actions = {}) {
    note.hidden = !html;
    note.innerHTML = html || "";
    note.onclick = (e) => { const b = e.target.closest("[data-n]"); if (b) actions[b.dataset.n]?.(b); };
  }

  let shownPage = null;
  function paintState() {
    const s = st || {};
    // another page: the last frame was the one before's, and is not shown under this one's address
    if (s.shown !== shownPage) { shownPage = s.shown; bitmap?.close(); bitmap = null; meta = null; drawnSeq = frameSeq + 1; paint(); }
    const running = Boolean(s.running);
    $('[data-b="back"]', el).disabled = !running || !s.back;
    $('[data-b="forward"]', el).disabled = !running || !s.forward;
    $('[data-b="reload"]', el).disabled = !running || !s.shown;
    $('[data-b="tabs"]', el).disabled = !running;
    $('[data-b="new"]', el).disabled = !running;
    const control = s.control || {};
    const handBtn = $('[data-b="control"]', el);
    handBtn.disabled = !running && !control.user;
    handBtn.setAttribute("aria-pressed", control.user ? "true" : "false");
    handBtn.classList.toggle("on", Boolean(control.user));
    handBtn.title = control.user ? "还给 agent" : "我来操作：agent 先不用浏览器，等你交还";
    handBtn.setAttribute("aria-label", control.user ? "还给 agent" : "我来操作");
    $('[data-b="pick"]', el).disabled = !running || !s.shown;
    if (picking && (!running || !s.shown)) setPicking(false, { paint: false });
    paintDownloads(s.downloads || []);
    $(".bv-count", el).textContent = String((s.pages || []).length);
    if (document.activeElement !== urlInput) urlInput.value = s.url && s.url !== "about:blank" ? s.url : "";
    ctx.setTitle(s.title && s.url !== "about:blank" ? `浏览器 · ${s.title}` : "浏览器", s.url && s.url !== "about:blank" ? s.url : "claude-pro 的浏览器");
    if (lost && st) showNote(`<span>和控制台的连接断了，正在重新连接…</span>`);
    else if (s.dialog) {
      const prompt = s.dialog.type === "prompt";
      showNote(`<span class="bv-dialog">网页${s.dialog.type === "alert" ? "提示" : "询问"}：${esc(s.dialog.message)}</span>${prompt ? `<input type="text" class="bv-prompt" value="${esc(s.dialog.defaultPrompt || "")}">` : ""}<button type="button" class="button small" data-n="ok">确定</button>${s.dialog.type === "alert" ? "" : '<button type="button" class="button secondary small" data-n="cancel">取消</button>'}`, {
        ok: () => act({ do: "dialog", accept: true, ...(prompt ? { text: $(".bv-prompt", note)?.value || "" } : {}) }),
        cancel: () => act({ do: "dialog", accept: false }),
      });
    } else if (uploading) showNote(`<span>正在把 ${esc(uploading)} 传给网页…</span>`);
    else if (s.chooser) {
      showNote(`<span class="bv-dialog">网页要你选择${s.chooser.multiple ? "文件" : "一个文件"}。</span><button type="button" class="button small" data-n="choose">选择文件…</button><button type="button" class="button secondary small" data-n="cancel">取消</button>`, {
        choose: () => chooseFiles(s.chooser.multiple),
        cancel: () => act({ do: "chooser" }),
      });
    } else if (picking) {
      showNote(`<span>点页面上的元素，把它引用到对话里。Esc 取消</span><button type="button" class="button secondary small" data-n="stop">取消</button>`, { stop: () => setPicking(false) });
    } else if (control.user) {
      showNote(`<span class="bv-dialog">${control.waiting ? "agent 在等你交还浏览器。" : "你在操作这个浏览器，agent 用到它时会等你交还。"}</span><button type="button" class="button small" data-n="back">还给 agent</button>`, {
        back: () => act({ do: "control", on: false }),
      });
    } else if (s.error) showNote(`<span>${esc(s.error)}</span>`);
    else if (s.marked) {
      showNote(`<span class="bv-dialog">网站会把这个浏览器当成自动化程序，Google 等会拒绝登录：它是旧版 claude-pro 启动的。重新启动一次就好，登录状态会保留，打开的标签页会关掉。</span><button type="button" class="button small" data-n="restart">重新启动浏览器</button>`, {
        restart: (b) => { b.disabled = true; act({ do: "restart" }); },
      });
    } else if (doneNote) {
      const d = doneNote;
      showNote(`<span>已下载 ${esc(d.name)}（${fmtBytes(d.total)}）${LOCAL ? `到 ${esc(d.path.replace(/[\\/][^\\/]*$/, ""))}` : ""}</span><button type="button" class="button small" data-n="open">${LOCAL ? "打开文件夹" : "保存到这台设备"}</button><button type="button" class="button secondary small" data-n="close">关闭</button>`, {
        open: () => { doneNote = null; paintState(); openDownload(d); },
        close: () => { doneNote = null; paintState(); },
      });
    } else showNote("");
    note.classList.toggle("control", Boolean(control.user) && !s.dialog && !(lost && st));
    empty.hidden = running && Boolean(s.shown) && Boolean(bitmap);
    if (!running && st) {
      empty.innerHTML = s.starting
        ? `<p>正在启动 claude-pro 的浏览器…</p>`
        : `<p>claude-pro 的浏览器还没有启动。</p><p class="muted">agent 用浏览器时会自动启动它，你也可以现在启动，先在里面登录要用的网站。它有自己的登录状态，和你平时用的浏览器分开。</p><button type="button" class="button small" data-e="start">启动浏览器</button>`;
    } else if (running && !s.shown) {
      empty.innerHTML = `<p>没有打开的页面。</p><button type="button" class="button small" data-e="new">新标签页</button>`;
    } else if (!bitmap) empty.innerHTML = `<p class="muted">正在取画面…</p>`;
    if (!running || !s.shown) { bitmap?.close(); bitmap = null; meta = null; paint(); }
  }
  empty.addEventListener("click", (e) => {
    const b = e.target.closest("[data-e]");
    if (b?.dataset.e === "start") { b.disabled = true; act({ do: "start" }).finally(() => { b.disabled = false; }); }
    else if (b?.dataset.e === "new") newTab();
  });

  // ---- the page's frames
  async function drawFrame(msg) {
    const seq = ++frameSeq;
    let bmp;
    try {
      const bin = atob(msg.d);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    } catch { return; }
    if (disposed || seq < drawnSeq) { bmp.close(); return; } // (a later frame was drawn first)
    drawnSeq = seq;
    bitmap?.close();
    bitmap = bmp;
    meta = { w: msg.w || bmp.width, h: msg.h || bmp.height, top: msg.top || 0 };
    if (!empty.hidden) empty.hidden = true;
    paint();
  }
  // the frame fitted to the room, centred; `rect` where it is, in CSS pixels of the canvas
  function paint() {
    const dpr = window.devicePixelRatio || 1;
    const cw = view.clientWidth, ch = view.clientHeight;
    if (!cw || !ch) return;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }
    g.clearRect(0, 0, canvas.width, canvas.height);
    if (!bitmap || !meta) { rect = null; return; }
    const scale = Math.min(cw / meta.w, ch / (meta.h + meta.top));
    const w = meta.w * scale, h = (meta.h + meta.top) * scale;
    rect = { x: (cw - w) / 2, y: (ch - h) / 2, w, h, scale };
    g.imageSmoothingQuality = "high";
    g.drawImage(bitmap, rect.x * dpr, rect.y * dpr, w * dpr, h * dpr);
    placeKeys();
  }
  // the hidden text box at the page's caret, as high as its line
  function placeKeys(caret = caretAt) {
    caretAt = caret;
    if (!caret || !rect || !meta) return;
    const h = Math.max(12, caret.h * rect.scale);
    const x = rect.x + caret.x * rect.scale, y = rect.y + (caret.y + meta.top) * rect.scale;
    keys.style.left = `${Math.max(0, Math.min(view.clientWidth - 8, x))}px`;
    keys.style.top = `${Math.max(0, Math.min(view.clientHeight - h, y))}px`;
    keys.style.height = `${h}px`;
    keys.style.fontSize = `${Math.max(12, Math.round(h * 0.75))}px`;
  }
  new ResizeObserver(() => { paint(); sendSize(); }).observe(view);

  // ---- input
  async function pump() {
    if (sending) return;
    sending = true;
    while (queue.length && !disposed) {
      const events = queue.splice(0);
      const asked = events.filter((e) => e.type === "selection").length;
      let r = null;
      try { r = await api("/api/browser/input", { method: "POST", body: { events } }); } catch (e) { if (e.status === 409) queue = []; }
      if (r?.caret) placeKeys(r.caret);
      if (r && "hover" in r) showPickBox(r.hover);
      if (r && "picked" in r) pickedElement(r.picked);
      for (let i = 0; i < asked; i++) {
        const w = selectionWaiters.shift();
        if (typeof r?.selection === "string" && r.selection) w?.resolve(r.selection); else w?.reject(new Error("nothing selected"));
      }
    }
    sending = false;
  }
  function push(ev) {
    const last = queue[queue.length - 1];
    // (while a request is on its way: a move replaces the move before it, a wheel turn adds to the one before)
    if (last && ev.type === "mouse" && ev.kind === "move" && last.type === "mouse" && last.kind === "move" && last.buttons === ev.buttons) queue[queue.length - 1] = ev;
    else if (last && ev.type === "hover" && last.type === "hover") queue[queue.length - 1] = ev;
    else if (last && ev.type === "wheel" && last.type === "wheel" && last.mods === ev.mods) { last.dx += ev.dx; last.dy += ev.dy; last.x = ev.x; last.y = ev.y; }
    else queue.push(ev);
    pump();
  }
  // a point of the canvas as a point of the page (CSS pixels); null outside the page
  function pagePoint(e, { clamp = false } = {}) {
    if (!rect) return null;
    const r = canvas.getBoundingClientRect();
    let x = (e.clientX - r.left - rect.x) / rect.scale;
    let y = (e.clientY - r.top - rect.y) / rect.scale - meta.top;
    if (!clamp && (x < 0 || y < 0 || x > meta.w || y > meta.h)) return null;
    x = Math.max(0, Math.min(meta.w - 1, x));
    y = Math.max(0, Math.min(meta.h - 1, y));
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  }
  let dragging = false;
  canvas.addEventListener("pointerdown", (e) => {
    const p = pagePoint(e);
    if (!p || e.button > 2) return;
    e.preventDefault();
    if (picking) {
      if (e.button === 0) push({ type: "pick", ...p });
      setPicking(false);
      return;
    }
    // the hidden text box goes where the click was: an input method's window shows there, near the field
    caretAt = null;
    keys.style.left = `${Math.max(0, e.clientX - canvas.getBoundingClientRect().left)}px`;
    keys.style.top = `${Math.max(0, e.clientY - canvas.getBoundingClientRect().top)}px`;
    keys.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    dragging = true;
    push({ type: "mouse", kind: "down", ...p, button: BUTTONS[e.button], buttons: e.buttons, count: e.detail || 1, mods: modsOf(e) });
  });
  canvas.addEventListener("pointermove", (e) => {
    if (picking) { const p = pagePoint(e); if (p) push({ type: "hover", ...p }); else pickBox.hidden = true; return; }
    const p = pagePoint(e, { clamp: dragging });
    if (!p) return;
    push({ type: "mouse", kind: "move", ...p, button: pressedButton(e.buttons), buttons: e.buttons, mods: modsOf(e) });
  });
  const up = (e) => {
    if (!dragging) return;
    dragging = false;
    const p = pagePoint(e, { clamp: true });
    if (p) push({ type: "mouse", kind: "up", ...p, button: BUTTONS[e.button] || "left", buttons: e.buttons, count: e.detail || 1, mods: modsOf(e) });
  };
  canvas.addEventListener("pointerleave", () => { if (picking) pickBox.hidden = true; });
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault()); // (the right button is the page's)
  canvas.addEventListener("wheel", (e) => {
    const p = pagePoint(e, { clamp: true });
    if (!p) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? (meta?.h || 800) : 1;
    // as far on the page as the wheel turned here: the page moves under the pointer as a page here would
    const k = e.deltaMode === 0 && rect ? 1 / rect.scale : 1;
    push({ type: "wheel", ...p, dx: e.deltaX * unit * k, dy: e.deltaY * unit * k, mods: modsOf(e) });
  }, { passive: false });

  keys.addEventListener("keydown", (e) => {
    if (picking) { e.preventDefault(); if (e.key === "Escape") setPicking(false); return; } // (nothing reaches the page)
    if (e.isComposing || e.keyCode === 229) return; // (an input method's: its text comes when committed)
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "v") return; // (the paste brings the text)
    e.preventDefault();
    if (mod && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === "c" || e.key.toLowerCase() === "x") && !LOCAL) copySelection();
    const printable = [...e.key].length === 1 && !mod && !e.altKey;
    pressed.add(e.code);
    push({ type: "key", kind: "down", key: e.key, code: e.code, keyCode: e.keyCode, mods: modsOf(e), ...(printable ? { text: e.key } : e.key === "Enter" ? { text: "\r" } : {}) });
  });
  keys.addEventListener("keyup", (e) => {
    if (!pressed.delete(e.code)) return;
    e.preventDefault();
    push({ type: "key", kind: "up", key: e.key, code: e.code, keyCode: e.keyCode, mods: modsOf(e) });
  });
  // (while an input method composes, the box shows what it has, at the caret)
  keys.addEventListener("compositionstart", () => keys.classList.add("composing"));
  keys.addEventListener("compositionend", (e) => {
    keys.classList.remove("composing");
    keys.style.width = "";
    if (e.data) push({ type: "text", text: e.data });
    keys.value = "";
  });
  keys.addEventListener("input", (e) => {
    if (e.isComposing) { keys.style.width = `${Math.max(2, [...keys.value].length + 1)}em`; return; }
    if (!keys.value) return;
    push({ type: "text", text: keys.value });
    keys.value = "";
  });
  keys.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain");
    if (text) push({ type: "text", text });
  });
  // (keys held when the focus goes elsewhere are let go in the page too: a Shift would stay down there)
  keys.addEventListener("blur", () => {
    for (const code of pressed) push({ type: "key", kind: "up", key: code.replace(/^(Key|Digit)|(Left|Right)$/g, ""), code, keyCode: 0, mods: 0 });
    pressed.clear();
  });

  // ---- the clipboard
  // The page's selected text onto this device's clipboard. Asked for in the order of the input (before a cut takes it
  // away); the clipboard is written with a promise of it, which keeps the user's gesture (Safari wants one), and left
  // as it was when nothing is selected.
  function copySelection(viaMenu = false) {
    const text = new Promise((resolve, reject) => {
      if (viaMenu) act({ do: "selection" }).then((r) => (r?.text ? resolve(r.text) : reject(new Error("nothing selected"))));
      else { selectionWaiters.push({ resolve, reject }); push({ type: "selection" }); }
    });
    text.catch(() => {});
    (async () => {
      try {
        if (window.ClipboardItem && navigator.clipboard?.write) {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
        } else await navigator.clipboard.writeText(await text);
        if (viaMenu) toast("已复制选中的文字");
      } catch (e) {
        if (viaMenu) toast(await text.then(() => "复制不了：浏览器不允许写剪贴板", () => "页面里没有选中的文字"), "error");
      }
    })();
  }
  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) { push({ type: "text", text }); keys.focus({ preventScroll: true }); } else toast("剪贴板里没有文字");
    } catch { toast("读不了剪贴板：请在页面里点一下要粘贴的位置，再按 Ctrl+V", "error"); }
  }

  // ---- 选取元素
  function setPicking(on, { paint = true } = {}) {
    picking = Boolean(on) && Boolean(st?.running && st?.shown);
    view.classList.toggle("picking", picking);
    const b = $('[data-b="pick"]', el);
    b.setAttribute("aria-pressed", picking ? "true" : "false");
    b.classList.toggle("on", picking);
    if (!picking) pickBox.hidden = true;
    if (paint) paintState();
    if (picking) keys.focus({ preventScroll: true }); // (Esc ends it)
  }
  // the outline of what a click would pick, with its tag and size (page CSS pixels to the canvas's)
  function showPickBox(h) {
    if (!picking || !h || !rect || !meta) { pickBox.hidden = true; return; }
    const x = rect.x + h.x * rect.scale, y = rect.y + (h.y + meta.top) * rect.scale;
    Object.assign(pickBox.style, { left: `${x}px`, top: `${y}px`, width: `${Math.max(2, h.w * rect.scale)}px`, height: `${Math.max(2, h.h * rect.scale)}px` });
    $("span", pickBox).textContent = h.label || "";
    pickBox.classList.toggle("below", y < 24);
    pickBox.hidden = false;
  }
  // The element picked, quoted into the conversation shown (a block quote of the message being written): what it is,
  // the ref and tab the Browser tool takes, the page, a selector and its HTML. Without a conversation: copied.
  function pickedElement(p) {
    if (!p) { toast("这里没有可以引用的元素", "error"); return; }
    const where = [p.tab && `标签页 ${p.tab}`, p.ref && `[ref=${p.ref}]`].filter(Boolean).join("，");
    const code = (s) => `\`${String(s || "").replace(/`/g, "'").replace(/\s*\n\s*/g, " ")}\``;
    const lines = [
      `页面元素：${p.role}${p.name ? ` "${p.name}"` : ""}${where ? `（${where}）` : ""}${p.frame ? "，在页面的一个框架里" : ""}`,
      ...(p.text && p.text !== p.name ? [`文字：${p.text}`] : []),
      `页面：${p.title ? `${p.title} · ` : ""}${p.url}`,
      `选择器：${code(p.selector)}`,
      `HTML：${code(p.html)}`,
    ];
    const text = lines.join("\n");
    if (ctx.quote?.(text)) { toast("已引用到对话"); return; }
    navigator.clipboard?.writeText(text).then(() => toast("已复制元素信息：打开一个会话，就能直接引用到对话里"), () => toast("没有打开的会话，引用不了", "error"));
  }

  // ---- downloads
  const dlText = (d) => (d.state === "running" ? `下载中 ${d.total ? `${Math.floor((d.received * 100) / d.total)}%` : fmtBytes(d.received)}`
    : d.state === "done" ? `${fmtBytes(d.total)} · ${LOCAL ? "点击打开所在文件夹" : "点击保存到这台设备"}`
    : d.state === "canceled" ? "已取消" : `失败${d.error ? `：${d.error}` : ""}`);
  function paintDownloads(list) {
    if (!seenDownloads) seenDownloads = new Set(list.filter((d) => d.state !== "running").map((d) => d.id));
    for (const d of list) {
      if (d.state === "running" || seenDownloads.has(d.id)) continue;
      seenDownloads.add(d.id);
      if (d.state === "done") doneNote = d;
    }
    if (doneNote && !list.some((d) => d.id === doneNote.id)) doneNote = null;
    const b = $('[data-b="downloads"]', el);
    const running = list.filter((d) => d.state === "running");
    b.hidden = !list.length;
    b.classList.toggle("busy", running.length > 0);
    b.title = running.length ? `下载中（${running.length}）` : "下载";
  }
  function openDownload(d) {
    if (LOCAL) { act({ do: "reveal", id: d.id }); return; }
    const a = document.createElement("a");
    a.href = `/api/browser/download/${encodeURIComponent(d.id)}`;
    a.download = d.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function downloadsMenu(b) {
    const list = [...(st?.downloads || [])].reverse();
    const r = b.getBoundingClientRect();
    const items = list.map((d) => ({ label: d.name, value: `d:${d.id}`, description: dlText(d), danger: d.state === "failed" }));
    if (list.some((d) => d.state !== "running")) items.push({ label: "清除列表", value: "clear", description: "文件留在下载文件夹里" });
    menuAt(r.right - 260, r.bottom + 4, items, (value) => {
      if (value === "clear") { act({ do: "clear" }); return; }
      const d = list.find((x) => `d:${x.id}` === value);
      if (d?.state === "done") openDownload(d);
    });
  }

  // ---- files for the page: its chooser, or dropped on it
  let fileTarget = null;
  function chooseFiles(multiple) {
    fileTarget = { kind: "chooser" };
    fileInput.multiple = Boolean(multiple);
    fileInput.value = "";
    fileInput.click();
  }
  fileInput.addEventListener("change", () => { const files = [...fileInput.files]; if (files.length && fileTarget) sendFiles(files, fileTarget); });
  async function sendFiles(files, target) {
    uploading = files.length === 1 ? files[0].name : `${files.length} 个文件`;
    paintState();
    try {
      const paths = [];
      for (const file of files) {
        const res = await fetch(`/api/browser/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", body: file, credentials: "same-origin", headers: { "content-type": "application/octet-stream", "x-claude-pro-upload": "1" } });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error || `上传失败 (${res.status})`);
        paths.push(data.path);
      }
      await api("/api/browser/action", { method: "POST", body: target.kind === "drop" ? { do: "drop", x: target.x, y: target.y, paths } : { do: "files", paths } });
    } catch (e) { fail(e); } finally { uploading = ""; paintState(); }
  }
  view.addEventListener("dragover", (e) => {
    if (!st?.shown || ![...(e.dataTransfer?.types || [])].includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    view.classList.add("dropping");
  });
  view.addEventListener("dragleave", (e) => { if (!view.contains(e.relatedTarget)) view.classList.remove("dropping"); });
  view.addEventListener("drop", (e) => {
    view.classList.remove("dropping");
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length || !st?.shown) return;
    e.preventDefault();
    e.stopPropagation();
    const p = pagePoint(e, { clamp: true });
    if (p) sendFiles(files, st.chooser ? { kind: "chooser" } : { kind: "drop", ...p });
  });

  // ---- the web servers of the console's machine, under the address bar while it is empty or shows the page's address
  const typedOwn = () => { const t = urlInput.value.trim(); return !t || t === (st?.url && st.url !== "about:blank" ? st.url : ""); };
  async function showServers() {
    if (!typedOwn()) { serversBox.hidden = true; return; }
    let list = [];
    try { list = (await api("/api/browser/servers")).servers || []; } catch { list = []; }
    if (document.activeElement !== urlInput || !typedOwn() || !list.length) { serversBox.hidden = true; return; }
    serversBox.innerHTML = `<div class="bv-servers-head">这台电脑上的网页服务</div>${list.map((s) => `<button type="button" data-u="${esc(s.url)}"><b>localhost:${s.port}</b><span>${esc([s.title, s.process].filter(Boolean).join(" · "))}</span></button>`).join("")}`;
    serversBox.hidden = false;
  }
  el.addEventListener("keydown", (e) => { if (picking && e.key === "Escape") { e.preventDefault(); setPicking(false); } });
  urlInput.addEventListener("input", () => { serversBox.hidden = true; });
  urlInput.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== urlInput) serversBox.hidden = true; }, 150));
  serversBox.addEventListener("mousedown", (e) => e.preventDefault()); // (the address bar keeps the focus)
  serversBox.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-u]");
    if (!b) return;
    serversBox.hidden = true;
    const r = await act({ do: "open", url: b.dataset.u });
    if (r) { urlInput.blur(); keys.focus({ preventScroll: true }); }
  });

  // ---- the toolbar
  async function act(body) {
    try { return await api("/api/browser/action", { method: "POST", body }); } catch (e) { fail(e); return null; }
  }
  async function newTab() {
    await act({ do: "new" });
    urlInput.value = "";
    urlInput.focus();
    urlInput.select();
  }
  $(".bv-url", el).addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = urlInput.value.trim();
    if (!text) return;
    serversBox.hidden = true;
    // (no page shown, or no browser yet: the address opens in a tab of its own, the browser started for it)
    const r = await act(st?.running && st?.shown ? { do: "navigate", url: text } : { do: "open", url: text });
    if (r) { urlInput.blur(); keys.focus({ preventScroll: true }); }
  });
  urlInput.addEventListener("focus", () => { urlInput.select(); showServers(); });
  urlInput.addEventListener("keydown", (e) => { if (e.key === "Escape") { serversBox.hidden = true; urlInput.value = st?.url || ""; urlInput.blur(); } });
  $(".bv-bar", el).addEventListener("click", (e) => {
    const b = e.target.closest("button[data-b]");
    if (!b || b.disabled) return;
    const what = b.dataset.b;
    if (what === "back" || what === "forward" || what === "reload") act({ do: what });
    else if (what === "control") act({ do: "control", on: !st?.control?.user });
    else if (what === "pick") setPicking(!picking);
    else if (what === "downloads") downloadsMenu(b);
    else if (what === "new") newTab();
    else if (what === "tabs") {
      const pages = st?.pages || [];
      popMenu(b, [{ key: "tab", title: "标签页", items: pages.map((p) => ({ label: (p.url === "about:blank" ? "" : p.title) || p.url.replace(/^about:blank$/, "") || "新标签页", value: p.id, current: p.id === st.shown, description: p.url && p.url !== "about:blank" && p.title ? p.url : "" })) }], (k, id) => act({ do: "select", id }), { dropdown: true });
    } else if (what === "more") {
      const r = b.getBoundingClientRect();
      const running = Boolean(st?.running);
      const items = running ? [
        st.onScreen ? { label: "收起桌面上的窗口", value: "hide", description: "只在这里显示" } : { label: "在桌面窗口中打开", value: "show", description: "拖文件进网页、看视频时用" },
        ...(st.shown ? [
          { label: "复制选中的文字", value: "copy", description: "到这台设备的剪贴板" },
          { label: "粘贴到页面", value: "paste", description: "这台设备剪贴板里的文字" },
          { label: "关闭这个标签页", value: "close" },
        ] : []),
        { label: "关闭浏览器", value: "quit", danger: true, description: "登录状态会保留" },
      ] : [{ label: "启动浏览器", value: "start" }];
      menuAt(r.right - 230, r.bottom + 4, items, (v) => {
        if (v === "show" || v === "hide") act({ do: "window", show: v === "show" });
        else if (v === "close") act({ do: "close", id: st.shown });
        else if (v === "copy") copySelection(true);
        else if (v === "paste") pasteFromClipboard();
        else if (v === "quit") { if (confirm("关闭 claude-pro 的浏览器？正在用它的 agent 下次会重新启动它。")) act({ do: "quit" }); }
        else if (v === "start") act({ do: "start" });
      });
    }
  });

  return {
    el,
    activate() {
      shown = true;
      clearTimeout(idleTimer);
      connect();
      api("/api/browser/servers").catch(() => {}); // (looked up now: the list is there when the address bar is clicked)
      requestAnimationFrame(() => { paint(); sendSize(); });
    },
    deactivate() {
      shown = false;
      if (picking) setPicking(false);
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (!shown) disconnect(); }, 5000);
    },
    focus() { keys.focus({ preventScroll: true }); },
    dispose() {
      disposed = true;
      clearTimeout(idleTimer);
      clearTimeout(sizeTimer);
      disconnect();
      bitmap?.close();
    },
  };
}

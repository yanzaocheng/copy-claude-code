// The message box of a new conversation and of a live one: text, images, quotes, @ and / completions, the model.

import { api, esc, toast, fail, fmtTokens, ICON, $ } from "./util.js";
import { captureDrop, resolveDrop, pathInsertion } from "./composer-drop.js";
import { vendorIcon, vendorOf, makerOf, MAKER_NAMES } from "./vendor-icons.js";
import { MAX_IMAGES, prepareImage } from "./images.js";
import { view } from "./view.js";

// What was typed and not sent, per box (`draftKey`): kept when the page shows another conversation and back, and
// across a reload: the text in localStorage, the images in IndexedDB (cpDrafts; a screenshot alone can be more than
// localStorage holds), each written when it changed. Images kept for a box nobody came back to go after a week.
export const draftImages = new Map();
const draftQuotes = new Map(); // draftKey → the passages quoted in that box (引用), while the page is open
export const draftText = (key) => (key ? localStorage.getItem(`cpDraft:${key}`) || "" : "");
export function saveDraft(key, text, images) {
  if (!key) return;
  if (text) localStorage.setItem(`cpDraft:${key}`, text); else localStorage.removeItem(`cpDraft:${key}`);
  if (images.length) draftImages.set(key, images); else draftImages.delete(key);
  keepImages(key, images);
}

const DRAFT_IMAGES_DAYS = 7;
let idbOpen = null;
const idb = () => (idbOpen ||= new Promise((resolve) => {
  try {
    const r = indexedDB.open("cpDrafts", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("images");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve(null);
  } catch { resolve(null); }
}));
const written = new Map(); // key -> what was last written (count and sizes), not to write the same at every keystroke
const reading = new Set(); // keys whose images are being read back (a keystroke meanwhile must not delete them)
async function keepImages(key, images) {
  if (reading.has(key) && !images.length) return;
  const sig = images.map((i) => `${i.size}:${i.data.length}:${i.data.slice(-12)}`).join("|");
  if (written.get(key) === sig) return;
  written.set(key, sig);
  const db = await idb();
  if (!db) return;
  try {
    const store = db.transaction("images", "readwrite").objectStore("images");
    if (images.length) store.put({ at: Date.now(), images: images.map(({ media_type, data, size }) => ({ media_type, data, size })) }, key);
    else store.delete(key);
  } catch { /* the browser keeps none: only for this page, then */ }
}
// The images of a draft from before the reload, as the box shows them (data URLs), or []
async function keptImages(key) {
  reading.add(key);
  const db = await idb();
  if (!db) { reading.delete(key); return []; }
  return new Promise((resolve) => {
    try {
      const r = db.transaction("images").objectStore("images").get(key);
      r.onsuccess = () => {
        const list = Array.isArray(r.result?.images) ? r.result.images : [];
        written.set(key, list.map((i) => `${i.size}:${i.data.length}:${i.data.slice(-12)}`).join("|"));
        resolve(list.map((i) => ({ ...i, url: `data:${i.media_type};base64,${i.data}` })));
      };
      r.onerror = () => resolve([]);
    } catch { resolve([]); }
  }).finally(() => reading.delete(key));
}
// (once a page load: the drafts' images nobody came back to for a week)
setTimeout(async () => {
  const db = await idb();
  if (!db) return;
  try {
    const store = db.transaction("images", "readwrite").objectStore("images");
    const r = store.openCursor();
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return;
      if (!(c.value?.at > Date.now() - DRAFT_IMAGES_DAYS * 86400_000)) c.delete();
      c.continue();
    };
  } catch { /* next time */ }
}, 5000);

// What the session says of a completion, in the page's words.
const suggestNote = (d) => (d === "file" ? "文件" : d === "directory" ? "目录" : String(d || "")
  .replace(/^session · this computer · /, "会话 · 本机 · ").replace(/^session · /, "会话 · ").replace(/ · busy$/, " · 忙"));

// A rounded box with the text, images (pasted, dropped or added with +), what goes left and right of the send button.
// onSend(text, images, {now}) resolves when sent (the box is emptied) or throws (it is kept); `now`: sent with
// Ctrl+Enter (立即发送: not queued behind the running task). `onSendNow()`: Ctrl+Enter with nothing typed (what waits in
// the queue goes now). `suggest(text, cursor)`: the
// completions of what is typed at the cursor, `@` (files, and sessions here and on the other computers) and
// `/commands`, as the terminal's input box offers them ({items, from, to}); without it there are none.
export function composer(box, { placeholder, onSend, onSendNow = null, onRecall = null, left = "", right = "", dropZone = box, draftKey = "", suggest = null }) {
  box.innerHTML = `<form class="composer"><div class="quotes hidden"></div><div class="thumbs hidden"></div><textarea rows="1" title="可拖入应用快捷方式来插入路径，或拖入图片作为附件" placeholder="${esc(placeholder)}"></textarea>
      <div class="composer-bar"><button type="button" class="icon-btn" data-add title="添加图片（也可以粘贴或拖进来）" aria-label="添加图片">${ICON.add}</button><input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
        <span class="composer-left">${left}</span><span class="grow"></span><span class="composer-right">${right}</span>
        <button type="button" class="round-btn stop hidden" data-stop title="停止当前任务（Esc）">${ICON.stop}</button><button type="submit" class="round-btn" data-send title="发送（Enter）" disabled>${ICON.send}</button></div></form>`;
  const form = $("form", box), input = $("textarea", box), thumbs = $(".thumbs", box), file = $("input[type=file]", box), send = $("[data-send]", box);
  const quoteBox = $(".quotes", box);
  let images = [...(draftImages.get(draftKey) || [])];
  const pending = []; // Reserve thumbnail slots immediately; only finished images belong in the draft.
  // 引用: passages of the conversation chosen with 引用文本, sent before the message as Markdown quotes; kept
  // with the draft
  let quotes = draftKey ? [...(draftQuotes.get(draftKey) || [])] : [];
  let sending = false, readingDrop = false, disposed = false;
  let urgent = false; // (the submit comes from Ctrl+Enter)
  const keep = () => { saveDraft(draftKey, input.value, images); if (draftKey) { if (quotes.length) draftQuotes.set(draftKey, [...quotes]); else draftQuotes.delete(draftKey); } };
  const blocked = () => sending || readingDrop || pending.length > 0;
  const ready = () => { send.disabled = blocked() || (!input.value.trim() && !images.length && !quotes.length); };
  const paintQuotes = () => {
    quoteBox.classList.toggle("hidden", !quotes.length);
    quoteBox.innerHTML = quotes.map((q, i) => `<div class="quote-chip" title="${esc(q)}"><span class="quote-mark" aria-hidden="true">“</span><span class="quote-text">${esc(q.replace(/\s+/g, " "))}</span><button type="button" data-unquote="${i}" title="去掉这条引用" aria-label="去掉这条引用">×</button></div>`).join("");
    keep();
    ready();
  };
  quoteBox.addEventListener("click", (e) => {
    const b = e.target.closest("[data-unquote]");
    if (!b || sending) return;
    quotes.splice(Number(b.dataset.unquote), 1);
    paintQuotes();
  });
  const autosize = () => { input.style.height = "auto"; input.style.height = `${Math.min(240, input.scrollHeight)}px`; ready(); };
  const paint = () => {
    thumbs.classList.toggle("hidden", !images.length && !pending.length);
    thumbs.innerHTML = images.map((img, i) => `<div class="thumb"><img src="${img.url}" alt="图片 ${i + 1}"><button type="button" data-drop="${i}" title="移除" aria-label="移除">×</button></div>`).join("")
      + `<div class="thumb thumb-loading" role="status" aria-label="正在处理图片">处理中</div>`.repeat(pending.length);
    keep();
    ready();
  };
  async function add(files) {
    if (sending) return;
    const list = [...files].filter((f) => f && f.type.startsWith("image/"));
    const room = MAX_IMAGES - images.length - pending.length;
    if (list.length > room) toast(`一条消息最多 ${MAX_IMAGES} 张图片`, "error");
    if (!room || !list.length) return;
    const running = pending.length > 0;
    pending.push(...list.slice(0, room));
    paint();
    input.focus();
    if (running) return; // One queue across successive pastes, in clipboard order.
    // Let the browser paint the placeholders before decoding and resizing a large screenshot.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    while (pending.length && !disposed && box.isConnected) {
      try {
        const image = await prepareImage(pending[0]);
        if (disposed || !box.isConnected) { URL.revokeObjectURL(image.url); return; }
        images.push(image);
      } catch (err) { if (!disposed) fail(err); }
      pending.shift();
      if (!disposed) paint();
    }
  }
  thumbs.addEventListener("click", (e) => {
    const b = e.target.closest("[data-drop]");
    if (!b || sending) return;
    const [gone] = images.splice(Number(b.dataset.drop), 1);
    if (gone) URL.revokeObjectURL(gone.url);
    paint();
  });
  $("[data-add]", box).addEventListener("click", () => file.click());
  file.addEventListener("change", async () => { await add(file.files); file.value = ""; });
  // ---- completions: a list above the box while an `@word` or a `/command` is typed at the cursor
  const list = document.createElement("div");
  list.className = "suggest hidden";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "补全");
  form.prepend(list);
  let sugg = null; // {items, from, to, index}
  let suggSeq = 0, suggTimer = 0, filesAsked = false;
  const wanted = () => {
    if (!suggest || sending || input.selectionStart !== input.selectionEnd) return false;
    const cursor = input.selectionStart;
    return /(^|\s)@(?:"[^"@]*|[^\s@"]*)$/.test(input.value.slice(0, cursor)) || (/^\/\S*$/.test(input.value) && cursor === input.value.length);
  };
  const closeSuggest = () => {
    clearTimeout(suggTimer);
    suggSeq++;
    sugg = null;
    list.classList.add("hidden");
    list.innerHTML = "";
  };
  const paintSuggest = () => {
    list.innerHTML = sugg.items.map((it, i) => `<button type="button" role="option" data-i="${i}" aria-selected="${i === sugg.index}" class="${i === sugg.index ? "on" : ""}"><span>${esc(it.label || it.value)}</span>${it.description ? `<small>${esc(suggestNote(it.description))}</small>` : ""}</button>`).join("");
    list.classList.remove("hidden");
    $(".on", list)?.scrollIntoView({ block: "nearest" });
  };
  const askSuggest = ({ wait = 70 } = {}) => {
    clearTimeout(suggTimer);
    if (!wanted()) { if (sugg) closeSuggest(); return; }
    const n = ++suggSeq;
    const text = input.value, cursor = input.selectionStart;
    suggTimer = setTimeout(async () => {
      let r = null;
      try { r = await suggest(text, cursor); } catch { /* none, then */ }
      if (n !== suggSeq || input.value !== text || input.selectionStart !== cursor) return; // typed on meanwhile
      if (r?.items?.length) {
        const keep = sugg?.items[sugg.index]?.value;
        const at = r.items.findIndex((it) => it.value === keep);
        sugg = { items: r.items, from: r.from, to: r.to, index: at >= 0 ? at : 0 };
        paintSuggest();
      } else if (sugg) { sugg = null; list.classList.add("hidden"); list.innerHTML = ""; }
      // the session lists its files when an @ is first typed: asked again once they are in
      if (!filesAsked && text.slice(0, cursor).includes("@")) { filesAsked = true; setTimeout(() => { if (n === suggSeq) askSuggest({ wait: 0 }); }, 900); }
    }, wait);
  };
  // `enter`: Enter took it, which also sends a command that needs nothing more (as in the terminal)
  const accept = (i, { enter = false } = {}) => {
    const it = sugg?.items[i];
    if (!it) return;
    const { from, to } = sugg;
    const after = input.value.slice(to);
    const send = enter && it.submitOnEnter;
    const insert = it.value + (send || it.noSpace || after.startsWith(" ") ? "" : " ");
    input.value = input.value.slice(0, from) + insert + after;
    const caret = from + insert.length;
    input.setSelectionRange(caret, caret);
    closeSuggest();
    autosize();
    keep();
    if (send) form.requestSubmit();
    else if (it.noSpace) askSuggest({ wait: 0 }); // a directory: on inside it
  };
  list.addEventListener("pointerdown", (e) => e.preventDefault()); // (the box keeps the focus and the cursor)
  list.addEventListener("click", (e) => {
    const b = e.target.closest("[data-i]");
    if (b) { accept(Number(b.dataset.i)); input.focus(); }
  });
  input.addEventListener("blur", () => { if (sugg) closeSuggest(); });
  input.addEventListener("keyup", (e) => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) askSuggest(); });
  input.addEventListener("click", () => { if (sugg || wanted()) askSuggest(); });

  input.addEventListener("input", () => { autosize(); keep(); askSuggest(); });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) { e.preventDefault(); urgent = true; form.requestSubmit(); return; }
    if (sugg) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        sugg.index = (sugg.index + (e.key === "ArrowDown" ? 1 : -1) + sugg.items.length) % sugg.items.length;
        paintSuggest();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); accept(sugg.index, { enter: e.key === "Enter" }); return; }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSuggest(); return; }
    } else if (e.key === "Tab" && !e.shiftKey && wanted()) { e.preventDefault(); askSuggest({ wait: 0 }); return; }
    else if (e.key === "ArrowUp" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !input.value && onRecall?.()) { e.preventDefault(); return; }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
  });
  input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.items || [])].filter((it) => it.kind === "file").map((it) => it.getAsFile());
    if (files.some((f) => f?.type.startsWith("image/"))) { e.preventDefault(); add(files); }
  });
  const localConsole = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const desktopLookup = localConsole && /win/i.test(navigator.userAgentData?.platform || navigator.platform)
    ? async (files) => (await api("/api/desktop-drop", { method: "POST", body: { files } })).paths : null;
  dropZone.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer?.types || [])].some((t) => t === "Files" || t === "text/uri-list")) {
      e.preventDefault(); e.dataTransfer.dropEffect = "copy"; box.classList.add("dropping");
    }
  });
  dropZone.addEventListener("dragleave", (e) => { if (!dropZone.contains(e.relatedTarget)) box.classList.remove("dropping"); });
  dropZone.addEventListener("drop", async (e) => {
    box.classList.remove("dropping");
    const data = captureDrop(e.dataTransfer);
    if (!data) {
      if ([...(e.dataTransfer?.types || [])].includes("Files")) {
        e.preventDefault(); toast("浏览器没有提供这个图标的路径；请在资源管理器中「复制为路径」后粘贴。", "error");
      }
      return; // ordinary text and web links keep their native behavior
    }
    e.preventDefault();
    if (sending || readingDrop) return toast("请等当前操作完成，再拖入文件");
    const before = input.value, start = input.selectionStart, end = input.selectionEnd;
    readingDrop = true; ready();
    try {
      const dropped = await resolveDrop(data, desktopLookup);
      if (disposed || !box.isConnected) return;
      if (dropped.paths.length) {
        // If the user typed or moved the caret during a lookup, don't replace a newly selected passage.
        const unchanged = input.value === before && input.selectionStart === start && input.selectionEnd === end;
        const to = input.selectionEnd, from = unchanged ? start : to;
        input.setRangeText(pathInsertion(input.value, from, to, dropped.paths), from, to, "end");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }
      if (dropped.images.length) await add(dropped.images);
      if (disposed || !box.isConnected) return;
      const notes = [];
      if (dropped.missing) notes.push(`${dropped.missing} 项未能取得完整路径。可在资源管理器中右键「复制为路径」，再粘贴到输入框。`);
      if (dropped.skipped) notes.push(`一次最多拖入 16 项，已略过 ${dropped.skipped} 项。`);
      if (!localConsole && dropped.paths.length) notes.push("已插入浏览器所在电脑的路径，请确认运行会话的电脑也能访问。");
      if (notes.length) toast(notes.join(" "), dropped.missing || dropped.skipped ? "error" : "ok");
    } catch (err) { if (!disposed) fail(err); }
    finally { readingDrop = false; ready(); }
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const typed = input.value;
    const now = urgent;
    urgent = false;
    if (blocked()) return;
    if (!typed.trim() && !images.length && !quotes.length) { if (now) onSendNow?.(); return; }
    // the quotes first, each a Markdown block quote, then what was typed
    const quoted = quotes.map((q) => q.split(/\r?\n/).map((l) => `> ${l}`.trimEnd()).join("\n")).join("\n\n");
    const text = quoted ? `${quoted}${typed.trim() ? `\n\n${typed}` : ""}` : typed;
    closeSuggest();
    sending = true;
    input.readOnly = true;
    ready();
    try {
      await onSend(text, images.map(({ media_type, data }) => ({ media_type, data })), { now });
      input.value = "";
      for (const img of images) URL.revokeObjectURL(img.url);
      images = [];
      quotes = [];
      paintQuotes();
      paint(); // (the draft goes with it)
      autosize();
    } catch (err) { fail(err); } finally { sending = false; input.readOnly = false; ready(); }
  });
  input.value = draftText(draftKey);
  if (images.length) paint();
  // (after a reload: the images of the draft, from IndexedDB)
  else if (draftKey && !draftImages.has(draftKey)) {
    keptImages(draftKey).then((list) => {
      if (!list.length || images.length || sending || disposed || !box.isConnected) return;
      images = list.slice(0, MAX_IMAGES - pending.length);
      paint();
    });
  }
  if (quotes.length) paintQuotes();
  requestAnimationFrame(autosize); // (measured once the box is on the page)
  return {
    input,
    submit: () => form.requestSubmit(),
    // text given back to the box (a message taken out of the queue, one stopped before its answer, 编辑): only when
    // nothing is being written there, unless `replace`
    restore(text, { replace = false } = {}) {
      if (!text || sending || (input.value.trim() && !replace)) return false;
      input.value = text;
      autosize();
      keep();
      ready();
      input.focus();
      input.setSelectionRange(text.length, text.length);
      return true;
    },
    clear() {
      if (sending) return;
      input.value = "";
      autosize();
      keep();
      ready();
    },
    // a passage of the conversation quoted in the message being written (引用文本)
    quote(text) {
      const t = String(text || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 4000);
      if (!t || sending) return;
      if (!quotes.includes(t)) quotes.push(t);
      paintQuotes();
      input.focus();
    },
    left: $(".composer-left", box),
    right: $(".composer-right", box),
    setBusy(busy) { $("[data-stop]", box).classList.toggle("hidden", !busy); },
    onStop(fn) { $("[data-stop]", box).addEventListener("click", fn); },
    // (images of a draft stay: they come back with it)
    dispose() { disposed = true; pending.length = 0; for (const img of images) if (!draftImages.get(draftKey)?.includes(img)) URL.revokeObjectURL(img.url); },
  };
}

// 引用文本: text selected in the conversation (`log`) offers a small button above it that hands it to `onQuote`.
// Returns what undoes it (the view's cleanup).
export function quoteSelection(log, onQuote) {
  let btn = null, text = "";
  const hide = () => { btn?.remove(); btn = null; text = ""; };
  const place = () => {
    const sel = getSelection();
    const range = sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null;
    // (inside the conversation only: not the box being written, not a menu)
    const t = range && log.contains(range.commonAncestorContainer) ? sel.toString().trim() : "";
    if (!t) return hide();
    text = t;
    const r = range.getBoundingClientRect();
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quote-pop";
      btn.textContent = "引用文本";
      // (pointerdown kept from taking the selection away; the text is the one the button was shown for)
      btn.addEventListener("pointerdown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        const q = text;
        getSelection()?.removeAllRanges();
        hide();
        if (q) onQuote(q);
      });
      document.body.appendChild(btn);
    }
    const h = btn.offsetHeight || 34, w = btn.offsetWidth || 90;
    const top = r.top - h - 8 < 8 ? r.bottom + 8 : r.top - h - 8;
    btn.style.top = `${Math.round(top)}px`;
    btn.style.left = `${Math.round(Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8))}px`;
  };
  let timer = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(place, 120); };
  const scroller = log.closest(".chat-scroll");
  document.addEventListener("selectionchange", later);
  scroller?.addEventListener("scroll", later, { passive: true });
  addEventListener("resize", later);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("selectionchange", later);
    scroller?.removeEventListener("scroll", later);
    removeEventListener("resize", later);
    hide();
  };
}

// A small menu next to `anchor`: onPick(section key, value). An item may have an `icon` (markup of ours, as
// vendorIcon gives it) beside its two lines, and a `title` (the tooltip). `filter`: a search box above the items
// (the model menus, which can be long).
export function popMenu(anchor, sections, onPick, { dropdown = false, filter = false, wide = false } = {}) {
  const wasOpen = anchor.getAttribute("aria-expanded") === "true";
  view.closeMenu?.();
  if (wasOpen) return;
  const pop = document.createElement("div");
  pop.className = `pop${wide ? " wide" : ""}`;
  const row = (it, si, i) => {
    const text = `<span class="pop-label">${esc(it.label)}${it.isDefault ? ' <span class="pill accent pop-default">默认</span>' : ""}</span>${it.description ? `<small${it.mono ? ' class="mono"' : ""}>${esc(it.description)}</small>` : ""}`;
    const search = [it.label, it.description, it.search].filter(Boolean).join(" ").toLowerCase();
    return `<button type="button" data-s="${si}" data-i="${i}" data-text="${esc(search)}"${it.title ? ` title="${esc(it.title)}"` : ""} class="${it.icon ? "with-icon " : ""}${it.current ? "current" : ""}${it.danger ? " danger" : ""}">${it.icon ? `${it.icon}<span class="pop-text">${text}</span>` : text}</button>`;
  };
  pop.innerHTML = (filter ? '<input type="search" class="pop-filter" placeholder="搜索模型…" aria-label="搜索模型" autocomplete="off">' : "")
    + sections.map((s, si) => `<div class="pop-group"><div class="pop-head">${esc(s.title)}</div>${s.items.map((it, i) => row(it, si, i)).join("")}</div>`).join("")
    + (filter ? '<div class="pop-empty" hidden>没有匹配的模型</div>' : "");
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, r.right - pop.offsetWidth))}px`;
  const below = dropdown && r.bottom + pop.offsetHeight + 14 <= window.innerHeight;
  pop.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - pop.offsetHeight - 6)}px`;
  const close = (focus = false) => {
    pop.remove();
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", escape);
    view.closeMenu = null;
    if (dropdown) {
      anchor.setAttribute("aria-expanded", "false");
      if (focus) anchor.focus({ preventScroll: true });
    }
  };
  const outside = (e) => { if (!pop.contains(e.target) && !anchor.contains(e.target)) close(); };
  const escape = (e) => { if (e.key === "Escape") { e.preventDefault(); close(true); } };
  view.closeMenu = close;
  document.addEventListener("pointerdown", outside);
  document.addEventListener("keydown", escape);
  if (dropdown) {
    anchor.setAttribute("aria-expanded", "true");
    $("button", pop)?.focus({ preventScroll: true });
  }
  const pick = (b) => {
    const s = sections[Number(b.dataset.s)];
    close(true);
    onPick(s.key, s.items[Number(b.dataset.i)].value);
  };
  pop.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) pick(b);
  });
  const box = $(".pop-filter", pop);
  if (box) {
    // (typed: only the matching items, and the groups that have any; Enter takes the first)
    box.addEventListener("input", () => {
      const q = box.value.trim().toLowerCase();
      let any = false;
      for (const g of pop.querySelectorAll(".pop-group")) {
        let shown = 0;
        for (const b of g.querySelectorAll("button")) { const hit = !q || b.dataset.text.includes(q); b.hidden = !hit; shown += hit; }
        g.hidden = !shown;
        any ||= shown > 0;
      }
      $(".pop-empty", pop).hidden = any;
    });
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const first = [...pop.querySelectorAll(".pop-group:not([hidden]) button:not([hidden])")][0];
      if (first) pick(first);
    });
    if (matchMedia("(pointer: fine)").matches) box.focus({ preventScroll: true }); // (no keyboard popping up on a phone)
  }
}

// The model menu: the models grouped by provider (7bit.fun, DeepSeek, …), each with its maker's logo, its own name
// (Claude Opus 5.5) and under it the id it is sent as and its window. The default badge is informational:
// selecting a model always sends the displayed choice, even if the default changes while the menu is open.
export function modelMenu(models = [], key = "model") {
  const groups = new Map();
  for (const m of models) {
    if (m.value === "default") continue;
    const slash = m.value.indexOf("/");
    const id = slash >= 0 ? m.value.slice(slash + 1) : m.value;
    const where = m.provider || (slash >= 0 ? m.value.slice(0, slash) : "");
    const ctx = m.window ? fmtTokens(m.window).replace(/\.0(?=[kM]$)/, "") : "";
    const item = {
      value: m.value,
      label: m.name || id,
      description: m.target ? `→ ${m.target}` : [m.name ? id : "", ctx && `${ctx} 上下文`].filter(Boolean).join(" · "),
      icon: vendorIcon(m.target || m.value, m.vendor),
      title: m.value,
      search: `${m.value} ${where}`,
      mono: !m.target,
      current: m.current,
      isDefault: m.isDefault,
    };
    if (!groups.has(where)) groups.set(where, []);
    groups.get(where).push(item);
  }
  const sections = [...groups].map(([title, items]) => ({ key, title, items }));
  if (sections.length === 1 && !sections[0].title) sections[0].title = "模型";
  return { sections, filter: models.filter((m) => m.value !== "default").length > 8 };
}

// The maker chip's face: the maker's logo and name (from the model in use, `ref`).
export function paintMaker(chip, ref, maker = null) {
  const v = maker || vendorOf(ref) || "other";
  $(".chip-logo", chip).innerHTML = v === "other" ? "" : vendorIcon(ref || "", null, v);
  chip.querySelector(":scope > span").textContent = ref ? MAKER_NAMES[v] || v : "厂家";
}

// The three pickers of a message box: 厂家 (the makers of the models offered, each with its logo), 模型 (the models
// of the maker of the model in use; picking a maker opens its models at once), and the effort, which the page wires
// itself. `load()` resolves with the models (as webModelChoices gives them), `onPick(value)` takes the model chosen.
export function wireModelPickers({ makerChip, modelChip, load, onPick }) {
  const openModels = (models, maker) => {
    const menu = modelMenu(maker ? models.filter((m) => makerOf(m) === maker) : models, "model");
    if (!menu.sections.some((s) => s.items.length)) return toast("这个厂家没有可选的模型");
    popMenu(modelChip, menu.sections, (_, value) => onPick(value), { filter: menu.filter, wide: true });
  };
  const withModels = (fn) => async () => {
    let models;
    try { models = (await load())?.filter((m) => m.value !== "default"); } catch (err) { return fail(err); }
    if (!models?.length) return toast("没有可选的模型");
    const current = models.find((m) => m.current);
    fn(models, current ? makerOf(current) : null);
  };
  makerChip.addEventListener("click", withModels((models, currentMaker) => {
    const makers = new Map();
    for (const m of models) makers.set(makerOf(m), (makers.get(makerOf(m)) || 0) + 1);
    const items = [...makers].map(([v, n]) => ({
      value: v, label: MAKER_NAMES[v] || v, description: `${n} 个模型`, current: v === currentMaker,
      icon: vendorIcon("", null, v === "other" ? null : v),
    }));
    popMenu(makerChip, [{ key: "maker", title: "厂家", items }], (_, maker) => openModels(models, maker), { wide: true });
  }));
  modelChip.addEventListener("click", withModels((models, currentMaker) => openModels(models, currentMaker)));
}

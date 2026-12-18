// One listener per console page, independent of which conversation is open.
// Keep recent items in memory. Only preferences and opaque deduplication IDs go to disk.
import { $, esc, toast } from "./util.js";
import { modal } from "./dialogs.js";

const preference = "sevTaskAlerts";
const delivered = "sevTaskAlertIds";
const labels = { completed: "任务已完成", attention: "任务待确认", failed: "任务出错" };
const recent = [];
const seen = new Set();
const unread = new Set();
let bell, originalTitle, panel, bannerTimer;

function read(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
let mode = read(preference, "page");
const focused = () => document.visibilityState === "visible" && document.hasFocus();
const permission = () => window.isSecureContext && typeof window.Notification === "function" ? Notification.permission : "unsupported";
const here = (event) => location.hash === `#/live/${event.peerId}` || location.hash === sessionUrl(event);
const sessionUrl = (event) => `#/session/${encodeURIComponent(event.dir)}/${encodeURIComponent(event.sessionId)}`;

function updateBadge() {
  const n = unread.size;
  $("span", bell).textContent = n ? String(n) : "";
  bell.title = n ? `任务通知 · ${n} 条未读` : "任务通知";
  bell.setAttribute("aria-label", bell.title);
  bell.classList.toggle("muted", mode === "off");
  document.title = n ? `(${n}) ${originalTitle}` : originalTitle;
}
function readCurrent() {
  if (!focused()) return;
  for (const item of recent) if (here(item)) unread.delete(item.id);
  updateBadge();
}
function visit(item) {
  panel?.close();
  $(".task-banner")?.remove();
  unread.delete(item.id);
  updateBadge();
  window.focus();
  // The permanent session URL also works after the live peer has closed or changed projects.
  if (!here(item)) location.hash = sessionUrl(item);
}

function showBanner(item) {
  clearTimeout(bannerTimer);
  $(".task-banner")?.remove();
  const box = document.createElement("div");
  box.className = `task-banner ${item.status}`;
  box.setAttribute("role", "status");
  box.innerHTML = `<button type="button" data-visit><strong>${labels[item.status]}</strong><span>${esc(item.project)}</span>${item.test ? "" : "<b>查看</b>"}</button><button type="button" class="icon-btn" aria-label="关闭通知">×</button>`;
  $("[data-visit]", box).onclick = () => item.test ? box.remove() : visit(item);
  $(".icon-btn", box).onclick = () => box.remove();
  document.body.appendChild(box);
  bannerTimer = setTimeout(() => box.remove(), 7000);
}

function desktop(item) {
  if (permission() !== "granted") return false;
  try {
    const note = new Notification(`Sev · ${labels[item.status]}`, {
      body: item.project, icon: "/sev-192.png", tag: `sev-${item.id}`,
    });
    note.onclick = () => { note.close(); if (item.test) window.focus(); else visit(item); };
    note.onerror = () => { if (item.test) toast("系统通知未送达，请检查浏览器和系统的通知权限", "error"); };
    return true;
  } catch { return false; } // some mobile browsers only support service worker notifications
}

// The focused page claims the event first. When all tabs are in the background,
// Web Locks serialize the check across tabs. The notification tag is a fallback.
function deliverOnce(item) {
  const claim = () => {
    let ids;
    try { ids = JSON.parse(read(delivered, "[]")); } catch { /* invalid browser storage */ }
    if (!Array.isArray(ids)) ids = [];
    if (ids.includes(item.id)) return;
    try { localStorage.setItem(delivered, JSON.stringify([...ids.slice(-63), item.id])); } catch { /* private mode */ }
    if (!focused() && mode === "desktop") desktop(item);
  };
  const run = () => navigator.locks ? navigator.locks.request(delivered, claim).catch(claim) : claim();
  if (focused()) run(); else setTimeout(run, 250);
}

export function taskFinished(item) {
  if (!bell || !item || !Object.hasOwn(labels, item.status) || typeof item.project !== "string" ||
      ![item.id, item.sessionId, item.dir].every((s) => typeof s === "string" && /^[\w-]+$/.test(s)) || seen.has(item.id)) return;
  seen.add(item.id);
  if (seen.size > 256) seen.delete(seen.values().next().value);
  if (mode === "off") return;
  recent.unshift(item);
  if (recent.length > 20) unread.delete(recent.pop().id);
  if (!panel && !(focused() && here(item))) unread.add(item.id);
  updateBadge();
  if (panel) drawList(); else showBanner(item);
  if (mode === "desktop" && permission() === "granted") deliverOnce(item);
}

function drawList() {
  const list = $(".task-history", panel.el);
  list.innerHTML = recent.map((item, i) => `<button type="button" data-item="${i}" class="${item.status}"><strong>${labels[item.status]}</strong><span>${esc(item.project)}</span><small>${esc(new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</small></button>`).join("") || '<p class="muted">还没有任务通知</p>';
}
function drawSettings() {
  if (!panel) return;
  const p = permission();
  const enabled = mode !== "off";
  const check = $("[data-desktop]", panel.el);
  $("[data-page]", panel.el).checked = enabled;
  check.checked = enabled && mode === "desktop" && p === "granted";
  check.disabled = !enabled || p === "unsupported" || p === "denied";
  $("[data-test]", panel.el).disabled = !enabled;
  $("[data-help]", panel.el).textContent = p === "unsupported" ? "此浏览器不支持桌面通知，仍可使用页内提醒。"
    : p === "denied" ? "浏览器已禁止通知，请在地址栏的网站权限中允许通知。"
    : "切到其他窗口或标签页时发送系统通知。请保留一个控制台页面打开。";
}
function setMode(next) {
  mode = next;
  if (mode === "off") { unread.clear(); $(".task-banner")?.remove(); }
  updateBadge();
  drawSettings();
}
function save(next) {
  setMode(next);
  try { localStorage.setItem(preference, next); } catch { toast("设置仅在此页面生效"); }
}
function openPanel() {
  if (panel) return;
  unread.clear();
  updateBadge();
  $(".task-banner")?.remove();
  panel = modal({ title: "任务通知", body: `
    <label class="task-pref"><input type="checkbox" data-page>任务结束时在页面内提醒</label>
    <label class="task-pref"><input type="checkbox" data-desktop>同时开启桌面通知</label>
    <p class="muted" data-help></p>
    <div class="section-head"><h3>最近通知</h3><span class="faint">本页最近 20 条</span></div>
    <div class="task-history"></div>`,
    foot: '<button type="button" class="button secondary" data-test>测试通知</button><button type="button" class="button" data-close>完成</button>',
    onClose: () => { panel = null; bell.focus({ preventScroll: true }); },
  });
  const el = panel.el;
  drawSettings();
  drawList();
  $("[data-page]", el).onchange = (e) => save(e.target.checked ? "page" : "off");
  $("[data-desktop]", el).onchange = async (e) => {
    if (!e.target.checked) return save("page");
    e.target.disabled = true;
    try { if (permission() === "default") await Notification.requestPermission(); } catch { /* permission UI unavailable */ }
    if (mode === "off" || panel?.el !== el) return;
    save(permission() === "granted" ? "desktop" : "page");
    if (mode !== "desktop") toast("未获得桌面通知权限，已保留页内提醒");
  };
  $("[data-test]", el).onclick = () => {
    const item = { id: "test", status: "completed", project: "Sev 测试通知", test: true };
    showBanner(item);
    if (mode === "desktop" && !desktop(item)) toast("此浏览器暂时无法发送桌面通知", "error");
  };
  $(".task-history", el).onclick = (e) => {
    const button = e.target.closest("[data-item]");
    if (button) visit(recent[Number(button.dataset.item)]);
  };
  $("[data-page]", el).focus();
}

export function initNotifications() {
  bell = $("#taskBell");
  originalTitle = document.title;
  bell.addEventListener("click", openPanel);
  window.addEventListener("focus", readCurrent);
  window.addEventListener("hashchange", readCurrent);
  document.addEventListener("visibilitychange", readCurrent);
  window.addEventListener("storage", (e) => { if (e.key === preference) setMode(e.newValue || "page"); });
  updateBadge();
}

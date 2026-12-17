// A running session, live: its transcript as it streams, its status, its dialogs, and the message box.

import { esc, api, toast, fail, fmtTokens, fmtUsd, fmtDuration, pathButton, writeClipboard, ICON, $, $$ } from "./util.js";
import { ansi, ansiLines, md, plain, updateStream } from "./markdown.js";
import { applyBatch, hydrate, itemHtml, wireForks, wireCopies, processBlocks, procHtml, procOpen, updateProc, setProcOpen, procToggleButton, wireProcToggle } from "./transcript.js";
import { wholeOutputs } from "./dialogs.js";
import { view, page, mobileLayout } from "./view.js";
import { ws, loadWorkspace, archive, putAway } from "./workspace.js";
import { composer, quoteSelection, popMenu, wireModelPickers, paintMaker } from "./composer.js";
import { pendingFirstSends, browseProjectDirectories } from "./page-new.js";
import { setDockWorkspace, dockButton } from "./dock.js";
import { findInConversation, FIND_ICON, takePendingFind } from "./find.js";

// Where each conversation was being read, so that it opens there again (the user's request, 2026-11-28: switching
// to another conversation and back lost the place): the item at the top of the view and how far down it was, and
// the 执行过程 the user opened or folded; or at the end, where a conversation opens anyway. Kept while the page is
// open, by session id (a conversation put away and opened again is another live session) and by live session.
const places = new Map(); // "s:<sessionId>" | "p:<peerId>" -> {atEnd, at, fp, offset, procs: [{at, fp, open}]}
// an item told again in a new snapshot of the same conversation (the snapshot is new objects, and may start later)
const fingerprint = (it) => `${it.k}:${it.id ?? it.n ?? ""}:${String(it.text ?? it.head ?? (it.lines || []).slice(0, 3).join("\n")).slice(0, 120)}`;
function findItem(items, fp, near) {
  let best = -1;
  for (let i = 0; i < items.length; i++) if (fingerprint(items[i]) === fp && (best < 0 || Math.abs(i - near) < Math.abs(best - near))) best = i;
  return best;
}

export function liveView(peerId) {
  const el = page(`<div class="chat-page">
      <header class="chat-head"><div class="chat-titles"><h2 id="ltitle">连接中…</h2><div class="chat-sub" id="lsub"></div></div><span id="lconn" class="pill warn" hidden></span>${procToggleButton("lproc")}<button type="button" class="icon-btn find-toggle" id="lfind" title="在对话中查找（Ctrl+F）" aria-label="在对话中查找" aria-pressed="false">${FIND_ICON}</button>${dockButton()}<button type="button" class="icon-btn" id="lmenu" title="更多">${ICON.more}</button></header>
      <div class="chat-scroll" id="lscroll"><div class="chat-log" id="log"></div></div>
      <div class="chat-foot"><div class="chat-extra"><div class="bgwork" id="lbg"></div><div class="todos" id="ltodos"></div><div class="queue" id="lqueue"></div><div class="edit-bar" id="ledit"></div><div id="ldialog"></div></div>
        <div class="status-line" id="lstatus"></div><div class="chat-composer" id="lcomp"></div><div class="chat-stats" id="lstats"></div></div>
    </div>`, "chat");
  // the panel follows the session's folder (known from the sidebar's list at once, else from its first status)
  const listed = ws.live.find((l) => l.peerId === peerId);
  if (listed?.status?.cwd || listed?.cwd) setDockWorkspace(listed.status?.cwd || listed.cwd);
  const log = $("#log", el);
  const scroller = $("#lscroll", el);
  const elements = new Map();
  const full = new Map();
  let state = hydrate([]);
  let status = {};
  let statusAt = Date.now();
  let dialogShown = null;
  let subShown = "";
  let modelShown = null;
  let placed = false;
  const post = (type, body = {}) => api(`/api/live/${peerId}/${type}`, { method: "POST", body });
  const near = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
  const c = composer($("#lcomp", el), {
    placeholder: "发消息继续这个对话，/命令、!命令、@会话 都可以。Enter 发送，Shift+Enter 换行，忙时 Ctrl+Enter 立即发送",
    left: `<button type="button" class="chip" id="lprompt" title="切换当前会话的系统提示词" hidden><span>提示词：默认</span>${ICON.caret}</button>`,
    right: `<button type="button" class="chip maker-chip" id="lmaker" title="切换厂家"><i class="chip-logo"></i><span></span>${ICON.caret}</button><button type="button" class="chip" id="lmodel" title="切换模型"><span></span>${ICON.caret}</button><button type="button" class="chip" id="leffort" title="推理强度、任务委派与加速"><span></span>${ICON.caret}</button>`,
    dropZone: el,
    draftKey: `live:${peerId}`,
    suggest: (text, cursor) => post("suggest", { text, cursor }),
    onSend: async (text, images, { now = false } = {}) => {
      if (/^\s*\/(exit|quit|restart|reload|update)(\s|$)/i.test(text)) throw new Error("结束、重启会话和更新 Sev 只能在终端里操作");
      const replaceInterrupted = Boolean(editing?.replaceable && !now && !(status.turn ?? status.busy));
      const r = await post("send", { text, images, ...(now ? { now: true } : {}), ...(replaceInterrupted ? { replaceInterrupted: true } : {}) });
      if (editing) { editing = null; renderEditBar(); syncInterrupted(); }
      if (r.now) { keptFor = Date.now() + 8000; toast("已停止当前任务，马上发送"); }
      else if (r.queued) toast("会话正忙：已排队，当前任务结束后处理（点「立即发送」或 Ctrl+Enter 不等）");
      setTimeout(() => { scroller.scrollTop = scroller.scrollHeight; }, 50);
    },
    onSendNow: () => { if (status.queue?.length) queueAction("send", 0); },
    onRecall: () => {
      const hit = findInterruptedTurn();
      if (hit) return beginEdit(hit.item, { auto: true });
      for (let i = state.items.length - 1; i >= 0; i--) {
        if (state.items[i].k === "user") return beginEdit(state.items[i], { auto: true });
      }
      return false;
    },
  });
  c.onStop(() => stop());
  // three menus: the maker, its models, the reasoning effort
  wireModelPickers({
    makerChip: $("#lmaker", el), modelChip: $("#lmodel", el),
    load: async () => (el.isConnected ? (await post("options")).models : []),
    onPick: (value) => post("send", { text: `/model ${value}` }).catch(fail),
  });
  $("#leffort", el).addEventListener("click", async (e) => {
    const anchor = e.currentTarget;
    let o;
    try { o = await post("options"); } catch (err) { return fail(err); }
    if (!el.isConnected) return;
    const groups = o.efforts?.length ? [{ key: "effort", title: "推理强度", items: o.efforts }] : [];
    if (o.delegation) groups.push({ key: "delegate", title: "任务委派 · 独立于推理强度", items: [
      { label: "按需", value: "auto" }, { label: "优先并行", value: "parallel", description: "子任务会额外消耗用量" }, { label: "关闭", value: "off" },
    ].map((item) => ({ ...item, current: item.value === o.delegation })) });
    if (typeof o.fast === "boolean") groups.push({ key: "fast", title: "OpenAI 加速", items: [
      { label: "自动", value: "off", current: !o.fast }, { label: "Fast", value: "on", current: o.fast, description: "按加速费率收费" },
    ] });
    if (!groups.length) return toast("这个模型不能调推理强度");
    popMenu(anchor, groups, (key, value) => post("send", { text: `/${key} ${value}` }).catch(fail));
  });
  $("#lprompt", el).addEventListener("click", async (e) => {
    const anchor = e.currentTarget;
    let o;
    try { o = await post("options"); } catch (err) { return fail(err); }
    if (!el.isConnected) return;
    if (!Array.isArray(o.prompts)) return toast("这个会话的版本较旧，重启会话后可在这里切换提示词");
    popMenu(anchor, [
      { key: "prompt", title: "系统提示词", items: o.prompts },
      { key: "manage", title: "", items: [{ label: "添加 / 管理提示词…", value: "__manage__" }] },
    ], async (key, value) => {
      if (key === "manage") { location.hash = "#/prompts"; return; }
      try {
        const r = await post("prompt", { id: value });
        toast(`已切换提示词：${r.prompt?.name || "默认提示词"}`);
      } catch (err) { fail(err); }
    });
  });
  $("#lmenu", el).addEventListener("click", (e) => {
    const known = ws.sessions.find((s) => s.id === status.sessionId);
    popMenu(e.currentTarget, [{ key: "a", title: "", items: [
      { label: "导出 Markdown", value: "export" },
      { label: "迁移到其他目录", description: "对话带过去，用那个目录的设置、SEV.md 和记忆", value: "move" },
      { label: "归档", description: "从工作区收起，内容保留", value: "archive" },
      { label: "删除", description: "先进回收站，7 天内可以恢复", value: "delete" },
    ] }], async (key, value) => {
      if (value === "move") return moveConversation();
      if (!known) return toast("这个对话还没有内容");
      const sessionId = status.sessionId;
      const busy = Boolean(status.busy || status.turn || status.dialog);
      const base = known ? `/api/sessions/${encodeURIComponent(known.dir)}/${encodeURIComponent(known.id)}` : "";
      try {
        if (value === "export") location.href = `${base}/export`;
        if (value === "archive") {
          if (busy && !confirm("它正在工作，归档会停止当前任务。确定归档？")) return;
          await archive([sessionId], true, { force: busy });
          location.hash = "#/new";
        }
        if (value === "delete") {
          if (!confirm(`删除「${status.title || known.title}」？会先移到回收站，保留 7 天。${busy ? "它正在工作，会先停止。" : ""}`)) return;
          await putAway(sessionId, { force: busy });
          await api(base, { method: "DELETE" });
          toast("已移到回收站");
          await loadWorkspace();
          location.hash = "#/new";
        }
      } catch (err) { fail(err); }
    });
  });

  // 迁移到其他目录: /cd to the folder chosen (the session starts again there, with the conversation; see
  // App.changeDirectory), as the user would type it
  function moveConversation() {
    if (status.turn ?? status.busy) return toast("会话正在工作：等它做完（或停止）再迁移");
    browseProjectDirectories(status.cwd || null, (dir) => {
      const same = String(dir).replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase() === String(status.cwd || "").replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
      if (same) return toast("对话已经在这个目录里");
      post("send", { text: `/cd ${dir}` }).then(() => toast(`正在迁移到 ${dir}`)).catch(fail);
    }, { title: "迁移到其他目录", action: "迁移到这个目录" });
  }

  function render(item, observe = true) {
    let node = elements.get(item);
    if (node && item.k === "text" && item.open) { updateStream(node.querySelector(".md"), item.text); return; }
    const html = itemHtml(item, { full, canExpand: true, canEdit: true, image: (n) => `/api/live/${peerId}/image/${n}`, cwd: status.cwd });
    if (!node) {
      if (!html) return;
      node = document.createElement("div");
      node.style.display = "contents";
      elements.set(item, node);
      log.appendChild(node); // (put in its place by layout)
    }
    const open = node.querySelector("details")?.open;
    node.innerHTML = html;
    if (open) { const det = node.querySelector("details"); if (det) det.open = true; }
    if (observe && item.k === "tool" && item.status !== "running") wholes?.observe(node);
  }
  // 执行过程: the items' nodes in the boxes of their turn's steps (transcript.js processBlocks), each node moved only
  // when it is out of place. `stick`: the view follows the end, so a turn's steps that just ended fold (else they stay
  // open while it is the last turn: the user was reading them).
  const procs = new Map(); // first item of a turn -> its box
  const ended = new Map(), keep = new Set();
  const arrange = (parent, nodes) => {
    let at = parent.firstChild;
    for (const node of nodes) { if (node === at) at = at.nextSibling; else parent.insertBefore(node, at); }
  };
  function layout(stick = true) {
    const busy = Boolean(status.turn ?? status.busy);
    const top = [], used = new Set();
    for (const b of processBlocks(state.items)) {
      if (!b.proc) { const node = elements.get(b); if (node) top.push(node); continue; }
      const p = b.proc;
      let box = procs.get(p.key);
      if (!box) {
        const t = document.createElement("template");
        t.innerHTML = procHtml(p, "", { open: procOpen(p) });
        box = t.content.firstElementChild;
        procs.set(p.key, box);
      }
      if (ended.get(p.key) === false && p.complete && !stick) keep.add(p.key);
      ended.set(p.key, p.complete);
      arrange(box.lastElementChild, p.items.map((it) => elements.get(it)).filter(Boolean));
      updateProc(box, p, { open: procOpen(p, p.last && keep.has(p.key)), running: busy && p.last && !p.complete });
      used.add(p.key);
      top.push(box);
    }
    arrange(log, top);
    for (const [key, box] of procs) if (!used.has(key)) { box.remove(); procs.delete(key); }
  }
  function renderAll() {
    log.innerHTML = "";
    elements.clear();
    procs.clear();
    ended.clear();
    keep.clear();
    for (const it of state.items) render(it, false); // observe the snapshot once, after its nodes are in place
    layout();
    syncInterrupted();
    wholes?.observe();
    if (!state.items.length) log.innerHTML = '<div class="chat-empty">还没有消息：在下面输入，或在它的终端里输入</div>';
    scroller.scrollTop = scroller.scrollHeight;
  }
  let statusHtml = null, stopShown = null;
  function renderStatus() {
    const s = status;
    const busy = Boolean(s.turn ?? s.busy);
    let html = "";
    if (s.rateWait) html = `<span class="work">⏸ ${esc(s.rateWait.text)}</span>`;
    else if (busy) {
      const frames = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
      const parts = [fmtDuration((s.elapsed || 0) + Date.now() - statusAt)];
      if (s.tokens) parts.push(`↓ ${fmtTokens(s.tokens)} tokens`);
      if (s.aborting) parts.push("正在停止…");
      html = `<span class="work">${frames[Math.floor(Date.now() / 120) % frames.length]} ${esc(s.verb || "Working")}…</span> <span class="muted">(${parts.join(" · ")})</span>`;
    }
    if (html !== statusHtml) { $("#lstatus", el).innerHTML = html; statusHtml = html; }
    for (const t of $$("#lbg [data-since]", el)) {
      const time = fmtDuration(Math.max(0, Date.now() - Number(t.dataset.since)));
      if (t.textContent !== time) t.textContent = time;
    }
    if (busy !== stopShown) { c.setBusy(busy); stopShown = busy; }
  }
  // what runs in the background for the session (its background agents, its run_in_background commands)
  function renderBackground(list) {
    const box = $("#lbg", el);
    const open = $("details", box)?.open ?? true;
    box.innerHTML = list.length ? `<details class="side-card"${open ? " open" : ""}><summary><span class="pulse"></span>后台运行<span class="card-count">${list.length}</span>${ICON.chevron}</summary><div class="card-list">${list.map((b) => {
        const agent = b.kind === "agent";
        const tip = b.command && b.command !== b.label ? b.command : b.label;
        const since = Number(b.since) > 0 ? Number(b.since) : 0;
        return `<div class="bg-row${agent ? " agent" : ""}" title="${esc(tip)}"><span class="bg-icon" title="${agent ? "后台 agent" : "后台命令"}">${agent ? ICON.agent : ICON.terminal}</span><span class="bg-label">${esc(b.label)}</span><span class="bg-id">${esc(b.id)}</span>${since ? `<span class="bg-time" data-since="${since}">${fmtDuration(Math.max(0, Date.now() - since))}</span>` : ""}</div>`;
      }).join("")}</div></details>` : "";
  }
  function renderTodos(todos) {
    const box = $("#ltodos", el);
    const open = $("details", box)?.open ?? true;
    const done = todos.filter((t) => t.status === "completed").length;
    box.innerHTML = todos.length ? `<details class="side-card"${open ? " open" : ""}><summary>待办<span class="card-count">${done}/${todos.length}</span><span class="todo-bar"><i style="width:${Math.round((done / todos.length) * 100)}%"></i></span>${ICON.chevron}</summary><div class="card-list">${todos.map((t) => {
        const state = t.status === "completed" ? "done" : t.status === "in_progress" ? "now" : "";
        return `<div class="todo-row ${state}"><span class="todo-icon">${state === "done" ? ICON.todoDone : state === "now" ? ICON.todoNow : ICON.todoOpen}</span><span>${esc(t.content)}</span></div>`;
      }).join("")}</div></details>` : "";
  }
  function setStatus(next) {
    const wasBusy = Boolean(status.turn ?? status.busy), hadQueue = Boolean(status.queue?.length);
    status = next || {};
    const busy = Boolean(status.turn ?? status.busy);
    statusAt = Date.now();
    if (status.cwd) setDockWorkspace(status.cwd);
    $("#ltitle", el).textContent = status.title || status.name || "Sev";
    const sub = `@${esc(status.name || "")}${status.cwd ? ` · ${pathButton(status.cwd)}` : ""}${status.hidden ? "" : " · 在终端窗口里运行"}`;
    if (sub !== subShown) { $("#lsub", el).innerHTML = sub; subShown = sub; }
    $("#lmodel span", el).textContent = status.model || "模型";
    if (status.model !== modelShown) { modelShown = status.model; paintMaker($("#lmaker", el), status.model); }
    $("#leffort span", el).textContent = status.effort || "任务委派";
    const lp = $("#lprompt", el);
    if (status.prompt) {
      lp.hidden = false;
      $("span", lp).textContent = status.prompt.id === "default" ? "提示词：默认" : `提示词：${status.prompt.name}`;
      lp.title = `系统提示词：${status.prompt.name}（点击切换）`;
    } else lp.hidden = true;
    const stats = [];
    if (status.context?.window) stats.push(`上下文 ${fmtTokens(status.context.used || 0)} / ${fmtTokens(status.context.window)}（${Math.round(((status.context.used || 0) / status.context.window) * 100)}%）`);
    if (Number.isFinite(status.cost)) stats.push(`花费 ${fmtUsd(status.cost)}`);
    if (status.tasks && !Array.isArray(status.background)) stats.push(`${status.tasks} 个后台 agent`); // (a session of an older version)
    $("#lstats", el).textContent = stats.join("  ·  ");
    renderBackground(Array.isArray(status.background) ? status.background : []);
    renderTodos(Array.isArray(status.todos) ? status.todos : []);
    renderQueue(Array.isArray(status.queue) ? status.queue : []);
    renderDialog(status.dialog);
    renderStatus();
    if (wasBusy !== busy) layout(near()); // only a turn transition can change the last group's header
    if (wasBusy !== busy || hadQueue !== Boolean(status.queue?.length)) syncInterrupted();
    if (!busy) maybeRestoreStopped();
  }
  // what the user sent while the session worked: each waits for the task to end, unless sent now (立即发送, Ctrl+Enter:
  // the task stops and what waited goes) or taken back (取消, Esc for the last one: its text back in the box)
  let queueShown = "";
  function renderQueue(queue) {
    const kbd = (k) => `<kbd>${k}</kbd>`;
    const html = queue.map((q, i) => {
      const last = i === queue.length - 1;
      return `<div class="queue-row"><span class="queue-tag">排队中</span><span class="queue-text">${esc(String(q).replace(/\s+/g, " ").slice(0, 200))}</span>`
        + `<span class="queue-actions"><button type="button" class="queue-btn now" data-queue="send" data-i="${i}" title="停止当前任务，马上发送（Ctrl+Enter）">立即发送${i === 0 ? kbd("Ctrl+↵") : ""}</button>`
        + `<button type="button" class="queue-btn" data-queue="cancel" data-i="${i}" title="取消排队，文字放回输入框${last ? "（Esc）" : ""}">取消${last ? kbd("Esc") : ""}</button></span></div>`;
    }).join("");
    if (html !== queueShown) { $("#lqueue", el).innerHTML = html; queueShown = html; }
  }
  let queueBusy = false;
  async function queueAction(action, index) {
    const queue = status.queue || [];
    if (queueBusy || !(index >= 0 && index < queue.length)) return;
    queueBusy = true;
    try {
      const r = await post("queue", { action, index, text: String(queue[index]) });
      if (action === "cancel") {
        const back = c.restore(r.text);
        toast(back ? `已取消排队，文字放回了输入框${r.images ? "（图片没有放回）" : ""}` : "已取消排队");
      } else { keptFor = Date.now() + 8000; toast("已停止当前任务，马上发送"); }
    } catch (err) { fail(err); } finally { queueBusy = false; }
  }
  $("#lqueue", el).addEventListener("click", (e) => {
    const b = e.target.closest("[data-queue]");
    if (b) queueAction(b.dataset.queue, Number(b.dataset.i));
  });
  // Esc: the last message queued is taken back, or else the task running stops (as Esc in the terminal); Ctrl+Enter
  // outside the box: what waits goes now. Not while a menu, a window or the find bar has the key, nor from the side
  // panel (its editor and terminal use Esc).
  const onQueueKey = (e) => {
    if (e.defaultPrevented || e.isComposing || !el.isConnected) return;
    if (view.closeMenu || $(".modal-back") || $("#userMenu:not(.hidden)")) return;
    if (!(el.contains(e.target) || e.target === document.body)) return;
    if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      if (e.target.closest?.(".find-bar, #ldialog")) return;
      if (status.queue?.length) { e.preventDefault(); queueAction("cancel", status.queue.length - 1); }
      else if ((status.turn ?? status.busy) && !status.aborting) { e.preventDefault(); stop(); }
    } else if (status.queue?.length && e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.target !== c.input && !e.target.closest?.("input, textarea, [contenteditable]")) {
      e.preventDefault();
      queueAction("send", 0);
    }
  };
  document.addEventListener("keydown", onQueueKey);
  // 编辑 under a message of the user (and 重新编辑 when the last turn was stopped by Esc / 停止): puts its text back in
  // the message box. When the stopped turn had no tool calls or images, sending replaces that stopped turn cleanly.
  let editing = null; // {item, text, replaceable}
  let keptFor = 0; // until when a stop came from 立即发送 (not to restore the interrupted message)
  let pendingStopRestore = false;
  function findInterruptedTurn() {
    if ((status.turn ?? status.busy) || status.queue?.length) return null;
    const items = state.items;
    const last = items[items.length - 1];
    if (last?.k !== "output") return null;
    const lines = (last.lines || []).map((l) => plain(l).trim()).filter(Boolean);
    if (!lines.length || !/Interrupted by user/.test(lines[lines.length - 1])) return null;
    let hasTool = false, hasText = false, hasImage = false;
    for (let i = items.length - 2; i >= 0; i--) {
      const it = items[i];
      if (it.k === "user") return { item: it, hasTool, hasText, hasImage, replaceable: !hasTool && !hasImage };
      if (it.k === "tool") hasTool = true;
      else if (it.k === "text" && it.text?.trim()) hasText = true;
      else if (it.k === "image") hasImage = true;
      else if (it.k === "summary") return null;
      else if (it.k === "output" && (it.lines || []).some((l) => /^✻ Done at \d{1,2}:\d{2}\b/.test(plain(l).trim()))) return null;
    }
    return null;
  }
  function renderEditBar() {
    const bar = $("#ledit", el);
    bar.innerHTML = editing
      ? `<span class="edit-tag">重新编辑</span><span class="edit-note">${editing.replaceable ? "改好后按 Enter 发送，将替换刚才已停止的消息" : "改好后按 Enter 重新发送"}</span><button type="button" class="queue-btn" data-edit-cancel>取消</button>`
      : "";
  }
  function syncInterrupted() {
    const hit = findInterruptedTurn();
    if (editing && hit?.item !== editing.item) { editing = null; renderEditBar(); }
    for (const node of log.querySelectorAll(".it-user.interrupted, .it-user.editing")) {
      node.classList.remove("interrupted", "editing");
    }
    if (hit) {
      const box = elements.get(hit.item)?.firstElementChild;
      if (box) {
        box.classList.add("interrupted");
        if (editing?.item === hit.item) box.classList.add("editing");
      }
    }
  }
  function beginEdit(it, { confirmReplace = false, auto = false } = {}) {
    if (!it || it.k !== "user" || !it.text) return false;
    const hit = findInterruptedTurn();
    const isInterrupted = hit?.item === it;
    if (auto) {
      if (!c.restore(it.text)) return false;
    } else {
      const replace = Boolean(c.input.value.trim()) && c.input.value !== it.text;
      if (confirmReplace && replace && !confirm("输入框里已有内容，用这条消息替换它？")) return false;
      if (!c.restore(it.text, { replace: true })) return false;
    }
    if (isInterrupted) {
      editing = { item: it, text: it.text, replaceable: hit.replaceable };
      renderEditBar();
      syncInterrupted();
    } else if (editing) {
      editing = null;
      renderEditBar();
      syncInterrupted();
    }
    return true;
  }
  function maybeRestoreStopped() {
    if (!pendingStopRestore) return;
    pendingStopRestore = false;
    if (Date.now() < keptFor) return;
    const hit = findInterruptedTurn();
    if (!hit || hit.hasTool || hit.hasText || hit.hasImage) return;
    if (beginEdit(hit.item, { auto: true })) toast("已停止：消息已放回输入框，改好后按 Enter 重新发送");
  }
  $("#ledit", el).addEventListener("click", (e) => {
    if (!e.target.closest("[data-edit-cancel]") || !editing) return;
    const unchanged = c.input.value === editing.text;
    editing = null;
    renderEditBar();
    syncInterrupted();
    if (unchanged) c.clear();
    c.input.focus();
  });
  c.input.addEventListener("input", () => {
    if (editing && !c.input.value.trim()) {
      editing = null;
      renderEditBar();
      syncInterrupted();
    }
  });
  const itemOf = (node) => { for (const [it, n] of elements) if (n.contains(node)) return it; return null; };
  log.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-edit-user], [data-copy-user]");
    const it = b && itemOf(b);
    if (!it || it.k !== "user") return;
    if (b.dataset.copyUser !== undefined) { if (await writeClipboard(it.text)) toast("已复制"); else prompt("请手动复制", it.text); return; }
    if (beginEdit(it, { confirmReplace: true })) toast("已放回输入框：改好后按 Enter 发送");
  });
  const stop = () => post("interrupt").catch(fail);
  function renderDialog(d) {
    const box = $("#ldialog", el);
    if (!d) { box.innerHTML = ""; dialogShown = null; return; }
    if (dialogShown === d.id) return;
    dialogShown = d.id;
    let html = `<div class="dialog-box"><strong>${ansi(d.title || "问题")}</strong>`;
    if (d.markdown) html += `<div class="md">${md(d.markdown)}</div>`;
    else if (d.body?.length) html += `<pre style="margin:0;white-space:pre-wrap">${ansiLines(d.body)}</pre>`;
    if (d.question) html += `<div>${ansi(d.question)}</div>`;
    if (Array.isArray(d.options)) {
      html += '<div class="opts">';
      d.options.forEach((o, i) => {
        if (o.other) html += `<div class="actions"><input class="dlg-other" placeholder="其他：输入你自己的回答" style="flex:1"><button type="button" class="button small" data-other>发送</button></div>`;
        else if (d.multi) html += `<label class="opt"><input type="checkbox" value="${i}"> ${ansi(o.label)}${o.description ? `<div class="desc">${ansi(o.description)}</div>` : ""}</label>`;
        else html += `<button type="button" class="opt" data-i="${i}">${i + 1}. ${ansi(o.label)}${o.description ? `<div class="desc">${ansi(o.description)}</div>` : ""}</button>`;
      });
      html += `</div><div class="actions">${d.multi ? '<button type="button" class="button small" data-confirm>确认</button>' : ""}<button type="button" class="button secondary small" data-cancel>取消</button></div>`;
    } else html += '<div class="muted">这个问题只能在终端里回答。</div><div class="actions"><button type="button" class="button secondary small" data-cancel>取消</button></div>';
    box.innerHTML = `${html}</div>`;
  }
  $("#ldialog", el).addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || dialogShown == null) return;
    const checked = $$("#ldialog input[type=checkbox]:checked", el).map((x) => Number(x.value));
    let body = null;
    if (b.dataset.i !== undefined) body = { index: Number(b.dataset.i) };
    else if (b.dataset.confirm !== undefined) body = { indices: checked };
    else if (b.dataset.other !== undefined) { const text = $(".dlg-other", el)?.value.trim(); if (text) body = { text, indices: checked }; }
    else if (b.dataset.cancel !== undefined) body = { cancel: true };
    if (!body) return;
    try { await post("dialog", { id: dialogShown, ...body }); } catch (err) { fail(err); dialogShown = null; renderDialog(status.dialog); }
  });
  const wholes = wholeOutputs(log, async (id) => (await post("output", { id })).text, (id, text) => {
    full.set(id, text);
    const item = state.items.find((it) => it.id === id);
    if (item) render(item);
  });

  function savePlace() {
    if (!state.items.length) return;
    const top = scroller.getBoundingClientRect().top;
    const place = { atEnd: near(), procs: [] };
    for (const [key, box] of procs) {
      const at = box.dataset.user === "1" ? state.items.indexOf(key) : -1;
      if (at >= 0) place.procs.push({ at, fp: fingerprint(key), open: box.classList.contains("open") });
    }
    if (!place.atEnd) {
      for (let i = 0; i < state.items.length; i++) {
        const r = elements.get(state.items[i])?.firstElementChild?.getBoundingClientRect();
        if (!r || !r.height || r.bottom <= top) continue; // (in a folded 执行过程, or above the view)
        Object.assign(place, { at: i, fp: fingerprint(state.items[i]), offset: r.top - top });
        break;
      }
    }
    for (const key of [status.sessionId && `s:${status.sessionId}`, `p:${peerId}`]) if (key) places.set(key, place);
  }
  // once, when the conversation is first drawn
  function restorePlace() {
    if (placed) return;
    placed = true;
    const place = (status.sessionId && places.get(`s:${status.sessionId}`)) || places.get(`p:${peerId}`);
    if (!place) return;
    for (const p of place.procs) {
      const i = findItem(state.items, p.fp, p.at);
      const box = i >= 0 && procs.get(state.items[i]);
      if (box) { setProcOpen(box, p.open); box.dataset.user = "1"; }
    }
    if (place.atEnd || place.fp == null) { scroller.scrollTop = scroller.scrollHeight; return; }
    const i = findItem(state.items, place.fp, place.at);
    const node = i >= 0 && elements.get(state.items[i])?.firstElementChild;
    if (node) scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - place.offset;
  }

  function handle(msg) {
    if (msg.t === "snapshot") {
      state = hydrate(msg.items || []);
      renderAll();
      if (msg.status) setStatus(msg.status);
      restorePlace();
      if (pendingFirstSends.delete(peerId)) {
        if (status.dialog) toast("消息已保留为草稿：请先完成会话的提示，再发送");
        else c.submit(); // only once; the composer holds the draft on any unacknowledged send
      }
      findAsked();
      return;
    }
    if (msg.t === "status") { setStatus(msg.status); return; }
    if (msg.t === "batch") {
      const events = msg.events || [];
      const wasEmpty = !state.items.length;
      const { dirty, regroup } = applyBatch(state, events);
      if (!dirty.size) return;
      const stick = near(); // before mutating the DOM: don't pull someone reading older messages to the end
      if (wasEmpty) log.querySelector(".chat-empty")?.remove();
      for (const it of dirty) render(it);
      if (regroup) { layout(stick); syncInterrupted(); }
      const interrupted = regroup && events.some((ev) => ev.t === "output" && (ev.lines || []).some((l) => /Interrupted by user/.test(plain(l))));
      if (interrupted && Date.now() >= keptFor && !status.queue?.length) {
        pendingStopRestore = true;
        if (!(status.turn ?? status.busy)) maybeRestoreStopped();
      }
      if (stick) scroller.scrollTop = scroller.scrollHeight;
    }
  }
  const conn = $("#lconn", el);
  const es = new EventSource(`/api/live/${peerId}/events`);
  // shown only when the page has lost the session (connected is the normal state, not worth a word)
  es.onopen = () => { conn.hidden = true; };
  es.onmessage = (e) => { try { handle(JSON.parse(e.data)); } catch { /* skip */ } };
  es.onerror = () => { conn.textContent = es.readyState === EventSource.CLOSED ? "连接已断开，请刷新页面" : "正在重新连接…"; conn.hidden = false; };
  const tick = setInterval(renderStatus, 250);
  const unquote = quoteSelection(log, (text) => c.quote(text));
  wireForks(log, () => status.sessionId);
  wireCopies(log, () => state.items);
  // 执行 beside a command in an answer (markdown.js): sent as if it were typed in the message box
  log.classList.add("can-run");
  log.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-run]");
    if (!b || b.disabled) return;
    const text = b.dataset.run;
    const busy = Boolean(status.turn ?? status.busy);
    if (text.startsWith("/") && busy && !(status.rateWait && /^\/model(?:\s|$)/i.test(text))) { toast("会话正在工作：等它做完（或停止）再执行"); return; }
    if (/^\/(clear|reset|new|compact)(?:\s|$)/i.test(text) && !confirm(`在这个会话里执行 ${text}？`)) return;
    b.disabled = true;
    try {
      const r = await post("send", { text });
      if (r?.queued) toast("会话正忙：已排队，当前任务结束后处理");
      setTimeout(() => { scroller.scrollTop = scroller.scrollHeight; }, 50);
    } catch (err) { fail(err); } finally { b.disabled = false; }
  });
  wireProcToggle($("#lproc", el), log);
  const finder = findInConversation({ root: log, scroller, host: $(".chat-page", el), button: $("#lfind", el) });
  // opened from the sidebar's search by what was said in it: at the place the words are (once the conversation is
  // drawn; at once when it is this one)
  function findAsked() {
    const q = status.sessionId && takePendingFind(status.sessionId);
    if (q && !finder.show(q)) toast(`这里只显示最近的对话，里面没有「${q}」：它在更早的部分`);
  }
  const onFind = (e) => { if (e.detail?.sessionId && e.detail.sessionId === status.sessionId && state.items.length) findAsked(); };
  document.addEventListener("cp-find", onFind);
  view.cleanup = () => { try { savePlace(); } catch { /* (the place is not kept) */ } es.close(); clearInterval(tick); c.dispose(); document.removeEventListener("keydown", onQueueKey); wholes.disconnect(); unquote(); finder.dispose(); document.removeEventListener("cp-find", onFind); };
  if (!mobileLayout.matches) c.input.focus();
}

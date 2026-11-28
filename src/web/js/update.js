// Updates of claude-pro from npm, which the user starts from the version in the sidebar. While one runs, a card under
// the version shows how far it is: the step the console reports (see updateTaskView in api.js), a bar, and how long it
// has taken. npm says nothing of how much is left, so within a step the bar moves on its own, after how long the last
// install took and how many requests npm made for it; it never goes back, and stops short of the step's end until the
// next step is reported. The restart's end is seen from here: the console answers with the new version.

import { api, toast, fail, $ } from "./util.js";

let updateInfo, updateTimer, clickedVersion;
const updateButton = $("#brandUpdate");
const card = $("#updateCard");

// The steps, and the part of the bar each takes. `expect`: how long it usually takes (ms).
const STEPS_INSTALL = [
  { id: "prepare", label: "准备", from: 0, to: 6, expect: 3000 },
  { id: "install", label: "下载并安装", from: 6, to: 80, expect: 25000 },
  { id: "check", label: "检查新版能否启动", from: 80, to: 90, expect: 3000 },
  { id: "restart", label: "重启控制台", from: 90, to: 100, expect: 6000 },
];
const STEPS_LOAD = [
  { id: "check", label: "检查新版能否启动", from: 0, to: 40, expect: 3000 },
  { id: "restart", label: "重启控制台", from: 40, to: 100, expect: 6000 },
];
// (what an update of 0.24 asked of npm: a guess for a first update, before one was measured)
const DEFAULT_FETCHES = 35;
const LOST_MS = 60_000; // the console not back after this long: said, with what to do

// The update this page follows: {version, installs, stage, stageElapsed, elapsed, at (performance.now() of the report),
// fetched, detail, expect, waitingFor, state: 'running'|'done'|'failed', error, errorDetail, shown (percent), lostAt}
let prog = null;
let ticker = 0;

function follow(info) {
  const fresh = !prog || prog.state !== "running" || prog.version !== info.version;
  prog = {
    ...(fresh ? { shown: 0 } : prog),
    version: info.version, installs: info.installs !== false, stage: info.stage || (info.status === "updating" ? "install" : "check"),
    stageElapsed: info.stageElapsed || 0, elapsed: info.elapsed || 0, at: performance.now(),
    fetched: info.fetched || 0, detail: info.detail || "", expect: info.expect || null, waitingFor: info.waitingFor || [],
    state: "running", lostAt: 0,
  };
}

const eased = (t, total) => Math.min(0.95, 1 - Math.exp((-1.6 * t) / total)); // ~80% at `total`, then slower
const clock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

function percent() {
  if (prog.state === "done") return 100;
  const steps = prog.installs ? STEPS_INSTALL : STEPS_LOAD;
  const id = prog.stage === "wait" ? "check" : prog.stage;
  const step = steps.find((s) => s.id === id) || steps[0];
  if (prog.state === "failed") return prog.shown;
  const t = prog.stageElapsed + (performance.now() - prog.at);
  let frac = prog.stage === "wait" ? 0 : eased(t, step.id === "install" ? prog.expect?.ms || step.expect : step.expect);
  if (step.id === "install" && prog.fetched) frac = Math.max(frac, Math.min(0.95, prog.fetched / (prog.expect?.fetches || DEFAULT_FETCHES)));
  return Math.max(prog.shown, step.from + (step.to - step.from) * frac);
}

function stepText() {
  const steps = prog.installs ? STEPS_INSTALL : STEPS_LOAD;
  const id = prog.stage === "wait" ? "check" : prog.stage;
  const i = Math.max(0, steps.findIndex((s) => s.id === id));
  const head = `${i + 1}/${steps.length} ${steps[i].label}`;
  if (prog.stage === "wait") return `${i + 1}/${steps.length} 等待会话空闲：${prog.waitingFor.map((n) => `「${n}」`).join("、") || "…"}`;
  if (prog.stage === "restart" && prog.lostAt && performance.now() - prog.lostAt > LOST_MS) return `${head}：控制台还没有回来。可以在终端运行 claude-pro web 重新启动它`;
  return head;
}

// The card's parts are made once and then changed in place: a button keeps its focus, a screen reader hears the step.
function ensureCard() {
  if (card.firstChild) return;
  card.innerHTML = `<div class="uc-head"><span class="uc-title"></span><span class="uc-time" aria-hidden="true"></span><button type="button" class="icon-btn uc-close" title="关闭" aria-label="关闭">✕</button></div>
    <div class="uc-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="uc-fill"></div></div>
    <div class="uc-step" aria-live="polite"></div><div class="uc-detail"></div>
    <div class="uc-actions"><button type="button" class="button small" data-act="reload">刷新页面</button><button type="button" class="button small" data-act="retry">重试</button></div>`;
  $(".uc-close", card).addEventListener("click", () => { prog = null; renderCard(); });
  $('[data-act="reload"]', card).addEventListener("click", () => location.reload());
  $('[data-act="retry"]', card).addEventListener("click", () => { if (prog) startUpdate(prog.version); });
}

const setText = (sel, text) => { const el = $(sel, card); if (el.textContent !== text) el.textContent = text; };

function renderCard() {
  if (!prog) { card.classList.add("hidden"); card.replaceChildren(); clearInterval(ticker); ticker = 0; return; }
  ensureCard();
  card.classList.remove("hidden");
  const { state, version } = prog;
  card.classList.toggle("done", state === "done");
  card.classList.toggle("failed", state === "failed");
  const pct = percent();
  prog.shown = pct;
  $(".uc-fill", card).style.width = `${pct.toFixed(1)}%`;
  const bar = $(".uc-bar", card);
  bar.setAttribute("aria-valuenow", String(Math.round(pct)));
  bar.classList.toggle("working", state === "running");
  setText(".uc-title", state === "done" ? `已更新到 v${version}` : state === "failed" ? `更新到 v${version} 没有完成` : prog.installs ? `正在更新到 v${version}` : `正在加载 v${version}`);
  setText(".uc-time", state === "running" ? clock(prog.elapsed + (performance.now() - prog.at)) : "");
  setText(".uc-step", state === "done" ? "刷新页面就能用上新版界面" : state === "failed" ? prog.error : stepText());
  // the package npm is getting now; what npm said when it failed
  setText(".uc-detail", state === "failed" ? prog.errorDetail || "" : state === "running" && prog.stage === "install" && prog.detail ? `npm · ${prog.detail}` : "");
  $('[data-act="reload"]', card).classList.toggle("hidden", state !== "done");
  $('[data-act="retry"]', card).classList.toggle("hidden", !(state === "failed" && prog.canRetry));
  $(".uc-actions", card).classList.toggle("hidden", state === "running");
  $(".uc-close", card).classList.toggle("hidden", state === "running");
  if (state === "running" && !ticker) ticker = setInterval(renderCard, 250);
  if (state !== "running" && ticker) { clearInterval(ticker); ticker = 0; }
}

// Whether the card says the update is done and offers to load the page again (main.js then shows no note of its own).
export const updateCardShowsReload = () => prog?.state === "done" && card.offsetParent !== null;
const cardSeen = () => card.offsetParent !== null; // (not when the sidebar is hidden)

export function paintBrandUpdate(info) {
  updateInfo = info;
  if (info.runningVersion) $("#brandVersion").textContent = `v${info.runningVersion}`;
  const busy = info.status === "updating" || info.status === "restarting";
  const available = info.status === "available" || info.status === "installed";
  updateButton.classList.toggle("hidden", !available && !busy);
  updateButton.disabled = busy;
  updateButton.textContent = busy ? "…" : "↑";
  updateButton.title = busy ? (info.status === "updating" ? `正在安装 v${info.version}` : `等待加载 v${info.version}`) : available ? `${info.status === "installed" ? "加载" : "更新到"} v${info.version}` : "";
  updateButton.setAttribute("aria-label", updateButton.title);
  if (busy) follow(info);
  else if (prog?.state === "running") {
    if (info.runningVersion === prog.version) prog.state = "done";
    else if (info.error) Object.assign(prog, { state: "failed", error: info.error, errorDetail: info.errorDetail || "", canRetry: available && info.version === prog.version });
    else prog = null; // (another version came meanwhile: the button offers it)
  }
  renderCard();
  if (clickedVersion && !busy) {
    // (the card says it; a toast only when the sidebar, and so the card, is hidden)
    if (info.runningVersion === clickedVersion) { if (!cardSeen()) toast(`已更新到 v${info.runningVersion}，刷新网页可加载新版界面`); clickedVersion = null; }
    else if (info.error && available) { if (!cardSeen()) fail(new Error(info.error)); clickedVersion = null; }
    else if (info.status === "current" || info.status === "dev") clickedVersion = null;
  }
  scheduleUpdateCheck(busy ? 1000 : clickedVersion ? 2500 : info.status === "error" ? 60_000 : 15 * 60_000);
}

export function scheduleUpdateCheck(delay = 0) {
  clearTimeout(updateTimer);
  updateTimer = setTimeout(async () => {
    try { paintBrandUpdate(await api("/api/update")); }
    catch {
      // the console is away: while it restarts into the new version that is the last step
      if (prog?.state === "running") {
        if (prog.stage !== "restart") Object.assign(prog, { stage: "restart", stageElapsed: 0, at: performance.now() });
        prog.lostAt ||= performance.now();
        renderCard();
      }
      scheduleUpdateCheck(prog?.state === "running" ? 1000 : clickedVersion ? 2500 : 60_000);
    }
  }, delay);
}

async function startUpdate(version) {
  clearTimeout(updateTimer);
  updateButton.disabled = true;
  try {
    clickedVersion = version;
    paintBrandUpdate(await api("/api/update", { method: "POST", body: { version } }));
  } catch (e) {
    clickedVersion = null;
    paintBrandUpdate(updateInfo);
    fail(e);
  }
}

updateButton.addEventListener("click", () => {
  if (!updateInfo || updateButton.disabled) return;
  const { status, version } = updateInfo;
  const promptText = status === "installed" ? `加载已安装的 v${version}？控制台会在会话空闲后重启。` : `在运行 claude-pro 的电脑上安装 v${version}？只会在会话空闲时开始。`;
  if (!confirm(promptText)) return;
  startUpdate(version);
});

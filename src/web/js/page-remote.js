// 远程访问 of this console. Paired computers are a separate feature (我的电脑).

import { esc, api, toast, fail, fmtTime, ago, $ } from "./util.js";
import { modal } from "./dialogs.js";
import { view, page } from "./view.js";

const post = (path, body) => api(path, { method: "POST", body });
const device = (ua) => { const s = String(ua || ""); return /iPhone|iPad/.test(s) ? "iPhone / iPad" : /Android/.test(s) ? "Android" : /Windows/.test(s) ? "Windows" : /Mac OS/.test(s) ? "Mac" : s.slice(0, 40) || "未知设备"; };

export async function remotePage() {
  const el = page('<h1>远程访问</h1><p class="sub">用手机或别的电脑打开这台电脑的控制台。访问地址由独立中继提供；登录密码由这台电脑校验。</p><div id="body"><div class="empty">正在加载…</div></div>');
  let v;
  try { v = await api("/api/remote"); } catch (e) { $("#body", el).textContent = `加载失败：${e.message}`; return; }
  if (!el.isConnected) return;
  $("#body", el).innerHTML = `
    <div class="panel panel-pad"><div id="rState"></div>
      <p class="muted" style="font-size:12.5px;margin:12px 0 0">开启后控制台常驻后台；电脑休眠或关机时打不开。想在开机登录后马上连上，可以打开「开机自动启动」。</p></div>
    <div class="section-head"><h2>独立中继</h2></div><div class="panel panel-pad" id="rRelay"></div>
    <div class="section-head"><h2>开机自动启动</h2></div><div class="panel panel-pad" id="rAuto"><span class="muted">正在读取…</span></div>
    <div class="section-head"><div><h2>密码</h2><p id="rPwHint"></p></div></div>
    <form class="panel panel-pad actions" id="rPwForm"><input type="password" id="rPw1" placeholder="新密码" autocomplete="new-password" style="flex:1;min-width:180px"><input type="password" id="rPw2" placeholder="再输一次" autocomplete="new-password" style="flex:1;min-width:180px"><button class="button" type="submit">保存密码</button></form>
    <div id="rAudit"></div>`;

  let prefix = null, handleSeq = 0, viewSeq = 0;
  function draw() {
    const t = v.tunnel || {};
    const state = !v.enabled ? ["off", "已关闭"] : t.status === "online" ? ["ok", "已连接"] : t.status === "error" ? ["off", "未连接"] : ["warn", "正在连接"];
    const canEnable = v.hasPassword && v.relayConfigured && Boolean(prefix?.handle);
    $("#rState", el).innerHTML = `<div class="actions" style="justify-content:space-between"><div><span class="pill ${state[0]}">${state[1]}</span>
      ${v.enabled && v.relayConfigured && t.status === "online" && t.host ? ` <a href="https://${esc(t.host)}" target="_blank" rel="noopener noreferrer" class="mono">https://${esc(t.host)}</a>` : ""}</div>
      <button class="button ${v.enabled ? "danger" : ""}" id="rToggle" ${v.enabled || canEnable ? "" : "disabled"}>${v.enabled ? "关闭远程访问" : "开启远程访问"}</button></div>
      ${t.error ? `<p class="modal-error">${esc(t.error)}</p>` : !v.enabled && !canEnable ? '<p class="muted">开启前，需要验证独立中继并设置密码。</p>' : ""}`;
    $("#rToggle", el).onclick = async (e) => {
      const on = !v.enabled;
      if (!on && !confirm("关闭远程访问？外网将无法打开这台电脑的控制台。")) return;
      const b = e.currentTarget; b.disabled = true;
      try {
        if (on) {
          const h = await api("/api/remote/handle"); // a terminal might have switched credentials since this page opened
          if (h.handle !== prefix?.handle || h.domain !== prefix?.domain) { prefix = h; draw(); return toast("已分配的地址发生变化，请核对后再开启", "error"); }
        }
        apply(await post("/api/remote", { enabled: on })); toast(on ? "已开启，正在连接独立中继" : "远程访问已关闭");
      } catch (err) { b.disabled = false; fail(err); }
    };
    $("#rRelay", el).innerHTML = `<div class="actions" style="justify-content:space-between"><strong>${v.relayConfigured ? "已配置独立中继" : "需要配置独立中继"}</strong>
      ${v.canConfigureRelay ? `<button class="button secondary" id="rSetup">${v.relayConfigured ? "更换中继 / 令牌" : "配置独立中继"}</button>` : ""}</div>
      ${v.relayUrl ? `<p>控制地址：<span class="mono">${esc(v.relayUrl)}</span></p>` : ""}
      ${prefix?.handle ? `<div class="actions"><span>已分配地址：<span class="mono">${esc(prefix.handle)}.${esc(prefix.domain)}</span></span>
        ${prefix.canRename && v.canConfigureRelay ? '<button class="button small secondary" id="rRename">修改前缀</button>' : ""}</div>` :
        prefix?.error ? `<p class="modal-error">读不到域名前缀：${esc(prefix.error)} <button class="button small secondary" id="rRetry">重试</button></p>` : v.relayConfigured ? '<p class="muted">正在读取已分配的域名前缀…</p>' : ""}
      <p class="muted">${v.canConfigureRelay ? "向你信任的运营方获取中继控制地址和专用令牌。这与模型供应商及电脑配对无关。" : "中继地址、令牌及域名前缀只能在本机控制台修改。"}</p>`;
    $("#rSetup", el)?.addEventListener("click", () => setupDialog(v, changedPrefix));
    $("#rRename", el)?.addEventListener("click", () => renameDialog(prefix, changedPrefix));
    $("#rRetry", el)?.addEventListener("click", loadPrefix);
    $("#rPwHint", el).textContent = v.hasPassword ? "已设置。改密码会让所有已登录的设备退出。" : `还没有设置：开启前先设一个（至少 ${v.minPassword} 位）。`;
    $("#rAudit", el).innerHTML = `<div class="section-head"><div><h2>已登录的设备</h2><p>${v.sessions.length} 台</p></div>${v.sessions.length ? '<button class="button danger small" id="rLogoutAll">全部退出</button>' : ""}</div>
      <div class="panel">${v.sessions.length ? `<table class="list"><tbody>${v.sessions.map((s) => `<tr><td>${esc(device(s.ua))}</td><td class="mono">${esc(s.ip || "")}</td><td>最近 ${esc(ago(s.lastSeen))}</td><td class="num muted">${s.remember ? "记住 30 天" : "1 天"}</td></tr>`).join("")}</tbody></table>` : '<div class="empty">没有</div>'}</div>
      <div class="section-head"><h2>最近的登录</h2></div>
      <div class="panel">${v.logins.length ? `<table class="list"><tbody>${v.logins.map((l) => `<tr><td>${l.ok ? '<span class="pill ok">成功</span>' : '<span class="pill off">密码错误</span>'}</td><td>${esc(device(l.ua))}</td><td class="mono">${esc(l.ip || "")}</td><td class="num">${esc(fmtTime(l.at))}</td></tr>`).join("")}</tbody></table>` : '<div class="empty">还没有人登录过</div>'}</div>`;
    $("#rLogoutAll", el)?.addEventListener("click", async () => {
      if (!confirm("让所有已登录的设备退出？")) return;
      try { apply(await post("/api/remote", { logoutAll: true })); toast("所有设备都已退出"); } catch (e) { fail(e); }
    });
  }
  async function loadPrefix() {
    const seq = ++handleSeq;
    const h = await api("/api/remote/handle").catch((e) => ({ error: e.message }));
    if (seq === handleSeq && el.isConnected) { prefix = h; draw(); }
  }
  function apply(next) {
    ++viewSeq; // a poll started before a local change must not put the old view back
    if (!el.isConnected || JSON.stringify(v) === JSON.stringify(next)) return;
    const reread = v.relayConfigured !== next.relayConfigured || v.relayUrl !== next.relayUrl ||
      (next.tunnel?.host && next.tunnel.host !== v.tunnel?.host && next.tunnel.host !== `${prefix?.handle}.${prefix?.domain}`);
    v = next;
    if (reread) { ++handleSeq; prefix = null; if (v.relayConfigured) loadPrefix(); }
    draw();
  }
  async function refresh() {
    const seq = ++viewSeq;
    const next = await api("/api/remote");
    if (seq === viewSeq) apply(next);
  }
  async function changedPrefix(h) {
    if (!el.isConnected) return;
    await refresh();
    if (el.isConnected) { ++handleSeq; prefix = h; draw(); }
  }
  $("#rPwForm", el).addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget, pw = $("#rPw1", el).value;
    if (pw.length < v.minPassword) return toast(`密码至少 ${v.minPassword} 位`, "error");
    if (pw !== $("#rPw2", el).value) return toast("两次输入不一样", "error");
    try { apply(await post("/api/remote", { password: pw })); form.reset(); toast("密码已保存，所有已登录的设备都已退出"); } catch (err) { fail(err); }
  });
  draw();
  showAutostart(el);
  if (v.relayConfigured) loadPrefix(); // never wait on the relay to show local management controls
  const timer = setInterval(() => refresh().catch(() => {}), 3000);
  view.cleanup = () => clearInterval(timer);
}

function setupDialog(v, done) {
  const m = modal({
    title: "配置独立中继", sub: "中继会转发登录和控制台流量。请核对运营方提供的地址，只信任你认可的运营方。",
    body: `<form id="rRelayForm" autocomplete="off"><label class="field">中继控制地址<small>HTTPS 源地址，不含路径、账号或查询参数。开发时仅回环 IP 可以用 HTTP。</small><input type="url" required id="rRelayUrl" spellcheck="false" placeholder="https://remote.market3.fun" value="${esc(v.relayUrl || "")}"></label>
      <label class="field">专用中继令牌<small>粘贴该中继签发的令牌，不是模型 API Key。已保存的令牌不会回显或自动填入。</small><input type="password" required id="rRelayToken" autocomplete="off" spellcheck="false" pattern="cpr_[A-Za-z0-9_\\-]{43}" placeholder="cpr_…"></label></form>
      <p class="muted">地址与令牌会一起验证、一起保存。换地址必须使用新中继的令牌。${v.relayConfigured ? "换令牌也可能改变访问域名和选机列表，不会清除已有登录。不再信任旧中继时，请先关闭访问并修改密码。" : ""}${v.enabled ? "远程访问已开启，验证成功后这台电脑会接入该中继。" : "保存配置不会开启远程访问。"}</p>`,
    foot: '<span class="modal-error"></span><button class="button secondary" data-close>取消</button><button type="submit" form="rRelayForm" class="button" id="rSaveRelay">信任此中继，验证并保存</button>',
  });
  $("#rRelayUrl", m.el).focus();
  $("#rRelayForm", m.el).onsubmit = async (e) => {
    e.preventDefault();
    const url = $("#rRelayUrl", m.el).value.trim(), secret = $("#rRelayToken", m.el), b = $("#rSaveRelay", m.el), err = $(".modal-error", m.el);
    if (b.disabled) return;
    if (v.relayUrl && url.replace(/\/$/, "") !== v.relayUrl && !confirm("更换控制地址会改变你信任的运营方。确认这是新中继签发的专用令牌？")) return;
    b.disabled = true; err.textContent = "正在验证…";
    try {
      // Do not resend this secret body even on a same-origin 307/308. It is never kept in browser storage.
      const pending = fetch("/api/remote/relay", { method: "POST", credentials: "same-origin", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, token: secret.value }) });
      secret.value = "";
      const res = await pending, result = await res.json().catch(() => null);
      if (!res.ok || !result) throw new Error(result?.error || "配置独立中继失败");
      m.close(); toast("独立中继已验证并保存"); await done(result);
    } catch (ex) { err.textContent = ex.message; b.disabled = false; }
  };
}

function renameDialog(h, done) {
  const m = modal({
    title: "修改域名前缀", sub: `当前地址：${h.handle}.${h.domain}。修改后旧地址将失效，同一令牌下的电脑都会使用新地址。`,
    body: `<form id="rRenameForm"><label class="field">新前缀<small>3–20 个小写字母、数字或 -，字母开头、不以 - 结尾。</small><span class="prefix-row"><input id="rNewHandle" class="mono" required maxlength="20" autocomplete="off" spellcheck="false" value="${esc(h.handle)}"><span class="mono muted">.${esc(h.domain)}</span></span></label></form>`,
    foot: '<span class="modal-error"></span><button class="button secondary" data-close>取消</button><button type="submit" form="rRenameForm" class="button">保存</button>',
  });
  const input = $("#rNewHandle", m.el);
  input.focus(); input.select();
  $("#rRenameForm", m.el).onsubmit = async (e) => {
    e.preventDefault();
    const handle = input.value.trim().toLowerCase();
    if (handle === h.handle) return m.close();
    const b = $("[type=submit]", m.el); b.disabled = true;
    try { const next = await post("/api/remote/handle", { handle }); m.close(); toast("域名前缀已更新"); await done(next); }
    catch (ex) { $(".modal-error", m.el).textContent = ex.message; b.disabled = false; }
  };
}

function showAutostart(el) {
  const box = $("#rAuto", el);
  const draw = (a) => {
    const head = '<div class="auto-head"><div class="muted">登录系统后在后台启动控制台（和运行 <span class="mono">claude-pro web -d</span> 一样），一直运行到关机或执行 <span class="mono">claude-pro web stop</span>。</div>';
    if (!a.supported) {
      box.innerHTML = `${head}</div><p class="muted">这台电脑没有图形桌面。要开机启动，把下面这行加进 <code>crontab -e</code>：</p><pre class="auto-cmd">${esc(a.hint)}</pre>`;
      return;
    }
    const how = { windows: "「启动」文件夹里的快捷方式", macos: "LaunchAgent", linux: "桌面的自启动项" }[a.kind] || "";
    box.innerHTML = `${head}<label class="switch"><input type="checkbox" id="rAutoOn" role="switch"${a.enabled ? " checked" : ""}><span class="switch-track" aria-hidden="true"></span><span class="sr-only">开机自动启动</span></label></div>${a.enabled ? `<div class="muted" style="font-size:12px;margin-top:10px">${esc(how)}：<span class="mono">${esc(a.file)}</span></div>` : ""}`;
    $("#rAutoOn", box).onchange = async (e) => {
      const cb = e.currentTarget, on = cb.checked; cb.disabled = true;
      try { draw(await post("/api/autostart", { enabled: on })); toast(on ? "已设置开机自动启动" : "已取消开机自动启动"); }
      catch (err) { cb.checked = !on; cb.disabled = false; fail(err); }
    };
  };
  api("/api/autostart").then(draw).catch((e) => { box.textContent = `读不到开机启动设置：${e.message}`; });
}

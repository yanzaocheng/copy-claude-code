// 提示词: add, edit, delete, and select which system prompt the main agent uses.

import { esc, api, toast, fail, writeClipboard, $, $$ } from "./util.js";
import { modal } from "./dialogs.js";
import { page } from "./router.js";
import { projectsSelect } from "./page-settings.js";

const SCOPE_LABELS = { user: "用户（所有项目）", project: "项目（随仓库提交）", local: "项目本地（不提交）" };
const SCOPE_PILLS = { user: "用户", project: "项目", local: "本地" };

export async function promptsPage() {
  const project = sessionStorage.getItem("promptsProject") || "";
  const el = page(`<h1>提示词</h1><p class="sub">添加多份主 Agent 系统提示词，随时选择要用哪一份；也可以在新会话或对话左下角为单个会话切换</p>
      <div class="toolbar"><span class="muted" style="font-size:13px">项目：</span>${await projectsSelect("proj", project)}<input type="search" id="q" placeholder="搜索提示词名称或内容…"><button type="button" class="button small" id="addPrompt">+ 添加提示词</button></div>
      <div id="body"><div class="empty">正在加载…</div></div>`);
  $("#proj", el).addEventListener("change", (e) => { sessionStorage.setItem("promptsProject", e.target.value); promptsPage(); });
  let data;
  try { data = await api(`/api/prompts${project ? `?project=${encodeURIComponent(project)}` : ""}`); }
  catch (e) { $("#body", el).innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; return; }
  if (!el.isConnected) return;

  const activeId = data.active?.id || "default";
  const items = data.items || [];
  const selectScope = data.project ? "local" : "user";
  const defaultActive = activeId === "default";

  const presetCard = (it) => {
    const isOn = activeId === it.id;
    const modeLabel = it.mode === "append" ? "追加到默认后" : "替换内置";
    const preview = it.text.replace(/\s+/g, " ").slice(0, 220);
    const search = `${it.name} ${it.text} ${modeLabel}`.toLowerCase();
    return `<div class="prompt-card${isOn ? " active" : ""}" data-id="${esc(it.id)}" data-scope="${esc(it.scope)}" data-search="${esc(search)}">
        <div class="prompt-card-head">
          <div class="prompt-card-title">
            <strong>${esc(it.name)}</strong>
            ${isOn ? '<span class="pill accent">当前使用</span>' : ""}
            <span class="pill">${modeLabel}</span>
            <span class="pill${it.scope === "project" ? " ok" : ""}">${SCOPE_PILLS[it.scope] || esc(it.scope)}</span>
            <span class="faint" style="font-size:12px">${it.text.length} 字</span>
          </div>
          <div class="prompt-card-acts">
            ${isOn ? "" : '<button type="button" class="button small" data-use>使用这份</button>'}
            <button type="button" class="button secondary small" data-edit>编辑</button>
            <button type="button" class="button secondary small" data-dup>复制一份</button>
            <button type="button" class="button danger small" data-del>删除</button>
          </div>
        </div>
        <div class="prompt-preview" title="${esc(it.file)}">${esc(preview)}${it.text.length > 220 ? "…" : ""}</div>
      </div>`;
  };

  $("#body", el).innerHTML = `
      <div class="section-head"><div><h2>内置默认</h2><p>claude-pro 自带的系统提示词；所有自定义「替换」模式仍会自动保留环境信息、CLAUDE.md、自动记忆和 MCP 说明</p></div></div>
      <div class="panel">
        <div class="prompt-card${defaultActive ? " active" : ""}" data-id="default" data-search="内置默认 default 默认提示词">
          <div class="prompt-card-head">
            <div class="prompt-card-title">
              <strong>内置默认提示词</strong>
              ${defaultActive ? '<span class="pill accent">当前使用</span>' : ""}
              <span class="pill">内置</span>
              <span class="faint" style="font-size:12px">${data.defaultText.length} 字</span>
            </div>
            <div class="prompt-card-acts">
              ${defaultActive ? "" : '<button type="button" class="button small" data-use-default>使用默认</button>'}
              <button type="button" class="button secondary small" id="viewDefault">查看全文</button>
              <button type="button" class="button secondary small" id="newFromDefault">以此为模板新建</button>
            </div>
          </div>
        </div>
      </div>
      <div class="section-head"><div><h2>我的提示词<span class="card-count" style="margin-left:8px;vertical-align:2px">${items.length}</span></h2><p>${data.project ? `当前同时显示用户级和项目（${esc(data.project)}）的提示词；切换「使用这份」会保存到项目本地设置` : "所有项目都可以使用这些提示词"}</p></div></div>
      <div class="panel">${items.length ? items.map(presetCard).join("") : '<div class="empty">还没有添加提示词。点右上角「+ 添加提示词」新建一份，之后可以随时切换使用。</div>'}</div>
      <p class="faint" style="font-size:12px;margin-top:12px">提示词目录：${Object.entries(data.dirs || {}).map(([k, d]) => `${esc(SCOPE_LABELS[k])} <span class="mono">${esc(d)}</span>`).join(" · ")}</p>`;

  $("#addPrompt", el).addEventListener("click", () => openPromptEditor(data, project, { onSaved: promptsPage }));
  $("#viewDefault", el)?.addEventListener("click", () => viewDefaultModal(data, project, promptsPage));
  $("#newFromDefault", el)?.addEventListener("click", () => openPromptEditor(data, project, {
    initial: { name: "", mode: "replace", text: data.defaultText, scope: data.project ? "project" : "user" },
    onSaved: promptsPage,
  }));
  $("#q", el).addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    $$(".prompt-card", el).forEach((n) => n.classList.toggle("hidden", Boolean(q) && !n.dataset.search.includes(q)));
  });

  $("#body", el).addEventListener("click", async (e) => {
    if (e.target.closest("[data-use-default]")) {
      try {
        const r = await api("/api/prompts/select", { method: "POST", body: { id: "default", scope: selectScope, project, applyRunning: true } });
        toast(r.applied ? `已切换为内置默认提示词（已同步到 ${r.applied} 个运行中的会话）` : "已切换为内置默认提示词");
        promptsPage();
      } catch (err) { fail(err); }
      return;
    }
    const card = e.target.closest(".prompt-card[data-id]");
    if (!card || card.dataset.id === "default") return;
    const item = items.find((x) => x.id === card.dataset.id && x.scope === card.dataset.scope) || items.find((x) => x.id === card.dataset.id);
    if (!item) return;
    if (e.target.closest("[data-use]")) {
      try {
        const r = await api("/api/prompts/select", { method: "POST", body: { id: item.id, scope: selectScope, project, applyRunning: true } });
        toast(r.applied ? `已切换为「${item.name}」（已同步到 ${r.applied} 个运行中的会话）` : `已切换为「${item.name}」`);
        promptsPage();
      } catch (err) { fail(err); }
    } else if (e.target.closest("[data-edit]")) {
      openPromptEditor(data, project, { item, onSaved: promptsPage });
    } else if (e.target.closest("[data-dup]")) {
      openPromptEditor(data, project, {
        initial: { name: `${item.name}（副本）`, mode: item.mode, text: item.text, scope: item.scope },
        onSaved: promptsPage,
      });
    } else if (e.target.closest("[data-del]")) {
      if (!confirm(`删除提示词「${item.name}」？删除后无法恢复。`)) return;
      try {
        const q = new URLSearchParams({ scope: item.scope, ...(project ? { project } : {}), applyRunning: "1" });
        const r = await api(`/api/prompts/${encodeURIComponent(item.id)}?${q}`, { method: "DELETE" });
        toast(r.applied ? `已删除「${item.name}」（已同步到 ${r.applied} 个运行中的会话）` : `已删除「${item.name}」`);
        promptsPage();
      } catch (err) { fail(err); }
    }
  });
}

export function openPromptEditor(data, project, { item = null, initial = null, onSaved = () => {} } = {}) {
  const isNew = !item;
  const src = item || initial || { name: "", mode: "append", text: "", scope: "user" };
  const hasProject = Boolean(data.project);
  const m = modal({
    title: isNew ? "添加提示词" : `编辑提示词：${item.name}`,
    sub: item?.file || (hasProject ? "可保存到用户级或当前项目" : data.dirs?.user || ""),
    big: true,
    body: `<div class="prompt-editor">
        <div class="prompt-bar">
          <label class="prompt-field prompt-name-field"><span>名称</span><input id="pName" value="${esc(src.name || "")}" placeholder="如：直接部署上线、代码审查模式…" maxlength="80"></label>
          ${hasProject && isNew ? `<label class="prompt-field"><span>保存位置</span><select id="pScope"><option value="user"${src.scope === "user" ? " selected" : ""}>用户（所有项目）</option><option value="project"${src.scope === "project" ? " selected" : ""}>项目（随仓库保存）</option></select></label>` : ""}
          <label class="prompt-field"><span>方式</span><select id="pMode"><option value="append"${src.mode === "append" ? " selected" : ""}>追加到默认提示词后</option><option value="replace"${src.mode === "replace" ? " selected" : ""}>替换内置主提示词</option></select></label>
          <button type="button" class="button secondary small" id="pFillDefault" title="把内置默认提示词填入编辑框">填入默认提示词</button>
          <span class="prompt-meta" id="pMeta"></span>
        </div>
        <div class="prompt-hint" id="pHint"></div>
        <textarea class="editor" id="pText" spellcheck="false">${esc(src.text || "")}</textarea>
      </div>`,
    foot: `${isNew ? '<label class="prompt-apply"><input type="checkbox" id="pActivate" checked> 保存后立即使用</label>' : ""}<label class="prompt-apply"><input type="checkbox" id="pApply" checked> 同步到运行中的会话</label><span class="modal-error"></span><button type="button" class="button secondary" data-close>取消</button><button type="button" class="button" id="pSave">保存</button>`,
  });
  const nameInput = $("#pName", m.el);
  const scopeSel = $("#pScope", m.el);
  const modeSel = $("#pMode", m.el);
  const hint = $("#pHint", m.el);
  const meta = $("#pMeta", m.el);
  const area = $("#pText", m.el);
  const HINTS = {
    append: "保留内置默认提示词（继续随版本更新），把你写的指令追加到后面。",
    replace: "用下面的内容替换内置主提示词；环境信息、CLAUDE.md、自动记忆和 MCP 说明仍会自动保留。",
  };
  const updateMeta = () => {
    const t = area.value;
    meta.textContent = `${t.length} 字 · ${t ? t.split(/\r?\n/).length : 0} 行`;
  };
  const updateHint = () => {
    hint.textContent = HINTS[modeSel.value] || "";
    area.placeholder = modeSel.value === "append"
      ? "输入要追加的规则或偏好（例如：回复简洁、验证通过后直接部署、优先用某框架…）"
      : "输入完整的主 Agent 系统提示词（也可以点上方「填入默认提示词」在默认基础上改）";
  };
  updateHint();
  updateMeta();
  modeSel.addEventListener("change", () => {
    if (modeSel.value === "replace" && !area.value.trim()) {
      area.value = data.defaultText;
      updateMeta();
    }
    updateHint();
  });
  area.addEventListener("input", updateMeta);
  $("#pFillDefault", m.el).addEventListener("click", () => {
    if (area.value.trim() && area.value !== data.defaultText && !confirm("用内置默认提示词替换当前编辑框里的内容？")) return;
    area.value = data.defaultText;
    modeSel.value = "replace";
    updateHint();
    updateMeta();
    area.focus();
  });
  const save = async () => {
    $(".modal-error", m.el).textContent = "";
    const name = nameInput.value.trim();
    if (!name) { $(".modal-error", m.el).textContent = "请填写提示词名称"; nameInput.focus(); return; }
    if (!area.value.trim()) { $(".modal-error", m.el).textContent = "请填写提示词内容"; area.focus(); return; }
    try {
      const scope = item ? item.scope : (scopeSel?.value || "user");
      const activate = Boolean($("#pActivate", m.el)?.checked);
      const applyRunning = $("#pApply", m.el).checked;
      const r = await api("/api/prompts", {
        method: "POST",
        body: {
          ...(item ? { id: item.id } : {}),
          name, scope, project, mode: modeSel.value, text: area.value,
          activate, activateScope: data.project ? "local" : "user", applyRunning,
        },
      });
      const note = r.applied ? `（已同步到 ${r.applied} 个运行中的会话）` : "";
      toast(`${isNew ? (activate ? `已添加并启用「${name}」` : `已添加「${name}」`) : `已保存「${name}」`}${note}`);
      m.close();
      onSaved();
    } catch (e) { $(".modal-error", m.el).textContent = e.message; }
  };
  area.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
    if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); document.execCommand("insertText", false, "  "); }
  });
  $("#pSave", m.el).addEventListener("click", save);
  (isNew ? nameInput : area).focus();
}

export function viewDefaultModal(data, project, onSaved = () => {}) {
  const m = modal({
    title: "内置默认系统提示词",
    sub: "主 Agent 默认使用的核心提示词（环境信息、CLAUDE.md、自动记忆和 MCP 说明会在运行时自动附带）",
    big: true,
    body: `<textarea class="editor" readonly spellcheck="false">${esc(data.defaultText)}</textarea>`,
    foot: `<button type="button" class="button secondary" id="pCopyDefault">复制</button><button type="button" class="button" id="pCloneDefault">以此为模板新建</button><button type="button" class="button secondary" data-close>关闭</button>`,
  });
  $("#pCopyDefault", m.el).addEventListener("click", async () => {
    if (await writeClipboard(data.defaultText)) toast("已复制默认提示词");
    else prompt("请手动复制", data.defaultText);
  });
  $("#pCloneDefault", m.el).addEventListener("click", () => {
    m.close();
    openPromptEditor(data, project, {
      initial: { name: "", mode: "replace", text: data.defaultText, scope: data.project ? "project" : "user" },
      onSaved,
    });
  });
}

// This dialog only controls native notifications on the machine running Sev.
// No browser notification permission, subscription, local history or tab coordination.
import { $, api } from "./util.js";
import { modal } from "./dialogs.js";

export function initNotifications() {
  const bell = $("#taskBell");
  bell.addEventListener("click", async () => {
    const { el } = modal({
      title: "桌面通知",
      body: `<label class="row"><input type="checkbox" data-enabled disabled>任务结束时发送系统桌面通知</label>
        <p class="muted">通知显示在运行 Sev 的电脑上。无需浏览器权限，关闭网页后仍有效。只显示项目名和状态，不展示对话正文。</p>
        <div role="status" class="muted"></div>`,
      foot: '<button type="button" class="button secondary" data-test disabled>测试桌面通知</button><button type="button" class="button" data-close>完成</button>',
      onClose: () => bell.focus({ preventScroll: true }),
    });
    const enabled = $("[data-enabled]", el);
    const test = $("[data-test]", el);
    const status = $("[role=status]", el);
    const key = "desktopNotifications";
    try {
      const settings = await api("/api/settings");
      const option = settings.entries.find((entry) => entry.key === key);
      if (!option) throw new Error("请更新本机 Sev 后再设置桌面通知。");
      enabled.checked = option.value === "on";
      enabled.disabled = false;
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
      test.disabled = !local;
      if (!local) status.textContent = "请在运行 Sev 的电脑上测试通知。";
    } catch (e) { status.textContent = e.message; return; }
    enabled.onchange = async () => {
      enabled.disabled = true;
      try {
        await api("/api/settings", { method: "POST", body: { scope: "user", key, value: enabled.checked ? "on" : "off" } });
        status.textContent = enabled.checked ? "已开启桌面通知" : "已关闭桌面通知";
      } catch (e) { enabled.checked = !enabled.checked; status.textContent = e.message; }
      finally { enabled.disabled = false; }
    };
    test.onclick = async () => {
      test.disabled = true;
      status.textContent = "正在发送…";
      try {
        await api("/api/notifications/test", { method: "POST", body: {} });
        status.textContent = "已提交给系统。如果没有弹出，请检查系统通知设置和勿扰模式。";
      } catch (e) { status.textContent = e.message; }
      finally { setTimeout(() => { test.disabled = false; }, 3000); }
    };
  });
}

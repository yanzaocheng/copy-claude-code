// Routing by the address's #fragment, and the view on screen (what it leaves behind when another opens).

import { main, $$, $ } from "./util.js";
import { view, app } from "./view.js";
import { overview } from "./page-overview.js";
import { sessions, sessionView } from "./page-sessions.js";
import { markActive } from "./workspace.js";
import { newView } from "./page-new.js";
import { liveView } from "./page-live.js";
import { remotePage } from "./page-remote.js";
import { devicesPage } from "./page-devices.js";
import { providers } from "./page-providers.js";
import { settings } from "./page-settings.js";
import { promptsPage } from "./page-prompts.js";
import { memory } from "./page-memory.js";
import { extensions } from "./page-extensions.js";
import { usage } from "./page-usage.js";
import { setDockWorkspace } from "./dock.js";

export function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("?")[0].split("/").map(decodeURIComponent); // (?tab=… is the view's own)
  const name = parts[0] || "new";
  $$("#nav a, .side-new").forEach((a) => a.classList.toggle("active", a.dataset.nav === name));
  $("#sideMe").classList.toggle("active", $$("#nav a").some((a) => a.dataset.nav === name)); // a page of its menu
  app.showUserMenu(false);
  markActive();
  $("#tip")?.classList.add("hidden");
  view.closeMenu?.();
  if (view.cleanup) { try { view.cleanup(); } catch { /* ignore */ } view.cleanup = null; }
  main.scrollTop = 0;
  app.setDrawer(false);
  // (the conversation views say their workspace themselves, once they know it; the other pages have none)
  if (!/^(new|live|session)$/.test(name)) setDockWorkspace(null);
  const views = { new: newView, remote: remotePage, devices: devicesPage, overview, sessions, session: () => sessionView(parts[1], parts[2]), live: () => (parts[1] ? liveView(parts[1]) : newView()), providers, settings, prompts: promptsPage, memory, extensions, usage };
  (views[name] || newView)();
}
app.route = route;

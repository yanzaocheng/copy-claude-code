// Shared view shell primitives with no page/router dependencies, keeping the frontend import graph acyclic.

import { main, $ } from "./util.js";

// What the current view leaves behind (timers, streams), and how to close an open menu.
export const view = { cleanup: null, closeMenu: null };

export const mobileLayout = matchMedia("(max-width: 860px)");

// mode: true = full width, "chat" = the conversation layout (full height, its own scrolling)
export const page = (html, mode = false) => {
  main.innerHTML = `<div class="page${mode === "chat" ? " chat" : mode ? " wide" : ""}">${html}</div>`;
  return $(".page", main);
};

// Late-bound app shell hooks registered once at startup by router.js, main.js, page-new.js and page-devices.js.
export const app = {
  route: () => {},
  showUserMenu: () => {},
  setDrawer: () => {},
  drawAuthRequests: () => {},
  browseProjectDirectories: () => {},
  startSession: async () => {},
};

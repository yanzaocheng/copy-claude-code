// The transcript model of a live session, the one copy of it: the session (src/live.js, through src/remote.js) and
// the page (transcript.js) both reduce its events with it. Self-contained: no imports, no browser or Node APIs.
//
// state = {items, open, tools}: `open` is the text or thinking item being streamed, `tools` the running tool items by
// id. applyEvent returns the item the event changed (null when none).

export function applyEvent(state, ev) {
  const items = state.items;
  const push = (item) => { items.push(item); return item; };
  switch (ev.t) {
    case "user": return push({ k: "user", text: ev.text });
    case "image": return push({ k: "image", n: ev.n });
    case "output": {
      const last = items[items.length - 1];
      if (last && last.k === "output") { last.lines.push(...(ev.lines || [])); return last; }
      return push({ k: "output", lines: (ev.lines || []).slice() });
    }
    case "start":
      if (state.open) state.open.open = false;
      state.open = push({ k: ev.kind === "thinking" ? "thinking" : "text", text: "", open: true });
      return state.open;
    case "delta":
      if (!state.open) state.open = push({ k: ev.kind === "thinking" ? "thinking" : "text", text: "", open: true });
      state.open.text += String(ev.text || "");
      return state.open;
    case "stop": {
      const it = state.open;
      if (!it) return null;
      it.open = false;
      state.open = null;
      return it;
    }
    case "tool": {
      const it = push({ k: "tool", id: ev.id, head: ev.head, status: "running", progress: "", sub: [], subCount: 0, lines: [] });
      state.tools[ev.id] = it;
      return it;
    }
    case "progress": {
      const it = state.tools[ev.id];
      if (!it || it.status !== "running") return null;
      it.progress = ev.text;
      return it;
    }
    case "sub": {
      const it = state.tools[ev.id];
      if (!it || it.status !== "running") return null;
      it.sub.push(ev.head);
      if (it.sub.length > 3) it.sub.shift();
      it.subCount++;
      return it;
    }
    case "done": {
      const it = state.tools[ev.id] || push({ k: "tool", id: ev.id, sub: [], subCount: 0 });
      it.head = ev.head ?? it.head;
      it.status = ev.status;
      it.lines = ev.lines || [];
      it.progress = "";
      delete state.tools[ev.id];
      return it;
    }
    default: return null;
  }
}

// Apply every event in wire order, but tell the page to draw each changed item only in its final state for this batch.
export function applyBatch(state, events) {
  const count = state.items.length, dirty = new Set();
  let regroup = false;
  for (const ev of events) {
    if (ev.t === "start" && state.open) dirty.add(state.open); // a new stream implicitly closes the preceding one
    const it = applyEvent(state, ev);
    if (!it) continue;
    dirty.add(it);
    // A tool's final heading may change; even an existing output can become visible or acquire a turn boundary.
    if (ev.t === "done" || ev.t === "output") regroup = true;
  }
  return { dirty, regroup: regroup || state.items.length !== count };
}

export function hydrate(items) {
  const state = { items, open: null, tools: {} };
  for (const it of items) {
    if (it.open) state.open = it;
    if (it.k === "tool" && it.status === "running") state.tools[it.id] = it;
  }
  return state;
}

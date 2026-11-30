// The web console's live view of a session (see session/events.js): the session's events as the page's own (its
// transcript model, web/js/transcript-model.js), through the session's LiveFeed (remote/live.js), laid out for the
// page's width. Nothing is rendered while nobody watches.

import { c, wordWrap } from '../ui/ansi.js';
import { toolHeader, renderToolResult } from '../ui/render.js';
import { REMOTE_WIDTH } from '../remote/remote.js';

const lines = (items) => items.flatMap((i) => (Array.isArray(i) ? i : [i])).flatMap((l) => String(l).split(/\r?\n/));

// The lines of a notice, as the terminal shows them, at the page's width.
export function noticeLines(text, kind, width) {
  const color = kind === 'warn' ? c.yellow : kind === 'error' ? c.red : c.dim;
  // Long notices (the rate limit ones are) break between words, not wherever the width falls. A notice of several
  // lines (a hook's warning, say) keeps its lines, each one indented and wrapped.
  return String(text).split('\n').flatMap((line) => wordWrap(line, Math.max(20, width - 4))).map((line) => color(`  ${line.trimEnd()}`));
}

export function liveView(session) {
  const feed = () => session.liveFeed;
  const watched = () => Boolean(feed()?.active);
  // A tool call's result, once (a call is told about when it ends and again when its place is final).
  const done = (entry) => {
    if (!watched() || !entry.tu?.id || entry.remoteDone) return;
    entry.remoteDone = true;
    let out = [];
    try { out = renderToolResult(entry, { width: REMOTE_WIDTH, cwd: session.cwd }); } catch { /* shown without */ }
    feed().emit({ t: 'done', id: entry.tu.id, status: entry.result?.isError || entry.rejected ? 'error' : 'done', lines: out });
  };
  const output = (out) => { if (watched()) feed().output(out); };
  return {
    user: ({ text }) => feed().emit({ t: 'user', text: String(text) }),
    start: ({ kind }) => feed().emit({ t: 'start', kind }),
    delta: ({ kind, text }) => feed().emit({ t: 'delta', kind, text }),
    stop: () => feed().emit({ t: 'stop' }),
    tool: ({ entry }) => {
      if (watched()) feed().emit({ t: 'tool', id: entry.tu.id, head: toolHeader(entry.tool, entry.input, entry.ctx, { width: REMOTE_WIDTH, dot: false }) });
    },
    'tool-progress': ({ entry }) => feed().toolProgress(entry.tu.id, entry),
    'tool-sub': ({ entry, head }) => feed().emit({ t: 'sub', id: entry.tu.id, head }),
    'tool-done': ({ entry }) => done(entry),
    'tool-settled': ({ entry }) => done(entry),
    image: ({ n }) => feed().emit({ t: 'image', n }),
    // (the page starts again from the conversation)
    conversation: () => feed().resync(),
    restarted: ({ text }) => { if (text) output([c.dim(text), '']); },
    notice: ({ text, kind }) => { if (watched()) output(noticeLines(text, kind, REMOTE_WIDTH)); },
    output: ({ items }) => output(lines(items)),
  };
}

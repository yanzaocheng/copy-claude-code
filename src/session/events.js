// The events of a session: how it tells its views what happens in it. There are two views: the terminal (ui/repl.js),
// which draws them at its width, and the web console's live view (session/live-view.js), which turns them into the
// page's own events (web/js/transcript-model.js) at the page's width. A session has no terminal of its own in the
// web console: there only the live view listens.
//
// An event is `session.emit(type, payload)`; a view is an object of handlers by type (`session.on(view)`), each
// called in turn, an error in one kept from the others and from the session (a tool's result does not become an
// error because a view failed to draw it). Payloads hold the session's own objects (a tool call's entry, with its
// tool and context): the views render them, nothing is serialized here.
//
// A view that lacks a handler misses those events without a word, as an io that lacks a method does (see
// core/io.js): the self-check holds the views to VIEW_REQUIRED and the session's code to EVENTS.

export const EVENTS = {
  // ---- the conversation
  user: '{text} a message of the user joined the conversation (typed, sent from the page, queued, from another session)',
  start: '{kind: "text"|"thinking"} the model began a block of text or of thinking',
  delta: '{kind, text} more of it',
  stop: '{kind, flushed, discard} the block ended; flushed: cut short (a tool call, a compaction, the end of the turn); discard: the request is sent again and what streamed of it is dropped',
  tool: '{entry} a tool call started (entry: {tu, tool, input, ctx, status, progress, sub, result, rejected…})',
  'tool-progress': '{entry} the output it printed so far changed (entry.progress)',
  'tool-sub': '{entry, head} a sub-agent it runs called a tool (head: that call\'s header)',
  'tool-done': '{entry} it ended: done, failed, refused or interrupted (sent at most once that matters: the views keep track)',
  'tool-settled': '{entry} it ended and so did the calls before it: its place in the transcript is final',
  image: '{n} the n-th image of the conversation came with a message',
  conversation: '{reason: "clear"|"resume"|"rewind", quiet} the conversation was replaced: the views show it again from the session (quiet: a restart, whose terminal still shows it)',
  draft: '{text, ifEmpty} text for the input box (a rewound prompt, to send again or edit); ifEmpty: not over what was typed meanwhile',
  restarted: '{state, text} the session was taken up after a restart: state is what the process before left (the terminal\'s parts in it too), text the line that says so (null after a /cd, which says where it is instead)',
  'task-finished': '{id, at, sessionId, peerId, dir, project, status} final task outcome, never a tool step or an interruption',
  // ---- what the session says besides the conversation
  notice: '{text, kind} something to tell the user; kind "warn" or "error" for a warning',
  output: '{items} lines the session prints (a command\'s answer, the line under a turn), laid out for session.width',
  // ---- the session's state
  change: '{} its state changed (busy, a dialog, the cost…): what is drawn from it is drawn again',
  suggestions: '{files, sessions} what the input box would suggest may have changed (a file listing, the paired computers\' sessions came in)',
};

// What each view must handle.
export const VIEW_REQUIRED = {
  terminal: ['user', 'start', 'delta', 'stop', 'tool-settled', 'conversation', 'draft', 'restarted', 'notice', 'output', 'change', 'suggestions', 'task-finished'],
  page: ['user', 'start', 'delta', 'stop', 'tool', 'tool-progress', 'tool-sub', 'tool-done', 'tool-settled', 'image', 'conversation', 'restarted', 'notice', 'output'],
};

// The handlers of `view` that `kind` (a name of VIEW_REQUIRED) needs and it lacks.
export function missingHandlers(view, kind) {
  return VIEW_REQUIRED[kind].filter((type) => typeof view?.[type] !== 'function');
}

// The types emitted in a source text (`this.emit('type'`, `session.emit("type"`).
export function emitsIn(source) {
  return [...new Set([...source.matchAll(/\.emit\(\s*['"]([\w-]+)['"]/g)].map((m) => m[1]))];
}

// The io of an agent: how the agent, the runtime and the tools reach whoever runs the session. There are three
// kinds: a session (session/kernel.js, in a terminal or a 后台会话 of the web console), -p (ui/print.js, printIo) and a
// sub-agent's (what the parent's subagentIo returns). Every call is optional (`io.x?.()`), so an io that lacks a
// method is not an error anywhere: it is a silence (a rate-limit pause of hours that shows nothing, a conversation
// that is not saved). The self-check (selfcheck.js) holds each kind to its list below, and holds the callers to
// IO_METHODS: a new call must be named here, and given to the kinds that need it.
//
// `agent` is the Agent that calls (the main one or a sub-agent: the session answers only for the main one).

export const IO_METHODS = {
  // ---- the conversation, to be saved
  messageAdded: '(msg, agent) a message joined the conversation',
  messagesReplaced: '(messages, agent) the conversation was replaced (compaction, rewind, cleared tool results)',
  systemPrompt: '(text, agent) the system prompt the conversation is sent with',
  usage: '(usage, agent) a request was billed',
  assistantMessage: '(message, agent) a whole reply of the model (stream-json)',
  takeQueued: '() -> [{text, images, ...}] messages the user queued while the turn ran, which it picks up',
  // ---- what the user sees
  notice: '(text, kind?) something to tell the user; kind "warn" for a warning',
  streamEvent: '(event, agent) an event of a turn\'s request: text, thinking, tool input, retry, rate_limit_wait/_resume',
  toolBatchStart: '(toolUses, agent) the tool calls of a reply are about to run',
  toolStep: '(index, id, result?) record an intent or an individual outcome before batch completion',
  toolStart: '(toolUse, tool, input, agent) -> {progress?(p, meta), done?(result)} a tool call starts',
  toolRejected: '(toolUse, tool, message, agent) a tool call was refused (bad input, a hook, an interrupt)',
  compactStart: '(auto, agent) a compaction starts',
  compactProgress: '(event, agent) an event of the compaction\'s request: text, thinking, rate_limit_wait/_resume',
  compactEnd: '(summary, agent, error, {part}) the compaction ended (summary null when it failed)',
  // ---- asked by the runtime and the tools
  askQuestion: '(question) -> answer or null: AskUserQuestion (null: nobody to ask)',
  subagentIo: '({def, description, parentCtx}) -> the io of a sub-agent',
  backgroundTaskDone: '(task) a background agent finished (its report is queued for the main agent)',
  canRestart: '() -> whether this session can restart (else: whether it runs under the supervisor)',
  requestRestart: '({reason, then, continueTurn, force}) -> {ok, message} the Restart tool',
  restartBlockers: '() -> [string] what a restart now would stop',
  listAllPeers: '() -> {me, local, remote, online} ListPeers',
  sendToPeer: '(to, message, {byModel}) -> {peer} MessagePeer',
  // ---- properties
  peers: 'truthy when the session talks to the other sessions (ListPeers, MessagePeer)',
  store: 'the SessionStore of an interactive session (it resumes and switches conversations itself)',
  host: 'the web console\'s SessionHost, for a 后台会话',
  exiting: 'true once the session is ending',
};

// What each kind must have.
export const IO_REQUIRED = {
  // the main agent of a session or of -p: it saves its conversation and reports every pause
  main: ['messageAdded', 'messagesReplaced', 'systemPrompt', 'notice', 'streamEvent', 'toolStart', 'compactStart', 'compactProgress', 'askQuestion', 'subagentIo'],
  // the interactive session also shows the turn as it goes and takes what was queued
  interactive: ['usage', 'takeQueued', 'toolBatchStart', 'toolRejected', 'compactEnd', 'backgroundTaskDone', 'canRestart', 'requestRestart', 'restartBlockers', 'listAllPeers', 'sendToPeer'],
  // a sub-agent: its pauses (turns and its own compactions) and its tool calls are reported, it cannot ask
  subagent: ['notice', 'streamEvent', 'compactProgress', 'toolStart', 'askQuestion'],
};

// The methods of `kinds` (names of IO_REQUIRED) that `io` lacks.
export function missingIo(io, ...kinds) {
  return kinds.flatMap((kind) => IO_REQUIRED[kind]).filter((name) => typeof io?.[name] !== 'function');
}

// The names called on an io in the source text of a caller (`io.x`, `this.io.x`, `ctx.io?.x`).
export function ioCallsIn(source) {
  return [...new Set([...source.matchAll(/\bio\??\.([A-Za-z_]\w*)/g)].map((m) => m[1]))];
}

// Non-interactive mode: `sev -p "prompt"`. Prints only the final answer to stdout
// (or JSON), tool activity goes to stderr with --verbose.

import { createRuntime } from '../core/runtime.js';
import { closeBrowser } from '../browser/session.js';
import { shutdownInterpreters } from '../tools/code.js';
import { shutdownBackgroundShells } from '../tools/bash.js';
import { SessionStore, sessionChoices } from '../core/session.js';
import { describePause, resumeText, shouldAnnounce } from '../providers/ratelimit.js';
import { modelCapabilities } from '../providers/model-routing.js';
import { readMedia } from '../providers/media.js';
import { c } from './ansi.js';

// The io of -p (see io.js). `store()`: the session's store of now (a resume replaces it).
export function printIo({ flags, err, emit, store, promptCodeVersion }) {
  const format = flags.outputFormat || 'text';
  // A pause can last hours: always say so, or the run looks hung. `who` names a sub-agent. A reporter
  // remembers the pause it announced, so the waits that only continue it (polling) are not repeated.
  const rateLimitReporter = (who = '') => {
    let paused = null;
    return (ev) => {
      if (ev.type === 'rate_limit_wait') {
        if (shouldAnnounce(paused, ev)) err(c.yellow(who + describePause(ev)));
        paused = { resumeAt: ev.resumeAt };
      }
      if (ev.type === 'rate_limit_resume') {
        paused = null;
        err(c.yellow(`${who}${resumeText(ev)}`));
      }
    };
  };
  const mainRateLimit = rateLimitReporter();
  return {
    askQuestion: async () => null,
    notice: (text) => err(c.yellow(text)),
    toolStart: (tu, tool, input, agent) => {
      if (flags.verbose) err(c.gray(`⏺ ${tool.name}(${tool.summarize?.(input, agent.makeCtx()) ?? ''})`));
      return {};
    },
    assistantMessage: (msg) => { if (format === 'stream-json') emit({ type: 'assistant', message: msg }); },
    messageAdded: (msg, agent) => { const write = store().message(msg, !!agent?.task); if (format === 'stream-json' && msg.role === 'user') emit({ type: 'user', message: msg }); return write; },
    messagesReplaced: (msgs) => store().reset(msgs),
    toolStep: (index, id, result) => store().toolStep(index, id, result, true),
    systemPrompt: (text) => store().setSystemPrompt(text, promptCodeVersion?.()),
    compactStart: (auto) => { if (flags.verbose) err(c.gray(`✻ ${auto ? 'Auto-compacting' : 'Compacting'} conversation…`)); },
    streamEvent: (ev) => {
      if (ev.type === 'retry' && flags.verbose) err(c.yellow(`API error (${ev.error.message}), retrying in ${Math.round(ev.delayMs / 1000)}s…`));
      mainRateLimit(ev);
    },
    compactProgress: (ev) => mainRateLimit(ev),
    // Sub-agents have no screen of their own here; their pauses are still reported, whether it is a
    // turn or the compaction of their own conversation that is paused.
    subagentIo: ({ def }) => {
      const who = `[${def.name}] `;
      const report = rateLimitReporter(who);
      return {
        askQuestion: async () => null,
        notice: (text) => err(c.yellow(who + text)),
        toolStart: (tu, tool, input, agent) => {
          if (flags.verbose) err(c.gray(`${who}⏺ ${tool.name}(${tool.summarize?.(input, agent.makeCtx()) ?? ''})`));
          return {};
        },
        streamEvent: report,
        compactProgress: report,
      };
    },
  };
}

export async function runPrint({ prompt, flags, cwd, stdout = process.stdout, stderr = process.stderr }) {
  const format = flags.outputFormat || 'text';
  const err = (s) => stderr.write(s + '\n');
  const emit = (obj) => stdout.write(JSON.stringify(obj) + '\n');
  const io = printIo({ flags, err, emit, store: () => store, promptCodeVersion: () => runtime.promptCodeVersion() });
  let store = new SessionStore(cwd);
  if (flags.media) flags = { ...flags, noMcp: true };
  const runtime = await createRuntime({ cwd, flags, io, sessionId: store.id });
  store.choicesOf = () => sessionChoices(runtime.config);
  // (nobody to ask here: an untrusted project's hooks, MCP servers and env stay off, said once)
  const skipped = runtime.config.settings.projectTrust;
  if (skipped?.needed) err(c.yellow(`This project's hooks, MCP servers and env are off: it is not trusted (${skipped.items.map((i) => i.name).join(', ')}). Trust it once in an interactive session (/trust), or set SEV_TRUST_PROJECT=1.`));
  let cost = 0; // what this run's requests cost (total_cost_usd)
  let conversationCost = 0; // and the conversation's, kept with the session
  runtime.config.onCost = (usd) => {
    cost += usd;
    conversationCost += usd;
    store.setCost(conversationCost);
  };
  if (flags.resumeFile) {
    const loaded = await SessionStore.loadAsync(flags.resumeFile);
    conversationCost = loaded.cost;
    runtime.agent.messages = loaded.messages;
    runtime.agent.restoreFileState(loaded.messages, loaded.times);
    runtime.agent.lastActivityAt = loaded.lastAt;
    // the conversation's own model and effort, unless --model / --effort were given for this run
    const saved = loaded.choices;
    const cfg = runtime.config;
    if (saved?.modelChoice && !flags.model) {
      try { if (cfg.providerConnected(cfg.resolveModel(saved.modelChoice).provider)) cfg.modelOverride = saved.modelChoice; } catch { /* the default */ }
    }
    if (saved && !flags.effort) cfg.effortOverride = saved.effortChoice && saved.effortChoice !== 'persistent' ? saved.effortChoice : null;
    store = new SessionStore(cwd, flags.resumeId);
    store.choicesOf = () => sessionChoices(runtime.config);
    store.choicesJson = saved ? JSON.stringify(saved) : null;
    runtime.trace?.setSessionId(store.id);
    store.systemPrompt = loaded.systemPrompt;
    store.promptCode = loaded.promptCode;
    runtime.resumeSystemPrompt(loaded.systemPrompt, loaded.promptCode); // continue behind the prompt (and the cache) the conversation had
  }
  runtime.config.sessionId = store.id; // sent to the gateway with each request (see streamMessage)
  const ctrl = new AbortController();
  const onSigint = () => ctrl.abort();
  process.on('SIGINT', onSigint);
  const started = Date.now();
  let result;
  try {
    if (flags.media) {
      if (flags.resumeFile || !prompt?.trim()) throw new Error('Media needs a fresh prompt.');
      if (runtime.config.effort === 'persistent') throw new Error('Media is a single request. Select a fixed effort instead of persistent.');
      const model = runtime.agent.model;
      const capabilities = modelCapabilities(model, runtime.config);
      const attachment = await readMedia(flags.media, cwd, model, capabilities, ctrl.signal);
      runtime.agent.tools = [];
      runtime.config.env.SEV_MAX_RETRIES = '0';
      if (!flags.media.hosted && flags.media.kind === 'video') err(c.yellow('Video is sampled locally, not sent as continuous video. Events between frames may be missed.'));
      prompt = [{ type: 'text', text: prompt }, attachment];
    }
    result = await runtime.agent.run(prompt, { signal: ctrl.signal });
    // Background agents report back before we exit, so their work is part of the answer.
    while (!result.interrupted && !ctrl.signal.aborted && (runtime.tasks.running().length || runtime.agent.notifications.length)) {
      if (!runtime.agent.notifications.length) {
        if (flags.verbose) err(c.gray(`… waiting for ${runtime.tasks.running().length} background agent(s)`));
        await Promise.race([runtime.tasks.waitAny(), new Promise((r) => ctrl.signal.addEventListener('abort', r, { once: true }))]);
        continue;
      }
      const { content, task } = runtime.agent.nextReport();
      result = await runtime.agent.run(content, { signal: ctrl.signal, task });
    }
  } catch (e) {
    // An API validation error can quote the rejected data URL. Do not copy it to a log.
    const message = flags.media && /data:(?:audio|image)\/|;base64,|[A-Za-z0-9+/]{128}/i.test(e.message)
      ? 'Local media request failed. The error contained attachment data and was withheld.' : e.message;
    // stream-json ends with a result as well, or its reader waits for one that never comes
    if (format === 'json' || format === 'stream-json') emit({ type: 'result', subtype: 'error', is_error: true, error: message });
    else err(c.red(`Error: ${message}`));
    runtime.tasks.killAll(); runtime.mcp.close(); closeBrowser(); shutdownInterpreters(); shutdownBackgroundShells();
    return 1;
  } finally {
    process.off('SIGINT', onSigint);
    await Promise.all([runtime.trace?.flush(), store.flush()]);
    runtime.releaseSession();
  }
  const a = runtime.agent;
  const used = a.totalUsage(); // sub-agents and compactions are billed too
  if (format === 'json' || format === 'stream-json') {
    const visualCheck = a.lastTask?.delivery?.summary();
    emit({
      type: 'result',
      is_error: false,
      result: result.text,
      ...(visualCheck && { visualCheck }),
      ...(a.lastTask?.verification?.status && a.lastTask.verification.status !== 'inactive' ? {
        verification: { status: a.lastTask.verification.status, checks: a.lastTask.verification.checks.map(({ name, status }) => ({ name, status })) },
      } : {}),
      session_id: store.id,
      duration_ms: Date.now() - started,
      num_turns: a.usage.requests,
      total_cost_usd: Number(cost.toFixed(6)),
      usage: { input_tokens: used.input, output_tokens: used.output, cache_read_input_tokens: used.cacheRead, cache_creation_input_tokens: used.cacheWrite },
    });
  } else {
    stdout.write(result.text + '\n');
  }
  // an open connection, interpreter or background shell (a dev server started with run_in_background) keeps the
  // process alive: -p never ended
  runtime.tasks.killAll(); runtime.mcp.close(); closeBrowser(); shutdownInterpreters(); shutdownBackgroundShells();
  return result.interrupted ? 130 : 0;
}

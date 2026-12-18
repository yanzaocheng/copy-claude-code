// Shared runner: protocol adapters own the wire format and stream parser;
// Sev owns retry, cost, cancellation and progress handling.

import { parseRateLimit, parseRetryAfter, planRetry, sleepUntil, timing } from './ratelimit.js';
import { gatewayLogin, cachedGatewayModel } from './gateway.js';
import { GATEWAY_PROVIDER, priceCost } from './providers.js';
import { APIError } from './api-error.js';
import { providerOf, outputLimit } from './model-routing.js';
import { activeRun, TaskLimit } from '../core/task-run.js';
import { models } from '../core/scheduler.js';
import { isAbort } from './messages.js';
import { createTransport } from './transports.js';
import { observeEffort } from './effort-report.js';
import { costOf, costAt, listedPrice } from './pricing.js';

export { APIError, isAbort };
export { lastEffortReport } from './effort-report.js';
export { getClient, buildParams, cacheRefusals } from './messages.js';
export { modelRoute, modelCapabilities, CLAUDE_EFFORTS, GENERIC_EFFORTS, defaultEffort, effortSupported,
  effortToSend, modelEffortLevels, outputLimit, parseMaxTokensLimit } from './model-routing.js';

function describeError(err, config, ep = null) {
  const status = err?.status;
  let msg = err?.error?.error?.message || err?.error?.message || err?.message || String(err);
  const promptTooLong = /prompt is too long|context length|maximum context|too many tokens|context_length_exceeded|exceeds the context window/i.test(msg);
  if (err instanceof APIError) return err;
  const gateway = !ep || ep.provider === GATEWAY_PROVIDER;
  if (status === 401) msg = gateway ? `The gateway refused the key (401). Run /connect 7bit.fun to enter another. ${msg}` : `${ep.name} refused the key (401). Run /connect ${ep.provider} to enter it again. ${msg}`;
  if (status === 402 && gateway) msg = `The gateway account's balance is too low for this request. Top up at ${config.gatewayUrl}/user (/cost shows the balance). ${msg}`;
  // A prompt over the window fails the same way every time, so it is not retried: the agent compacts at once. Through
  // the gateway a GPT overflow comes in the stream, without a 4xx: "Your input exceeds the context window of this
  // model. ... (context_length_exceeded)", and was sent 6 more times, with the waits in between, before compacting.
  const retryable = !promptTooLong && (!status || status === 408 || status === 409 || status === 429 || status >= 500);
  const header = typeof err?.headers?.get === 'function' ? err.headers.get('retry-after') : err?.headers?.['retry-after'];
  const overloaded = status === 529 || (err?.error?.error?.type || err?.error?.type) === 'overloaded_error';
  const sizes = promptTooLong ? /(\d+) tokens > (\d+) maximum/.exec(msg) : null;
  return new APIError(msg, { status, retryable, promptTooLong, promptTokens: Number(sizes?.[1]) || 0, promptLimit: Number(sizes?.[2]) || 0, retryAfterMs: parseRetryAfter(header), rateLimit: parseRateLimit(err?.headers, timing.now()), overloaded });
}

// USD for a request at the list prices (see pricing.js), by the model that answered, else the one asked for;
// null when neither has a price. A cost goes to config.onCost.
function estimateCost(config, requested, served, usage, model) {
  // A provider's model at the price models.dev gives it; the gateway's (and a Claude model anywhere) at pricing.js's.
  // The gateway's own models at the price its model list gives them (what it charges), once that list has come.
  const listed = providerOf(model) === GATEWAY_PROVIDER ? listedPrice((cachedGatewayModel(gatewayLogin(config.gatewayUrl), served) || cachedGatewayModel(gatewayLogin(config.gatewayUrl), requested))?.pricing) : null;
  return (model?.price ? priceCost(model.price, usage) : null) ?? costAt(listed, usage) ?? costOf(served, usage) ?? costOf(requested, usage);
}

function charge(config, requested, served, usage, model = null, tier = null) {
  const base = estimateCost(config, requested, served, usage, model);
  // The supported OpenAI Fast tiers are twice standard. Trust the returned
  // tier on a downgrade; never multiply an unrelated route's listed price.
  const cost = base != null && (tier === 'fast' || tier === 'priority') ? 2 * base : base;
  if (cost > 0) {
    activeRun()?.task.charge(cost);
    config.meteredUsd = (config.meteredUsd || 0) + cost;
    config.onCost?.(cost);
  }
  return cost;
}

// Stream a message. `onEvent` receives:
//   {type:'block_start', index, block}
//   {type:'text', index, text}          text delta
//   {type:'thinking', index, text}      thinking delta
//   {type:'tool_input', index, partial} partial JSON of a tool call
//   {type:'block_stop', index, block}   finished block (tool_use input parsed)
//   {type:'retry', attempt, error, delayMs, maxRetries}   a quick retry is about to wait delayMs
//   {type:'rate_limit_wait', error, delayMs, resumeAt, resetAt, label, polling, waitedMs, maxWaitMs}
//                                       a rate limit was hit: paused until resumeAt, then the request is repeated
//   {type:'rate_limit_resume', waitedMs}   the repeated request was accepted: the pause is over
//   {type:'reset'}                      partial output from a failed attempt must be discarded
// `waitForRateLimit: false` reports a rate limit as an error instead of waiting for it (side queries
// where nobody wants to sit through a pause). `afterPause({woken})` is called when a pause for a rate limit (or an
// overloaded API) is over, before the request is repeated: it may return the request to go on with instead (the
// conversation made smaller once its prompt cache has run out, or another model), or null for the same one.
// `pauseControl`: an object that gets a wake() function while such a pause lasts; calling it ends the pause at
// once (the user chose another model to go on with), and afterPause is told so.
// Returns {message, usage, stopReason, model, cost, cache}.
// What each request costs (an interrupted one too) goes to config.onCost, the conversation's running total.
export async function streamMessage(config, request, { signal, onEvent = () => {}, waitForRateLimit = true, afterPause = null, pauseControl = null } = {}) {
  const context = activeRun();
  const task = context?.task;
  task?.check();
  if (task) signal = signal ? AbortSignal.any([signal, task.signal]) : task.signal;
  const effortReport = observeEffort(config, request, context);
  let transport = await createTransport(config, request, signal);
  const retryState = { attempt: 0, rateLimitHits: 0, waitedMs: 0, overloaded: 0, overloadedWaitMs: 0 };
  let paused = null; // the plan of the pause in progress (see planRetry)
  let woken = false; // the pause was ended by pauseControl.wake()
  for (;;) {
    let emitted = false;
    const requested = request.model;
    const bill = (served, usage, tier) => charge(config, requested.id, served || requested.id, usage, requested, tier);
    // Admission is per attempt. Never hold a model slot or a reservation during a retry/limit sleep.
    const reserve = task?.limit ? estimateCost(config, requested.id, requested.id, {
      input_tokens: request.estimatedInput || 0, output_tokens: request.maxTokens || outputLimit(config, requested),
    }, requested) ?? task.limit : 0;
    try {
      return await models.run({ signal, task, reserve, group: transport.ep.provider, priority: !context ? 2 : context.depth ? 1 : 0 }, async () => {
        const startedAt = Date.now();
        const consume = await transport.open({ signal, onEvent: (ev) => { emitted = true; onEvent(ev); }, onCut: bill, effortReport });
        if (paused) {
          const overloaded = paused.overloaded;
          paused = null;
          onEvent({ type: 'rate_limit_resume', waitedMs: overloaded ? retryState.overloadedWaitMs : retryState.waitedMs, ...(overloaded ? { overloaded } : {}), ...(woken ? { woken } : {}) });
        }
        const result = await consume();
        effortReport?.settle(result);
        const model = result.model || requested.id;
        const cost = bill(model, result.usage, result.sentTier ? result.effectiveTier || result.sentTier : null);
        return { ...result, model, cost, cache: { ...result.cache, at: startedAt } };
      });
    } catch (raw) {
      effortReport?.settle();
      if (raw instanceof TaskLimit) throw raw;
      if (signal?.aborted || isAbort(raw)) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError', partial: raw?.partial || [] });
      }
      const err = describeError(raw, config, transport.ep);
      if (await transport.recover(err, emitted)) {
        if (emitted) onEvent({ type: 'reset' });
        continue;
      }
      const plan = planRetry(err, retryState, config, { now: timing.now(), allowWait: waitForRateLimit });
      if (plan.action === 'throw') {
        if (plan.message) err.message = plan.message;
        throw err;
      }
      if (emitted) onEvent({ type: 'reset' });
      if (plan.kind === 'rate_limit') {
        paused = plan;
        onEvent({
          type: 'rate_limit_wait', error: err, delayMs: plan.delayMs, resumeAt: plan.resumeAt, resetAt: plan.resetAt,
          label: plan.label, polling: plan.polling,
          ...(plan.overloaded
            ? { overloaded: true, waitedMs: retryState.overloadedWaitMs, maxWaitMs: config.overloadedMaxWait }
            : { waitedMs: retryState.waitedMs, maxWaitMs: config.rateLimitMaxWait }),
        });
        woken = await sleepThroughPause(plan.resumeAt, signal, pauseControl);
        if (woken) { // what was not waited does not count against the time the session may wait
          const left = Math.max(0, plan.resumeAt - timing.now());
          if (plan.overloaded) retryState.overloadedWaitMs = Math.max(0, retryState.overloadedWaitMs - left);
          else retryState.waitedMs = Math.max(0, retryState.waitedMs - left);
        }
        retryState.attempt = 0; // the pause is a fresh start: quick retries made before it do not count after it
        const next = afterPause?.({ woken });
        if (next) {
          request = next;
          transport = await createTransport(config, next, signal);
        }
      } else {
        onEvent({ type: 'retry', attempt: plan.attempt, error: err, delayMs: plan.delayMs, maxRetries: plan.maxRetries });
        await sleepUntil(plan.resumeAt, signal);
      }
    }
  }
}

// Sleep until `deadline`, or until control.wake() is called (true then). The user's interrupt still throws.
async function sleepThroughPause(deadline, signal, control) {
  if (!control) { await sleepUntil(deadline, signal); return false; }
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let woken = false;
  control.wake = () => { woken = true; ac.abort(); };
  try {
    await sleepUntil(deadline, ac.signal);
  } catch (err) {
    if (!woken || signal?.aborted) throw err;
  } finally {
    control.wake = null;
    signal?.removeEventListener('abort', onAbort);
  }
  return woken;
}

// One-shot, non-streaming helper for small side queries (summaries, titles, web page extraction).
// Nothing here can tell the user that it is paused, so a rate limit is reported as an error by default
// instead of being waited for out of sight; waitForRateLimit: true is for a caller that accepts that.
export async function quickQuery(config, { model, system, prompt, maxTokens = 4096, signal, waitForRateLimit = false }) {
  const res = await streamMessage(config, {
    model,
    system,
    messages: [{ role: 'user', content: prompt }],
    maxTokens,
    effort: null,
    cacheBucket: 'other',
    cacheMessages: false, // one-off content (a whole web page, say): caching it would only cost the write premium
  }, { signal, waitForRateLimit });
  return res.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

export function contextTokens(usage) {
  if (!usage) return 0;
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0);
}

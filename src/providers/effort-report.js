import { EFFORT_ORDER } from './providers.js';
import { modelKey } from './model-routing.js';

// Both model lists and response metadata are untrusted. Never put arbitrary
// strings from them into the diagnostic, the agent's notices or the trace.
export const knownEffort = (v) => v === 'persistent' || EFFORT_ORDER.includes(v) ? v : null;
export const effortSelection = (v) => v ? knownEffort(v) || 'unknown' : 'auto';
export const sentLevel = (v) => v == null ? null : knownEffort(v) || 'unknown';

// One slot per runtime, not per provider/model: two consoles may use the same
// account. The runtime can also change sessions (/clear, /resume) in place.
const latest = new WeakMap();
export function lastEffortReport(config, model = config.model) {
  const slot = latest.get(config);
  if (!slot || slot.sessionId !== config.sessionId || slot.key !== modelKey(config, model)) return null;
  return { responses: slot.responses && { ...slot.responses }, compatibility: slot.compatibility && { ...slot.compatibility } };
}

// One observer per streamMessage, across its attempts. Only publish when
// actually sending; a late completion can then update only its own slot.
export function observeEffort(config, request, run) {
  if (run?.depth || (request.cacheBucket ?? 'main') !== 'main') return null;
  const sessionId = config.sessionId;
  if (run?.task?.sessionId && run.task.sessionId !== sessionId) return null;
  const slot = { sessionId };
  function begin(key) {
    if (!slot.key && config.sessionId === sessionId) latest.set(config, slot);
    // A rate-limit pause can replace the model and transport.
    if (slot.key !== key) Object.assign(slot, { key, responses: null, compatibility: null });
  }
  return {
    sent(key, selected, sent, hosted, fallback) {
      begin(key);
      slot.compatibility = null;
      slot.responses = {
        selected: effortSelection(selected), sent, reported: 'unknown',
        persistentMode: hosted ? 'hosted' : selected === 'persistent' ? 'client' : null,
        attempts: (slot.responses?.attempts || 0) + 1, fallback, status: 'pending',
      };
    },
    reported(level) {
      slot.responses.reported = level;
    },
    legacy(key, selected, protocol) {
      begin(key);
      slot.compatibility = {
        protocol, selected: effortSelection(selected), sent: 'unknown', status: 'pending',
        attempts: (slot.compatibility?.attempts || 0) + 1, fallback: null,
      };
    },
    settle(result) {
      const last = slot.compatibility || slot.responses;
      if (last?.status !== 'pending') return;
      last.status = result ? 'ok' : 'failed';
      if (!result) return;
      if (slot.compatibility) last.sent = sentLevel(result.sentEffort);
      if (['unsupported_effort', 'tier_downgrade', 'upstream_effort'].includes(result.fallbackReason)) last.fallback ||= result.fallbackReason;
    },
  };
}

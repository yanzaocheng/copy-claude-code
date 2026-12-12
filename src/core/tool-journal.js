// A batch is delimited by the assistant tool calls and the next conversation message. Small
// receipts live in the same append-only file, not the lossy telemetry queue. Once the final
// message lands, its actual tool results supersede all receipts (including out-of-order ones).
const LIMIT = 4096;
export const UNKNOWN_RESULT = '[Tool call did not complete before the session was interrupted. Its effects are unknown. Check the current state before retrying; do not repeat an external action without confirmation.]';

export function toolStep(index, id, result) {
  const entry = { type: 'tool_step', index, id, at: Date.now() };
  if (!result) return entry; // durable intent before obtaining the result
  entry.error = !!result.is_error;
  // Do not duplicate entire files, command logs or image data in every conversation. A partial
  // Read must not grant Write permission on resume. Keep enough context to identify the outcome.
  const text = result.content;
  if (typeof text === 'string' && text.length <= LIMIT) entry.text = text;
  else {
    entry.clipped = true;
    const preview = typeof text === 'string' ? text.slice(0, LIMIT).toWellFormed() : '';
    entry.text = `${preview}\n[Recovered ${entry.error ? 'failed' : 'completed'} call: large or non-text output omitted. Reread local data if needed; do not repeat side effects.]`;
  }
  return entry;
}

export function recoveredBatch(message, steps) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content) || !steps.size) return null;
  const calls = message.content.filter((b) => b.type === 'tool_use');
  if (!calls.length || !calls.some((call, i) => steps.get(i)?.id === call.id)) return null;
  const content = calls.map((call, i) => {
    const step = steps.get(i);
    const result = { type: 'tool_result', tool_use_id: call.id };
    if (step?.id !== call.id || typeof step.text !== 'string') return { ...result, is_error: true, content: UNKNOWN_RESULT };
    if (step.error) result.is_error = true;
    result.content = step.text;
    return result;
  });
  return { role: 'user', content };
}

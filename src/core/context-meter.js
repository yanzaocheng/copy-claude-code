// One token = 20 units, so a long conversation can be measured in parts without rounding
// each message up. Ignore local replay envelopes. Count an image's pixels, not its base64.
const IMAGE = 3000 * 20;
function units(value, raw = false) {
  let n = 0;
  const s = raw ? value : JSON.stringify(value, (k, v) => {
    if (k === 'responses' && v?.scope && Array.isArray(v.output)) return undefined;
    if (v?.type === 'image') { n += IMAGE; return undefined; }
    return v;
  });
  for (let i = 0; i < (s || '').length; i++) n += s.charCodeAt(i) < 128 ? 5 : 16;
  return n;
}

export const estimateTokens = (value) => Math.ceil(units(value, typeof value === 'string') / 20);

// Normalization and ID repair copy the message wrappers, but retain unchanged blocks. Cache
// only flat blocks, rechecking their fields. A mutable input object or a resized image is
// measured again. Entries disappear with the transcript on rewind, compaction or /clear.
const counts = new WeakMap();
function blockUnits(block) {
  if (block?.type === 'image') return IMAGE + 20; // the replacer leaves null in an array
  if (!block || typeof block !== 'object' || Array.isArray(block)) return units(block);
  const keys = Object.keys(block);
  const old = counts.get(block);
  if (old && old.keys.length === keys.length && keys.every((k, i) => old.keys[i] === k && old.values[i] === block[k])) return old.n;
  const n = units(block);
  if (keys.every((k) => typeof block[k] !== 'object')) counts.set(block, { keys, values: keys.map((k) => block[k]), n });
  return n;
}

const brackets = (length) => (2 + Math.max(0, length - 1)) * 5;
const wrappers = new Map(['user','assistant'].map((role) => [role, units({ role, content: [] }) - brackets(0)]));
export function messageTokens(messages) {
  let n = brackets(messages.length);
  for (const m of messages) {
    const head = wrappers.get(m.role);
    if (head == null || !Array.isArray(m.content) || Object.keys(m).some((k) => !['role', 'content', 'responses'].includes(k)) ||
        ('responses' in m && !(m.responses?.scope && Array.isArray(m.responses.output)))) {
      n += units(m);
      continue;
    }
    n += head + brackets(m.content.length);
    for (const b of m.content) n += blockUnits(b);
  }
  return Math.ceil(n / 20);
}

// Line diff (Myers O(ND)) and hunk construction for displaying edits.
import { Worker } from 'node:worker_threads';

// The lines both versions start and end with are left out of the Myers run: an edit of a big file differs in a few
// lines, and the search's memory grows with lines × differences (a one-line edit of a 6,000-line file used to hit
// the size guard and show as the whole file removed and added again).
export function diffLines(a, b) {
  return lineOps(a, b, false).ops;
}

function lineOps(a, b, preview) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let post = 0;
  while (post < a.length - pre && post < b.length - pre && a[a.length - 1 - post] === b[b.length - 1 - post]) post++;
  const middle = myers(a.slice(pre, a.length - post), b.slice(pre, b.length - post), preview);
  if (!middle) return null;
  // A preview only needs three lines at each edge, even for a single edit in a huge file.
  const offset = preview ? Math.max(0, pre - 3) : 0;
  const end = preview ? a.length - post + 3 : a.length;
  const same = (lines) => lines.map((line) => ({ op: ' ', line }));
  return { offset, ops: [...same(a.slice(offset, pre)), ...middle, ...same(a.slice(a.length - post, end))] };
}

const MAX_D = 2000; // differences searched for (about 16 MB of trace)

function myers(a, b, preview) {
  const n = a.length, m = b.length;
  const max = n + m;
  if (max === 0) return [];
  const replace = () => [...a.map((line) => ({ op: '-', line })), ...b.map((line) => ({ op: '+', line }))];
  // Keep diffLines' historical fallback, but never present it as measured changes in the UI.
  // A bounded worker can still find sparse changes far apart, even when n*m is large.
  if (!n || !m) return preview && max > MAX_PREVIEW_LINES ? null : replace();
  if (!preview && n * m > 25_000_000) return replace();
  if (Math.abs(n - m) > MAX_D) return preview ? null : replace();
  const v = new Int32Array(2 * max + 2);
  // For each d only the diagonals the backtrack reads (-d-1 .. d+1), not the whole of v. The trace still grows
  // with d², so stop at MAX_D rather than exhaust memory on a rewrite.
  const trace = [];
  const off = max + 1;
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    if (d > MAX_D) return preview ? null : replace();
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  // Backtrack.
  const ops = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d];
    const at = (k) => vv[k + d + 1]; // v[off + k] as it was before step d
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && at(k - 1) < at(k + 1))) prevK = k + 1;
    else prevK = k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ op: ' ', line: a[x - 1] }); x--; y--; }
    if (d > 0) {
      if (x === prevX) ops.push({ op: '+', line: b[y - 1] });
      else ops.push({ op: '-', line: a[x - 1] });
    }
    x = prevX; y = prevY;
  }
  return ops.reverse();
}

// Build hunks with line numbers. Returns [{oldStart, newStart, lines:[{op, line, oldNo, newNo}]}]
export function makeHunks(ops, context = 3, oldOffset = 0, newOffset = 0) {
  let oldNo = oldOffset, newNo = newOffset;
  const numbered = ops.map((o) => {
    const r = { ...o, oldNo: null, newNo: null };
    if (o.op !== '+') r.oldNo = ++oldNo;
    if (o.op !== '-') r.newNo = ++newNo;
    return r;
  });
  const hunks = [];
  let cur = null;
  let lastChange = -Infinity;
  for (let i = 0; i < numbered.length; i++) {
    if (numbered[i].op === ' ') continue;
    const start = Math.max(0, i - context);
    if (cur && start <= lastChange + context + 1) {
      for (let j = lastChange + 1; j <= i; j++) cur.lines.push(numbered[j]);
    } else {
      if (cur) {
        for (let j = lastChange + 1; j <= Math.min(numbered.length - 1, lastChange + context); j++) cur.lines.push(numbered[j]);
        hunks.push(cur);
      }
      cur = { lines: numbered.slice(start, i + 1) };
    }
    lastChange = i;
  }
  if (cur) {
    for (let j = lastChange + 1; j <= Math.min(numbered.length - 1, lastChange + context); j++) cur.lines.push(numbered[j]);
    hunks.push(cur);
  }
  return hunks;
}

export function countChanges(ops) {
  let added = 0, removed = 0;
  for (const o of ops) {
    if (o.op === '+') added++;
    else if (o.op === '-') removed++;
  }
  return { added, removed };
}

export function splitLines(text) {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// Bound both directions of the structured clone. A tiny string of mostly newlines can
// still be an expensive diff; count only up to the threshold, without splitting it.
const MAX_INPUT_CHARS = 8 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 256 * 1024;
const MAX_PREVIEW_LINES = 4096;

function fitsLines(before, after, left) {
  if (before.length + after.length <= left) return true;
  for (const text of [before, after]) {
    if (text && !text.endsWith('\n') && --left < 0) return false;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
      if (--left < 0) return false;
    }
  }
  return true;
}

// Synchronous entry point for explicit preview callers and the worker. null means
// "preview unavailable", not an empty diff. Only the final UI data leaves the worker.
export function buildPreview({ file, before = '', after, created }) {
  if (created) {
    if (after.length > MAX_PREVIEW_CHARS || !fitsLines('', after, MAX_PREVIEW_LINES)) return null;
    return { kind: 'create', path: file, lines: splitLines(after) };
  }
  if (before.length + after.length > MAX_INPUT_CHARS || !fitsLines(before, after, 300_000)) return null;
  const diff = lineOps(splitLines(before), splitLines(after), true);
  if (!diff) return null;
  const { ops, offset } = diff;
  const hunks = makeHunks(ops, 3, offset, offset);
  if (hunks.length > 128) return null;
  let chars = 0, lines = 0;
  for (const h of hunks) {
    if ((lines += h.lines.length) > MAX_PREVIEW_LINES) return null;
    for (const l of h.lines) if ((chars += l.line.length) > MAX_PREVIEW_CHARS) return null;
  }
  return { kind: 'diff', path: file, hunks, ...countChanges(ops) };
}

// One lazy FIFO worker. A timeout, crash or failed send drops its whole bounded
// queue, so a late response can never be attributed to the next file.
let worker, idle;
const pending = [];

function stop(w) {
  if (w !== worker) return;
  worker = null;
  clearTimeout(idle);
  for (const job of pending.splice(0)) {
    clearTimeout(job.timer);
    job.resolve(null);
  }
  w.terminate().catch(() => {});
}

function start() {
  const w = new Worker(new URL('./diff-worker.js', import.meta.url), {
    execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  for (const event of ['error', 'messageerror', 'exit']) w.once(event, () => stop(w));
  w.on('message', (preview) => {
    if (w !== worker) return;
    const job = pending.shift();
    clearTimeout(job.timer);
    job.resolve(preview);
    if (!pending.length) {
      w.unref();
      idle = setTimeout(() => stop(w), 15_000).unref();
    }
  });
  return w;
}

// Call only after writing and updating fileState. Send text snapshots, never the
// tool context, patch bytes, filesystem metadata or a request to reread the file.
export async function previewFile({ file, before = '', after, created }) {
  const size = before.length + after.length;
  if (size > (created ? MAX_PREVIEW_CHARS : MAX_INPUT_CHARS)) return null;
  const plan = { file, before, after, created };
  if (size <= 96 * 1024 && fitsLines(before, after, 1200)) {
    try { return buildPreview(plan); } catch { return null; } // preview failure cannot undo a successful write
  }
  if (pending.length >= 4) return null;
  return new Promise((resolve) => {
    try {
      clearTimeout(idle);
      const w = worker ??= start();
      w.ref();
      pending.push({ resolve, timer: setTimeout(() => stop(w), 2000) });
      w.postMessage(plan);
    } catch {
      if (worker) stop(worker);
      resolve(null);
    }
  });
}

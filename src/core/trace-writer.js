// One writer for all sessions (including successive runtimes writing the same file). Only
// serialized JSONL crosses the thread boundary. At most one batch in flight and one forming;
// count both against the budget so a slow disk cannot grow the worker's message queue.
import { Worker } from 'node:worker_threads';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_RECORDS = 16_384;
const BATCH_MS = 10;
let pending, writing, timer, worker;

// A shared completion promise per batch, not one promise or timer per record. Under pressure
// drop new disk records, never block the agent or displace records already promised to flush().
export function enqueueTrace(file, maxBytes, line) {
  if ((pending?.count || 0) + (writing?.count || 0) >= MAX_RECORDS) return;
  const bytes = Buffer.byteLength(line);
  let rows = pending?.files.get(file);
  const cost = bytes + (rows ? 0 : Buffer.byteLength(file));
  if ((pending?.bytes || 0) + (writing?.bytes || 0) + cost > MAX_BYTES) return;
  if (!pending) {
    pending = { ...Promise.withResolvers(), files: new Map(), count: 0, bytes: 0 };
    if (!writing) timer = setTimeout(send, BATCH_MS);
  }
  if (!rows) pending.files.set(file, rows = []);
  rows.push({ line, bytes, maxBytes });
  pending.bytes += cost;
  pending.count++;
  return pending.promise;
}

export function flushTrace(written) {
  if (written && written === pending?.promise) send();
  return written ?? Promise.resolve();
}

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./trace-worker.js', import.meta.url), { execArgv: [] });
    worker.on('message', complete);
    worker.on('error', () => {}); // followed by exit; never replay a possibly partially written batch
    worker.on('exit', () => {
      worker = null;
      if (writing) complete();
    });
  }
  return worker;
}

function send() {
  if (writing) return; // complete() will send the next batch
  clearTimeout(timer);
  writing = pending;
  pending = null;
  try {
    const target = getWorker();
    target.ref(); // natural process exit waits until the last batch is finished
    target.postMessage({ files: writing.files });
    writing.files = null;
  } catch { complete(); }
}

function complete() {
  writing.resolve();
  writing = null;
  if (pending) send();
  else worker?.unref();
}

// process.exit() (including a restart) skips beforeExit and cannot run callbacks. Send only
// the unsent tail, then wait for a fence on the same FIFO as any in-flight write. No replay,
// competing synchronous append or dependence on the main event loop to acknowledge it.
process.once('exit', () => {
  if (!writing && !pending) return;
  try {
    const fence = new Int32Array(new SharedArrayBuffer(4));
    getWorker().postMessage({ files: pending?.files, fence });
    Atomics.wait(fence, 0, 0, 1000);
  } catch { /* best effort even if workers are unavailable */ }
});

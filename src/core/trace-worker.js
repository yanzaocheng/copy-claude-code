// Disk operations are synchronous only on this dedicated thread, never in the agent or web
// console. Stat once per file per batch, append once per rotation segment.
import fs from 'node:fs';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';

function write(file, rows) {
  const existing = fs.statSync(file, { throwIfNoEntry: false });
  if (!existing) fs.mkdirSync(path.dirname(file), { recursive: true });
  else if (!existing.isFile()) return;
  let size = existing?.size || 0;
  let text = '';
  for (const { line, bytes, maxBytes } of rows) {
    // As before, the record crossing the limit stays in the old file. Rotate BEFORE the
    // following record, even if both arrived in the same batch. rename replaces the old .1.
    if (size >= maxBytes) {
      if (text) fs.appendFileSync(file, text);
      text = '';
      try { fs.renameSync(file, `${file}.1`); } catch { /* still append; retry next batch */ }
      size = 0;
    }
    text += line;
    size += bytes;
  }
  if (text) fs.appendFileSync(file, text);
}

parentPort.on('message', ({ files, fence }) => {
  for (const [file, rows] of files || []) {
    try { write(file, rows); } catch { /* a broken path must not affect other sessions */ }
  }
  if (fence) {
    Atomics.store(fence, 0, 1);
    Atomics.notify(fence, 0);
  } else parentPort.postMessage(null);
});

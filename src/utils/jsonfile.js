// Files written whole or not at all: written aside and renamed over the old one, so that another process reading at
// the same moment (the sessions read each other's files at any time) and a crash or a full disk never see half a
// file. The temporary name has the pid in it: two processes writing the same file do not write into each other's.

import fs from 'node:fs';
import path from 'node:path';

// `mode`: of a new file (0o600 for what holds a key or a token).
export function writeFileAtomic(file, data, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* not there */ }
    throw e;
  }
}

// `pretty`: indented, for a file people read or edit.
export function writeJson(file, value, { pretty = false, mode } = {}) {
  writeFileAtomic(file, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), { mode });
}

// The file's JSON, or `fallback` when it is missing or not JSON. A BOM in front is skipped (Windows PowerShell's
// Set-Content -Encoding UTF8 writes one).
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

// The input history of a project (the up arrow in the input box): kept in one file for all projects.

import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from '../config.js';
import { writeFileAtomic } from '../utils/jsonfile.js';

const HISTORY_FILE = path.join(CONFIG_DIR, 'history.jsonl');
const HISTORY_KEEP = 500; // entries a project's history loads (and keeps, see loadHistory)
const HISTORY_PRUNE_CHARS = 5_000_000;
const HISTORY_PASTE_CHARS = 100_000; // pasted text kept with an entry in the file, at most (images are not kept)

// The input history of the project, oldest first: the text, or {text, parts} with the pasted text and quotes its
// placeholders stand for (see Editor.submit). A file past HISTORY_PRUNE_CHARS is written again with the last
// HISTORY_KEEP entries of each project: it grew for good (every message of every project), read whole at each start.
export function loadHistory(cwd) {
  let text;
  try { text = fs.readFileSync(HISTORY_FILE, 'utf8'); } catch { return []; }
  const entries = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && typeof e.display === 'string');
  if (text.length > HISTORY_PRUNE_CHARS) pruneHistory(entries);
  return entries.filter((e) => e.project === cwd).slice(-HISTORY_KEEP).map((e) => (Array.isArray(e.pastes) && e.pastes.length
    ? { text: e.display, parts: { pastes: e.pastes, quotes: Array.isArray(e.quotes) ? e.quotes : [] } }
    : e.display));
}

function pruneHistory(entries) {
  const count = new Map();
  const keep = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const n = count.get(entries[i].project) || 0;
    if (n >= HISTORY_KEEP) continue;
    count.set(entries[i].project, n + 1);
    keep.push(entries[i]);
  }
  // whole or not at all; an entry another window adds meanwhile may be lost, which costs an up-arrow
  try { writeFileAtomic(HISTORY_FILE, keep.reverse().map((e) => JSON.stringify(e)).join('\n') + '\n'); } catch { /* pruned another time */ }
}

export function appendHistory(cwd, text, parts = null) {
  const entry = { display: text, project: cwd, timestamp: Date.now() };
  const pastes = (parts?.pastes || []).filter(([label]) => text.includes(label));
  if (pastes.length && pastes.reduce((n, [, content]) => n + String(content).length, 0) <= HISTORY_PASTE_CHARS) {
    entry.pastes = pastes;
    if (parts.quotes?.length) entry.quotes = parts.quotes;
  }
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.appendFileSync(HISTORY_FILE, JSON.stringify(entry) + '\n');
  } catch { /* ignore */ }
}

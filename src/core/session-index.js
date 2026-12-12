// One disposable index per project, shared by --continue, /resume and the console. Never a
// source for resuming a conversation: it knows only the fields shown in a list.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJson } from '../utils/jsonfile.js';
import { firstUserText, parseRecord, readLines, readLinesSync, versionOf } from './session-reader.js';

const INDEX = 'sessions-index.json';
// Copy clipped strings: a short V8 slice can otherwise pin the entire prompt in the list.
const text = (v, max = 500) => typeof v === 'string' && v.trim()
  ? Buffer.from(v.slice(0, max), 'utf16le').toString('utf16le') : null;

function summary(previous, stamp) {
  const state = previous || { count: 0, name: null, topic: null, prompt: null, firstPrompt: null, cwd: null, created: null, cost: 0 };
  const s = { ...state, ...stamp, offset: stamp.size };
  function visit(line, offset, terminated) {
    const e = parseRecord(line);
    // A valid last record without LF counts (legacy files). Rebuild on its next change;
    // a torn record, on the other hand, can be retried from its first byte.
    if (!terminated) s.offset = e ? 0 : offset;
    if (!e) return;
    if (e.type === 'meta') {
      if ('cwd' in e) s.cwd = typeof e.cwd === 'string' && e.cwd.length <= 32768 ? e.cwd : null;
      if ('created' in e) s.created = typeof e.created === 'number' ? e.created : text(e.created, 80);
      if ('name' in e) s.name = text(e.name);
      if ('topic' in e) s.topic = text(e.topic);
      if ('firstPrompt' in e) s.firstPrompt = text(e.firstPrompt);
      if ('cost' in e) s.cost = Number.isFinite(+e.cost) && +e.cost > 0 ? +e.cost : 0;
    } else if (e.type === 'message') {
      s.count++;
      if (!s.prompt && e.message.role === 'user') s.prompt = text(firstUserText(e.message));
    } else if (e.type === 'reset') {
      s.count = e.messages.length;
      if (!s.prompt) for (const m of e.messages) if (m?.role === 'user' && (s.prompt = text(firstUserText(m)))) break;
    }
  }
  return { s, visit };
}

// A replacement (including compaction), shrink or same-length edit isn't an append. For
// truncate-and-regrow in place, also check a small sample at both ends of the old file.
function canAppend(prev, st) {
  return prev?.identity === st.identity && st.size > prev.size && prev.offset > 0 && prev.offset <= prev.size;
}
function samples(size) {
  return size <= 2048 ? [[0, size]] : [[0, 1024], [size - 1024, 1024]];
}
function guardSync(fd, size) {
  const hash = crypto.createHash('sha256');
  for (const [pos, n] of samples(size)) {
    const buf = Buffer.alloc(n);
    if (fs.readSync(fd, buf, 0, n, pos) !== n) throw new Error('Conversation changed');
    hash.update(buf);
  }
  return hash.digest('base64');
}
async function guard(handle, size) {
  const hash = crypto.createHash('sha256');
  for (const [pos, n] of samples(size)) {
    const buf = Buffer.alloc(n);
    if ((await handle.read(buf, 0, n, pos)).bytesRead !== n) throw new Error('Conversation changed');
    hash.update(buf);
  }
  return hash.digest('base64');
}

function updateSync(file, prev) {
  const st = versionOf(fs.statSync(file, { bigint: true }));
  if (prev?.version === st.version) return prev;
  const fd = fs.openSync(file, 'r');
  try {
    const from = canAppend(prev, st) && prev.guard === guardSync(fd, prev.size) ? prev : null;
    const { s, visit } = summary(from, st);
    readLinesSync(fd, from?.offset || 0, st.size, visit);
    s.guard = guardSync(fd, st.size);
    if (versionOf(fs.fstatSync(fd, { bigint: true })).version !== st.version) s.unstable = true;
    return s;
  } finally { fs.closeSync(fd); }
}

async function update(file, prev) {
  const st = versionOf(await fs.promises.stat(file, { bigint: true }));
  if (prev?.version === st.version) return prev;
  const handle = await fs.promises.open(file, 'r');
  try {
    const from = canAppend(prev, st) && prev.guard === await guard(handle, prev.size) ? prev : null;
    const { s, visit } = summary(from, st);
    await readLines(handle, from?.offset || 0, st.size, visit);
    s.guard = await guard(handle, st.size);
    if (versionOf(await handle.stat({ bigint: true })).version !== st.version) s.unstable = true;
    return s;
  } finally { await handle.close(); }
}

function parseIndex(raw) {
  const index = JSON.parse(raw);
  return index?.format === 2 && index.files && typeof index.files === 'object' ? index.files : {};
}
function entry(index, name) {
  const e = index[name];
  if (!e || typeof e.version !== 'string' || typeof e.identity !== 'string' || typeof e.guard !== 'string'
    || !Number.isSafeInteger(e.count) || e.count < 0 || !Number.isFinite(e.mtime) || !Number.isFinite(e.cost)
    || !Number.isSafeInteger(e.size) || !Number.isSafeInteger(e.offset) || e.offset < 0 || e.offset > e.size) return null;
  for (const key of ['name', 'topic', 'firstPrompt', 'prompt', 'cwd']) {
    if (e[key] !== null && (typeof e[key] !== 'string' || e[key].length > (key === 'cwd' ? 32768 : 500))) return null;
  }
  return e;
}
function row(file, s) {
  const { cwd, created, name, topic, count, size, mtime, cost } = s;
  const firstPrompt = s.firstPrompt || s.prompt;
  return { id: path.basename(file, '.jsonl'), dir: path.basename(path.dirname(file)), file, cwd, created, name, topic,
    firstPrompt, title: name || topic || firstPrompt || '(no prompt)', count, size, mtime, cost };
}

// For moving one file to the trash (including an empty one), without rescanning its siblings.
export function sessionSummarySync(file) {
  let index = {};
  try { index = parseIndex(fs.readFileSync(path.join(path.dirname(file), INDEX), 'utf8')); } catch { /* rebuild */ }
  return row(file, updateSync(file, entry(index, path.basename(file))));
}

function listing(dir, index) {
  const files = {};
  const rows = [];
  let changed = false;
  function add(name, s) {
    if (s.count) rows.push(row(path.join(dir, name), s));
    if (s.unstable) {
      // Don't publish a mixed snapshot, or throw away a useful cursor just because
      // another message arrived during the scan.
      if (index[name]) files[name] = index[name];
      return;
    }
    files[name] = s;
    if (s !== index[name]) changed = true;
  }
  function result() {
    const dirty = changed || Object.keys(index).length !== Object.keys(files).length;
    return { rows, save: dirty ? { format: 2, files } : null };
  }
  return { add, result };
}

export function listProjectSync(dir) {
  const file = path.join(dir, INDEX);
  let names, index = {};
  try { names = fs.readdirSync(dir); } catch { return []; }
  try { index = parseIndex(fs.readFileSync(file, 'utf8')); } catch { /* rebuild */ }
  const list = listing(dir, index);
  for (const name of names) if (name.endsWith('.jsonl')) {
    try { list.add(name, updateSync(path.join(dir, name), entry(index, name))); } catch { /* gone */ }
  }
  const { rows, save } = list.result();
  if (save) try { writeJson(file, save); } catch { /* read-only project */ }
  return rows;
}

export async function listProject(dir) {
  const file = path.join(dir, INDEX);
  let names, index = {};
  try { names = await fs.promises.readdir(dir); } catch { return []; }
  try { index = parseIndex(await fs.promises.readFile(file, 'utf8')); } catch { /* rebuild */ }
  const list = listing(dir, index);
  for (const name of names) if (name.endsWith('.jsonl')) {
    try { list.add(name, await update(path.join(dir, name), entry(index, name))); } catch { /* gone */ }
  }
  const { rows, save } = list.result();
  if (save) {
    // Another window or listing can race this one. A lost update costs a recheck, never half an index.
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(save));
      await fs.promises.rename(tmp, file);
    } catch { await fs.promises.rm(tmp, { force: true }).catch(() => {}); }
  }
  return rows;
}

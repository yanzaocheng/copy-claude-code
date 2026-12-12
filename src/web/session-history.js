// The page asks for a transcript, then its pictures and tool results separately. Keep one
// small transcript briefly. For a large one keep only bounded byte ranges, not the messages.
import fs from 'node:fs';
import { SessionStore } from '../core/session.js';
import { parseRecord, readLines, versionOf } from '../core/session-reader.js';

const SMALL = 2 * 1024 * 1024;
const MAX_BLOCKS = 4096;
let last = null;
let loading = null;

function* blocks(messages) {
  for (const m of messages) {
    if (m?.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) if (b?.type === 'image' || b?.type === 'tool_result') yield b;
  }
}

function ranges() {
  const byKey = new Map(); // image number or tool id -> [line start, line end, block within line]
  let images = 0, full = false;
  function visit(e, start, length) {
    if (e.type === 'reset') { byKey.clear(); images = 0; full = false; }
    if (full) return;
    let i = 0;
    for (const b of blocks(e.type === 'reset' ? e.messages : [e.message])) {
      const key = b.type === 'image' ? images++ : b.tool_use_id;
      if (byKey.size >= MAX_BLOCKS || (b.type === 'tool_result' && (typeof key !== 'string' || key.length > 256))) {
        full = true; // fall back to a fresh read rather than serve a superseded tool result
        break;
      }
      byKey.set(key, [start, start + length, i++]);
    }
  }
  return { visit, result: () => full ? null : byKey };
}

async function stamp(file) { return versionOf(await fs.promises.stat(file, { bigint: true })); }

export async function loadSession(file) {
  const st = await stamp(file);
  if (last?.file === file && last.version === st.version && last.loaded) return { loaded: last.loaded, st };
  if (loading?.file === file && loading.version === st.version) return loading.work;
  const offsets = st.size > SMALL ? ranges() : null;
  const work = (async () => {
    const loaded = await SessionStore.loadAsync(file, offsets?.visit);
    const now = await stamp(file);
    if (now.version === st.version && loading?.work === work) {
      clearTimeout(last?.timer);
      last = { file, version: st.version, loaded: offsets ? null : loaded, ranges: offsets?.result(),
        timer: setTimeout(expire, 30_000).unref() };
    }
    return { loaded, st };
  })();
  loading = { file, version: st.version, work };
  try { return await work; } finally { if (loading?.work === work) loading = null; }
}

function expire() { last = null; }

export async function sessionBlock(file, key) {
  const st = await stamp(file);
  if (last?.file === file && last.version === st.version && last.ranges) {
    const range = last.ranges.get(key);
    if (!range) return null;
    const [start, end, index] = range;
    const handle = await fs.promises.open(file, 'r');
    try {
      if (versionOf(await handle.stat({ bigint: true })).version === st.version) {
        let record;
        await readLines(handle, start, end, (line) => { record = parseRecord(line); });
        if (record && versionOf(await handle.stat({ bigint: true })).version === st.version) {
          let i = 0;
          for (const b of blocks(record.type === 'reset' ? record.messages : [record.message])) if (i++ === index) return b;
        }
      }
    } finally { await handle.close(); }
  }
  const { loaded } = await loadSession(file);
  let images = 0, result = null;
  for (const b of blocks(loaded.messages)) {
    if (b.type === 'image') { if (images++ === key) return b; }
    else if (b.tool_use_id === key) result = b;
  }
  return result;
}

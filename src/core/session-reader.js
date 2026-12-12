// JSONL byte ranges. Split before decoding (a UTF-8 character may cross a read), and keep only
// the current line across chunks. A reset can itself be much larger than a chunk.
import fs from 'node:fs';

const CHUNK = 64 * 1024;

// Use bigint stats: on Windows even an inode need not fit in a JS number.
export function versionOf(st) {
  const identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
  return { identity, version: `${identity}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`, size: Number(st.size), mtime: Number(st.mtimeNs) / 1e6 };
}

function splitter(start, visit) {
  let parts = [];
  let offset = start;
  return (buf, final) => {
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0 && !final) {
        parts.push(buf.subarray(pos));
        break;
      }
      let line = buf.subarray(pos, nl < 0 ? buf.length : nl);
      if (parts.length) {
        parts.push(line);
        line = Buffer.concat(parts);
        parts = [];
      }
      if (line.length && visit(line, offset, nl >= 0) === false) return false;
      offset += line.length + 1;
      if (nl < 0) break;
      pos = nl + 1;
    }
    return true;
  };
}

export function readLinesSync(fd, start, end, visit) {
  const feed = splitter(start, visit);
  while (start < end) {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, end - start));
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    if (!n) throw new Error('Conversation truncated while reading');
    start += n;
    if (!feed(buf.subarray(0, n), start === end)) break;
  }
}

export async function readLines(handle, start, end, visit) {
  const feed = splitter(start, visit);
  while (start < end) {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, end - start));
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    if (!bytesRead) throw new Error('Conversation truncated while reading');
    start += bytesRead;
    if (!feed(buf.subarray(0, bytesRead), start === end)) break;
  }
}

export function parseRecord(line) {
  let e;
  try { e = JSON.parse(line.toString('utf8')); } catch { return null; } // torn write
  if (e?.type === 'reset' && !Array.isArray(e.messages)) return null;
  if (e?.type === 'message' && (!e.message || typeof e.message !== 'object')) return null;
  return e;
}

export function firstUserText(message) {
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  if (!Array.isArray(blocks)) return null;
  const t = blocks.find((b) => b?.type === 'text' && typeof b.text === 'string' && !b.text.startsWith('<system-reminder>') && !b.text.startsWith('['));
  if (!t) return null;
  // a command of bash mode (!cmd): the command, as it was typed
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(t.text);
  return (bash ? `! ${bash[1]}` : t.text).replace(/\s+/g, ' ').trim().slice(0, 100);
}

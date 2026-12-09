// A dropped path is text for the draft, never a command or a URL to open. Only a shortcut is read, in the browser.
import { shortcutTarget, MAX_SHORTCUT_BYTES } from './shortcut-target.js';

const MAX_ITEMS = 16;
const leaf = (p) => p.split(/[\\/]/).pop();
function absolute(p) {
  if (typeof p !== 'string' || !p || p.length > 32767 || /[\x00-\x1f\x7f]/.test(p)) return null;
  if (/^[a-z]:[\\/]/i.test(p)) {
    const path = p.replace(/\//g, '\\');
    return /^[a-z]:\\fakepath\\/i.test(path) ? null : path;
  }
  if (/^\\\\(?![.?]\\)[^\\/]+\\[^\\/]+/.test(p)) return p;
  return /^\/(?!\/)/.test(p) ? p : null;
}
function pathFromText(line) {
  const s = line.trim().replace(/^"(.*)"$/, '$1');
  if (!/^file:\//i.test(s)) return absolute(s);
  try {
    const u = new URL(s);
    if (u.username || u.password || u.port || u.search || u.hash || /%(2f|5c)/i.test(u.pathname)) return null;
    const path = decodeURIComponent(u.pathname);
    if (u.hostname && u.hostname !== 'localhost') return absolute(`\\\\${u.hostname}${path.replace(/\//g, '\\')}`);
    return absolute(/^\/[a-z]:\//i.test(path) ? path.slice(1) : path);
  } catch { return null; }
}
function textPaths(dt, type) {
  let text;
  try { text = dt.getData(type); } catch { return []; }
  if (!text || text.length > 65536) return [];
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !(type === 'text/uri-list' && l.startsWith('#')));
  const paths = lines.map(pathFromText);
  return paths.every(Boolean) ? paths : []; // don't hijack an ordinary dragged selection or web link
}

// Read DataTransfer synchronously: its files and strings are protected again once the drop event returns.
export function captureDrop(dt) {
  if (!dt) return null;
  const files = Array.from(dt.files || []);
  const uris = textPaths(dt, 'text/uri-list');
  const paths = uris.length ? uris : textPaths(dt, 'text/plain');
  if (!files.length && !paths.length) return null;
  const count = files.length || paths.length;
  return { files: files.slice(0, MAX_ITEMS), paths: paths.slice(0, MAX_ITEMS), skipped: Math.max(0, count - MAX_ITEMS) };
}

// `desktopLookup` is supplied only by a loopback Windows console. It gets metadata, never file contents.
export async function resolveDrop({ files, paths, skipped }, desktopLookup) {
  if (!files.length) return { paths, images: [], missing: 0, skipped };
  const images = [], results = [], pending = [];
  for (const f of files) {
    if (f.type.startsWith('image/') && !/\.lnk$/i.test(f.name)) { images.push(f); continue; }
    const i = results.length;
    const matching = paths.filter((p) => p.startsWith('/') ? leaf(p) === f.name : leaf(p)?.toLowerCase() === f.name.toLowerCase());
    results.push(absolute(f.path) || (matching.length === 1 ? matching[0] : null));
    const link = /\.lnk$/i.test(f.name);
    if (link && f.size > 0 && f.size <= MAX_SHORTCUT_BYTES) {
      try {
        const target = absolute(shortcutTarget(new Uint8Array(await f.arrayBuffer())));
        if (target) { results[i] = target; continue; }
      } catch { /* a locked or unsupported shortcut may still have a path provided by the desktop */ }
    }
    if (!results[i] || link) pending.push({ i, name: f.name, size: f.size, lastModified: f.lastModified });
  }
  if (desktopLookup && pending.length) {
    try {
      const matched = await desktopLookup(pending.map(({ name, size, lastModified }) => ({ name, size, lastModified })));
      if (Array.isArray(matched) && matched.length === pending.length) {
        pending.forEach(({ i }, k) => { results[i] = absolute(matched[k]) || results[i]; });
      }
    } catch { /* the browser fallback below also works without the desktop helper */ }
  }
  return { images, paths: results.filter(Boolean), missing: results.filter((p) => !p).length, skipped };
}

export function pathInsertion(text, from, to, paths) {
  const joined = paths.map((p) => /[\s"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p).join(' ');
  return (/\S$/.test(text.slice(0, from)) ? ' ' : '') + joined + (/^\S/.test(text.slice(to)) ? ' ' : '');
}

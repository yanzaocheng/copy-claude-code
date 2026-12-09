// Read the stored local target, not the result of asking Windows to resolve or run a link.
// MS-SHLLINK: ShellLinkHeader, [LinkTargetIDList], LinkInfo, [StringData], [ExtraData].
export const MAX_SHORTCUT_BYTES = 1024 * 1024;
const HEADER = 0x4c;
const CLSID = [0x01, 0x14, 0x02, 0x00, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46];
const MAX_PATH_CHARS = 32767;
const strict = { fatal: true, ignoreBOM: true };
const utf16 = new TextDecoder('utf-16le', strict);
const utf8 = new TextDecoder('utf-8', strict);
const nonAscii = /[^\x00-\x7f]/;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;

function validParts(s) {
  return s.split('\\').every(p => p.length && p.length <= 255 && !/[ .]$/.test(p) &&
    !/[\x00-\x1f\x7f-\x9f<>:"/|?*]/.test(p) && !deviceName.test(p));
}

function localTarget(base, suffix) {
  if (base.length > MAX_PATH_CHARS || suffix.length > MAX_PATH_CHARS || !/^[a-z]:\\/i.test(base)) return null;
  // Allow the root or a directory with a final separator, but not empty interior components.
  const rest = base.slice(3);
  if (rest && !validParts(rest.endsWith('\\') ? rest.slice(0, -1) : rest)) return null;
  if (suffix) {
    // A single join separator is common; never reinterpret an absolute/namespace suffix as a child.
    if (/^\\(?:\\|(?:Device|DosDevices|GLOBALROOT|SystemRoot)\\)/i.test(suffix)) return null;
    if (suffix.startsWith('\\')) suffix = suffix.slice(1);
    if (!validParts(suffix)) return null;
    if (!base.toLowerCase().endsWith('\\' + suffix.toLowerCase())) {
      base += (base.endsWith('\\') ? '' : '\\') + suffix;
    }
  }
  return base.length <= MAX_PATH_CHARS && !/%[^%]+%/.test(base) ? base : null;
}

// A field is either trustworthy text (UTF-16 or 7-bit ASCII), or undecoded ANSI bytes.
function linkInfo(info) {
  const view = new DataView(info.buffer, info.byteOffset, info.byteLength);
  const u32 = at => view.getUint32(at, true);
  const header = u32(4), flags = u32(8);
  if ((header !== 0x1c && header < 0x24) || header > info.length || (flags !== 1 && flags !== 3)) return null;
  const vol = u32(12), base = u32(16), net = u32(20), suffix = u32(24);
  const wideBase = header >= 0x24 ? u32(28) : 0, wideSuffix = header >= 0x24 ? u32(32) : 0;
  if (!vol || !base || !suffix || Boolean(net) !== Boolean(flags & 2)) return null;
  const starts = [vol, base, net, suffix, wideBase, wideSuffix].filter(Boolean).sort((a, b) => a - b);
  if (starts[0] < header || starts.at(-1) >= info.length || new Set(starts).size !== starts.length) return null;
  const limit = at => starts[starts.indexOf(at) + 1] ?? info.length;
  const fits = (at, min) => limit(at) - at >= min && u32(at) >= min && u32(at) <= limit(at) - at;
  if (!fits(vol, 0x11) || (net && !fits(net, 0x14))) return null;

  function terminated(at, width) {
    const end = limit(at);
    for (let i = at; i + width <= end; i += width) {
      if (info[i] === 0 && (width === 1 || info[i + 1] === 0)) return info.subarray(at, i);
    }
    throw new RangeError('Unterminated LinkInfo field');
  }
  function field(ansiAt, wideAt) {
    const ansi = terminated(ansiAt, 1);
    if (wideAt) return utf16.decode(terminated(wideAt, 2));
    return ansi.every(b => b < 0x80) ? utf8.decode(ansi) : ansi;
  }
  return [field(base, wideBase), field(suffix, wideSuffix)];
}

function decodedTarget(base, suffix, relative, workingDir) {
  if (typeof base === 'string' && typeof suffix === 'string') return localTarget(base, suffix);
  // ANSI has no code-page tag. Some Windows writers only store the original Unicode spelling
  // in RELATIVE_PATH. Use it as *evidence*, never as a target or as a path to resolve. A codec
  // succeeding is NOT sufficient: every ambiguous component must match the independent text.
  const witness = relative?.replace(/^(?:\.{1,2}\\)+/, '');
  if (!witness || !nonAscii.test(witness) || !validParts(witness)) return null;
  // An exact Unicode WorkingDir can corroborate an otherwise ambiguous directory prefix too.
  // Neither StringData field supplies any part of the path: it must decode out of LinkInfo.
  const dir = workingDir && (workingDir.endsWith('\\') ? workingDir : workingDir + '\\');
  for (const encoding of ['utf-8', 'gbk', 'gb18030', 'big5', 'windows-1252', 'shift_jis', 'euc-kr']) {
    try {
      const decoder = new TextDecoder(encoding, strict);
      const decode = v => typeof v === 'string' ? v : decoder.decode(v);
      const path = localTarget(decode(base), decode(suffix));
      if (!path?.endsWith('\\' + witness)) continue;
      const verified = Math.max(typeof base === 'string' ? base.length : 0, dir && path.startsWith(dir) ? dir.length : 0);
      if (!nonAscii.test(path.slice(verified, -witness.length))) return path;
    } catch { /* Invalid bytes or an unavailable legacy decoder. */ }
  }
  return null;
}

/** Uint8Array (including a subview) or ArrayBuffer -> absolute drive-letter path or null. */
export function shortcutTarget(input) {
  try {
    const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
    if (!bytes || bytes.byteLength < HEADER || bytes.byteLength > MAX_SHORTCUT_BYTES) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = at => view.getUint16(at, true), u32 = at => view.getUint32(at, true);
    if (u32(0) !== HEADER || !CLSID.every((b, i) => bytes[4 + i] === b)) return null;
    const flags = u32(20);
    // Require HasLinkInfo; reject ForceNoLinkInfo, Expandable/Darwin/PreferEnvironment targets,
    // local ID lists for UNC targets, and unknown high flag bits. IsUnicode is for StringData only.
    if (!(flags & 2) || flags & (0x100 | 0x200 | 0x1000 | 0x02000000 | 0x04000000 | 0xf8000000)) return null;
    if (u16(66) || u32(68) || u32(72)) return null; // reserved ShellLinkHeader fields

    let at = HEADER;
    if (flags & 1) {
      const end = at + 2 + u16(at);
      at += 2;
      if (end < at + 2 || end > bytes.length || u16(end - 2) !== 0) return null;
      while (at < end - 2) { // Size-framed ItemIDs, then the two-byte TerminalID. Don't resolve PIDLs.
        const n = u16(at);
        if (n < 2 || at + n > end - 2) return null;
        at += n;
      }
      at = end;
    }
    const size = u32(at);
    if (size < 0x1c || size > bytes.length - at) return null;
    const fields = linkInfo(bytes.subarray(at, at + size));
    if (!fields) return null;
    at += size;

    let relative, workingDir;
    const unicode = Boolean(flags & 0x80);
    const needEvidence = unicode && fields.some(field => typeof field !== 'string');
    for (const bit of [4, 8, 16, 32, 64]) { // Name, RelativePath, WorkingDir, Arguments, IconLocation
      if (!(flags & bit)) continue;
      const n = u16(at) * (unicode ? 2 : 1);
      at += 2;
      if (n > bytes.length - at) return null;
      if (needEvidence && n <= 2 * MAX_PATH_CHARS) {
        if (bit === 8) relative = utf16.decode(bytes.subarray(at, at + n));
        if (bit === 16) workingDir = utf16.decode(bytes.subarray(at, at + n));
      }
      at += n; // never interpret arguments, icon or display name
    }
    // No ExtraData is needed. If present, check its framing, not the metadata payloads.
    if (at < bytes.length) {
      while (u32(at) >= 4) {
        const n = u32(at);
        if (n < 8 || n > bytes.length - at) return null;
        const signature = u32(at + 4);
        if (signature === 0xa0000001 || signature === 0xa0000006) return null; // environment / Darwin
        at += n;
      }
      if (at + 4 !== bytes.length) return null;
    }
    return decodedTarget(...fields, relative, workingDir);
  } catch { return null; } // truncated integers, invalid UTF-16, detached buffers, etc.
}

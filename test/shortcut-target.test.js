import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shortcutTarget, MAX_SHORTCUT_BYTES } from '../src/web/js/shortcut-target.js';

const word = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const end = Buffer.alloc(4);
const pidl = Buffer.from([4, 0, 0x31, 1, 0, 0]); // opaque ItemID + TerminalID
const example = 'C:\\Program Files\\Example\\run.exe';

function info({ base = example, suffix = '', wideBase, wideSuffix, shared = false } = {}) {
  const extended = wideBase !== undefined || wideSuffix !== undefined;
  const h = Buffer.alloc(extended ? 0x24 : 0x1c), chunks = [h];
  let at = h.length;
  function put(offset, data) { h.writeUInt32LE(at, offset); chunks.push(data); at += data.length; }
  const z = s => Buffer.concat([Buffer.from(s, 'latin1'), Buffer.alloc(1)]);
  const wz = s => Buffer.concat([Buffer.from(s, 'utf16le'), Buffer.alloc(2)]);
  h.writeUInt32LE(h.length, 4);
  h.writeUInt32LE(shared ? 3 : 1, 8);
  const vol = Buffer.alloc(17); // fixed drive, empty label
  vol.writeUInt32LE(vol.length); vol.writeUInt32LE(3, 4); vol.writeUInt32LE(16, 12);
  put(12, vol);
  put(16, z(base));
  if (shared) {
    const net = Buffer.concat([Buffer.alloc(20), z('\\\\server\\share')]);
    net.writeUInt32LE(net.length); net.writeUInt32LE(20, 8);
    put(20, net);
  }
  put(24, z(suffix));
  if (wideBase !== undefined) put(28, wz(wideBase));
  if (wideSuffix !== undefined) put(32, wz(wideSuffix));
  h.writeUInt32LE(at);
  return Buffer.concat(chunks);
}

function link(body = info(), { id, strings = {}, flags = 0, unicode = true, extra = end } = {}) {
  const header = Buffer.alloc(0x4c), chunks = [header];
  header.writeUInt32LE(header.length);
  Buffer.from('0114020000000000c000000000000046', 'hex').copy(header, 4);
  if (id) { flags |= 1; chunks.push(word(id.length), id); }
  if (body) { flags |= 2; chunks.push(body); }
  if (unicode) flags |= 0x80;
  for (const bit of [4, 8, 16, 32, 64]) {
    if (strings[bit] === undefined) continue;
    flags |= bit;
    const data = Buffer.from(strings[bit], unicode ? 'utf16le' : 'latin1');
    chunks.push(word(data.length / (unicode ? 2 : 1)), data);
  }
  header.writeUInt32LE(flags >>> 0, 20);
  return Buffer.concat([...chunks, extra]);
}

test('reads ASCII LinkInfo with or without an ID list; respects view and ArrayBuffer bounds', () => {
  assert.equal(shortcutTarget(Uint8Array.from(link()).buffer), example);
  const bytes = link(info(), { id: pidl, unicode: false });
  const backing = Buffer.concat([Buffer.alloc(17, 0xaa), bytes, Buffer.alloc(8)]);
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 17, bytes.length);
  assert.equal(shortcutTarget(view), example);
  assert.equal(shortcutTarget(view.subarray(0, -6)), null);
});

test('joins only a local base and a relative suffix, without repeating a complete component suffix', () => {
  for (const [base, suffix, expected] of [
    ['D:\\', 'file.txt', 'D:\\file.txt'],
    ['D:\\Tools\\', 'sub dir\\file.txt', 'D:\\Tools\\sub dir\\file.txt'],
    ['D:\\Tools', '\\bin\\x.exe', 'D:\\Tools\\bin\\x.exe'],
    ['D:\\Tools\\bin\\X.exe', 'BIN\\x.exe', 'D:\\Tools\\bin\\X.exe'],
    ['D:\\Tools\\MyApp', 'App', 'D:\\Tools\\MyApp\\App'],
  ]) assert.equal(shortcutTarget(link(info({ base, suffix, shared: true }))), expected);
});

test('prefers explicit Unicode offsets independently, even unaligned and without IsUnicode', () => {
  const body = info({ base: 'X', suffix: '?', wideBase: 'D:\\工具 𝄞', wideSuffix: '子目录\\编辑器.exe' });
  assert.equal(body.readUInt32LE(28) % 2, 1);
  assert.equal(shortcutTarget(link(body, { unicode: false })), 'D:\\工具 𝄞\\子目录\\编辑器.exe');
  assert.equal(shortcutTarget(link(info({ base: '?', wideBase: 'F:\\工具', suffix: 'app.exe' }))), 'F:\\工具\\app.exe');
  assert.equal(shortcutTarget(link(info({ base: 'C:\\dir', wideSuffix: '说明.txt' }))), 'C:\\dir\\说明.txt');
});

test('requires independent Unicode evidence before returning a non-ASCII ANSI spelling', () => {
  const name = Buffer.from('cabec0fd20cec4b8e52e747874', 'hex'); // CP936: 示例 文稿.txt
  const base = Buffer.concat([Buffer.from('D:\\Tools\\'), name]);
  const expected = 'D:\\Tools\\示例 文稿.txt';
  assert.equal(shortcutTarget(link(info({ base }))), null);
  assert.equal(shortcutTarget(link(info({ base }), { strings: { 8: '.\\其他.txt' } })), null);
  assert.equal(shortcutTarget(link(info({ base }), { strings: { 8: '..\\Tools\\示例 文稿.txt' } })), expected);
  assert.equal(shortcutTarget(link(info({ base: 'D:\\Tools\\', suffix: name }), { strings: { 8: '.\\示例 文稿.txt' } })), expected);
  // Knowing the basename doesn't identify the encoding of another directory in the path.
  const other = Buffer.concat([base, Buffer.from('\\'), name]);
  assert.equal(shortcutTarget(link(info({ base: other }), { strings: { 8: '.\\示例 文稿.txt' } })), null);
  const proof = { 8: '.\\示例 文稿.txt', 16: expected };
  assert.equal(shortcutTarget(link(info({ base: other }), { strings: proof })), expected + '\\示例 文稿.txt');
  assert.equal(shortcutTarget(link(info({ base: other }), { strings: { ...proof, 16: 'D:\\其他' } })), null);
  // Valid UTF-8 isn't a code-page tag either; arguments/icon are never Unicode evidence.
  const utf = Buffer.from('D:\\café.txt', 'utf8');
  assert.equal(shortcutTarget(link(info({ base: utf }), { strings: { 32: '.\\café.txt', 64: 'D:\\café.txt' } })), null);
});

test('does not resolve ID lists, relative paths, environment/installer links, or command lines', () => {
  const strings = { 4: 'Display name', 8: '.\\tool.exe', 16: 'C:\\Tools', 32: 'C:\\other.exe -x', 64: 'C:\\icon.exe,1' };
  assert.equal(shortcutTarget(link(null, { id: pidl, strings })), null);
  assert.equal(shortcutTarget(link(info({ base: 'tool.exe' }), { strings })), null);
  assert.equal(shortcutTarget(link(info(), { strings })), example);
  for (const flags of [0x100, 0x200, 0x1000, 0x2000000, 0x4000000, 0x80000000]) {
    assert.equal(shortcutTarget(link(info(), { flags })), null);
  }
});

test('rejects non-filesystem, device, unsafe and malformed path components', () => {
  for (const base of ['https://example.com', 'file:///C:/x', 'shell:AppsFolder', 'C:x', '\\root',
    '\\\\host\\share\\x', '\\\\?\\C:\\x', '\\\\.\\PhysicalDrive0', '\\??\\C:\\x', 'C:/x',
    '%ProgramFiles%\\tool.exe', 'C:\\%temp%\\x', 'C:\\a\\..\\b', 'C:\\.\\f', 'C:\\\\x',
    'C:\\file:stream', 'C:\\CON .txt', 'C:\\LPT¹', 'C:\\AUX\\x', 'C:\\x. ', 'C:\\a"b',
    'C:\\wild*card', 'C:\\bad\u0001char', 'C:\\bad\ud800.txt']) {
    assert.equal(shortcutTarget(link(info({ wideBase: base }))), null, JSON.stringify(base));
  }
  for (const suffix of ['D:\\x', '\\\\host\\x', '\\Device\\Volume1', '..\\x', 'x:1', 'a\\\\b', 'NUL.exe']) {
    assert.equal(shortcutTarget(link(info({ suffix }))), null, suffix);
  }
});

test('rejects bad headers, offsets and lengths, including reads crossing into the next field', () => {
  const start = 0x4c;
  for (const change of [
    b => b.writeUInt32LE(0x48), b => b[19] ^= 1, b => b.writeUInt16LE(1, 66),
    b => b.writeUInt32LE(0xffffffff, start), b => b.writeUInt32LE(0x18, start),
    b => b.writeUInt32LE(0x20, start + 4), b => b.writeUInt32LE(2, start + 8),
    b => b.writeUInt32LE(0, start + 12), b => b.writeUInt32LE(4, start + 16),
    b => b.writeUInt32LE(b.length - start, start + 24), b => b.writeUInt32LE(0xffffffff, start + 28),
    b => b.writeUInt32LE(0xffffffff, start + b.readUInt32LE(start + 12)),
    b => b[start + b.readUInt32LE(start + 24) - 1] = 65, // ANSI terminator missing, suffix is NUL
    b => b[start + b.readUInt32LE(start + 32) - 1] = 1, // UTF-16 terminator missing
  ]) {
    const b = link(info({ wideBase: example, wideSuffix: '' }));
    change(b); assert.equal(shortcutTarget(b), null);
  }
  for (const id of [Buffer.alloc(1), Buffer.from([1, 0, 0, 0]), Buffer.from([9, 0, 0, 0]), Buffer.from([1, 1])]) {
    assert.equal(shortcutTarget(link(info(), { id })), null);
  }
});

test('rejects every truncation of required data and malformed optional data', () => {
  const bytes = link(info({ wideBase: example }), { id: pidl, strings: { 4: 'name', 8: '.\\run.exe', 64: 'icon' }, extra: Buffer.alloc(0) });
  assert.equal(shortcutTarget(bytes), example);
  for (let n = 0; n < bytes.length; n++) assert.equal(shortcutTarget(bytes.subarray(0, n)), null, `prefix ${n}`);
  for (const extra of [Buffer.alloc(3), Buffer.alloc(5), Buffer.from([255, 0, 0, 0]),
    Buffer.from('08000000010000a000000000', 'hex')]) { // unflagged EnvironmentVariableDataBlock
    assert.equal(shortcutTarget(link(info(), { extra })), null);
  }
});

test('returns null, not an exception, for unrelated types, detached buffers or an oversized link', () => {
  const detached = new ArrayBuffer(128);
  structuredClone(detached, { transfer: [detached] });
  for (const input of [null, undefined, {}, [], 17, 'x.lnk', detached, new Uint16Array(80), new Uint8Array(0)]) {
    assert.equal(shortcutTarget(input), null);
  }
  const block = Buffer.alloc(MAX_SHORTCUT_BYTES);
  block.writeUInt32LE(block.length); block.writeUInt32LE(0xa0000009, 4);
  assert.equal(shortcutTarget(link(info(), { extra: Buffer.concat([block, end]) })), null);
});

test('reads shortcuts saved by the Windows shell for harmless temporary Unicode files', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'shortcut-target 示例-'));
  try {
    const lnk = join(dir, 'sample.lnk');
    for (const name of ['示例 文稿.txt', '示例 𝄞.txt']) {
      const target = join(dir, name);
      writeFileSync(target, 'test only');
      writeFileSync(lnk, '');
      // ShellLinkObject.Path supports Unicode. Save metadata only; never invoke or resolve the link.
      execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        $folder = (New-Object -ComObject Shell.Application).NameSpace($env:SHORTCUT_TEST_DIR)
        $link = $folder.ParseName('sample.lnk').GetLink
        $link.Path = $env:SHORTCUT_TEST_TARGET
        $link.WorkingDirectory = $env:SHORTCUT_TEST_DIR
        $link.Save()
      `], { env: { ...process.env, SHORTCUT_TEST_DIR: dir, SHORTCUT_TEST_TARGET: target }, windowsHide: true, timeout: 20000 });
      assert.equal(shortcutTarget(readFileSync(lnk)), target);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

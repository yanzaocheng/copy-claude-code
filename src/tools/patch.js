// Codex text patches. Plan the whole patch before touching the first file. A hunk, like a
// targeted Edit, must show exactly which text it replaces; Delete has no such proof.
import fs from 'node:fs';
import path from 'node:path';
import { displayPath, resolvePath } from '../utils/paths.js';
import { previewFile, splitLines } from '../utils/diff.js';
import { fileBytes, fileStanding, hashOf, mtime, readText, writeBytes } from './files.js';

const win = process.platform === 'win32';
const key = (file) => win ? file.toLowerCase() : file;
const MAX_BYTES = 8 * 1024 * 1024; // the plans for all files stay in memory together
const MAX_LINES = 100_000; // diff previews hold several objects per line
const prepared = Symbol('patch');

function lineCount(text) {
  let n = text && !text.endsWith('\n') ? 1 : 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    if (++n > MAX_LINES) break;
  }
  return n;
}

function parse(patch, cwd) {
  if (typeof patch !== 'string' || Buffer.byteLength(patch) > MAX_BYTES || !patch.isWellFormed() || /\0|\r(?!\n)/.test(patch)) {
    throw new Error('Expected a text patch of at most 8 MiB with LF or CRLF line endings.');
  }
  if (lineCount(patch) > MAX_LINES) throw new Error('Patch too long. Split it into smaller patches.');
  const lines = splitLines(patch.trim());
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch' || !lines.length) {
    throw new Error('Expected file operations between *** Begin Patch and *** End Patch.');
  }
  const files = [];
  const targets = new Set();
  for (let i = 0; i < lines.length;) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(lines[i]);
    if (!header) throw new Error(`Expected *** Add, Update or Delete File: path at patch line ${i + 2}. Moves are not supported.`);
    const [, action, name] = header;
    if (!name.trim() || name !== name.trim() || /[\\/]$|(?:^|[\\/])\.{1,2}$/.test(name)) throw new Error(`Invalid file path: ${name}`);
    if (win && /^[a-z]:(?![\\/])/i.test(name)) throw new Error(`Unsupported drive-relative path: ${name}`);
    const file = resolvePath(name, cwd);
    if (win && (!/^[a-z]:\\/i.test(file) || file.slice(3).split('\\').some((p) => /[. ]$|[<>:"|?*]|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)))) {
      throw new Error(`Unsupported Windows path: ${name}`);
    }
    if (targets.has(key(file))) throw new Error(`Repeated path: ${file}. Use multiple @@ hunks in one Update File.`);
    targets.add(key(file));
    if (targets.size > 100) throw new Error('At most 100 files per patch.');
    const start = ++i;
    while (i < lines.length && (!lines[i].startsWith('***') || lines[i] === '*** End of File')) i++;
    const body = lines.slice(start, i);
    if (action === 'Delete' && body.length) throw new Error(`${file}: Delete File takes no content.`);
    if (action === 'Add' && (!body.length || body.some((l) => !l.startsWith('+')))) throw new Error(`${file}: expected + lines for Add File.`);
    files.push({ action, file, body });
  }
  for (const { file } of files) {
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (targets.has(key(dir))) throw new Error(`${dir} cannot be both a file and a directory.`);
    }
  }
  return files;
}

// Pad the original with line boundaries, so even overlapping matches count and a substring of
// a line never matches. All hunks refer to that same original, not to earlier insertions.
function update(before, body) {
  const text = '\n' + before + (before && !before.endsWith('\n') ? '\n' : '');
  let cursor = 0;
  let result = '';
  for (let i = 0, n = 1; i < body.length; n++) {
    const title = body[i++];
    if (title !== '@@' && (!title.startsWith('@@ ') || /^@@ -\d/.test(title))) throw new Error(`Hunk ${n}: expected @@ or @@ exact anchor line.`);
    const old = [], next = [];
    while (i < body.length && /^[ +\-]/.test(body[i])) {
      const line = body[i++];
      if (line[0] !== '+') old.push(line.slice(1));
      if (line[0] !== '-') next.push(line.slice(1));
    }
    if (!old.length) throw new Error(`Hunk ${n}: include context or removed lines, not just additions.`);
    if (old.length === next.length && old.every((l, j) => l === next[j])) throw new Error(`Hunk ${n} makes no changes.`);
    const eof = body[i] === '*** End of File';
    if (eof && ++i !== body.length) throw new Error('*** End of File must end the last hunk.');
    let from = 0;
    if (title !== '@@') {
      const anchor = `\n${title.slice(3)}\n`;
      const at = text.indexOf(anchor);
      if (at < 0 || text.indexOf(anchor, at + 1) >= 0) throw new Error(`Hunk ${n}: @@ anchor must match exactly one line.`);
      from = at + anchor.length - 1;
    }
    const needle = `\n${old.join('\n')}\n`;
    const at = text.indexOf(needle, eof ? Math.max(from, text.length - needle.length) : from);
    if (at < 0) throw new Error(`Hunk ${n}: exact lines not found. Read the current file and check whitespace.`);
    if (text.indexOf(needle, at + 1) >= 0) throw new Error(`Hunk ${n}: ambiguous match. Include more context.`);
    if (at < cursor) throw new Error(`Hunk ${n}: hunks overlap or are out of order.`);
    result += text.slice(cursor, at) + (next.length ? '\n' + next.join('\n') : '');
    cursor = at + needle.length - 1;
  }
  result += text.slice(cursor, -1);
  const after = result ? result.slice(1) + (before.endsWith('\n') ? '\n' : '') : '';
  if (before === after) throw new Error('Update File makes no changes.');
  return after;
}

// In particular, a dangling symlink is not a missing file. Refuse aliases that could make two
// operations touch one target or make /rewind restore to a different place.
function inspect(file, action) {
  let writable = action === 'Add' || action === 'Delete';
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw new Error(`Not a plain directory: ${dir}`);
    if (parent && writable) {
      fs.accessSync(dir, fs.constants.W_OK);
      writable = false;
    }
    if (dir === path.dirname(dir)) {
      if (!parent) throw new Error(`Missing root: ${dir}`);
      break;
    }
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (action === 'Add') {
    if (stat) throw new Error('Add File will not overwrite an existing path.');
  } else if (!stat?.isFile() || stat.nlink !== 1) throw new Error('Expected an existing regular file without links.');
  return stat;
}

function plan({ patch }, ctx) {
  let remaining = MAX_BYTES;
  let lines = MAX_LINES;
  return parse(patch, ctx.cwd).map(({ file, action, body }) => {
    try {
      const stat = inspect(file, action);
      const prior = ctx.fileState.get(file);
      if (action === 'Add') {
        if (prior) throw new Error('Previously seen file disappeared; refusing to recreate it.');
        const after = body.map((l) => l.slice(1)).join('\n') + '\n';
        return { file, action, created: true, after, bytes: fileBytes(file, after, {}) };
      }
      remaining -= stat.size;
      if (remaining < 0) throw new Error('Existing files exceed 8 MiB in total. Split the patch.');
      const standing = fileStanding(file, ctx);
      const raw = fs.readFileSync(file);
      const hash = hashOf(raw);
      if (standing === 'modified' || (prior?.hash && prior.hash !== hash)) throw new Error('Modified since last read. Read the current file first.');
      const meta = readText(file, raw);
      const before = meta?.text.replace(/\r\n/g, '\n');
      if (!meta || meta.lossy || /[\0\r]/.test(before) || !fileBytes(file, before, meta).equals(raw)) {
        throw new Error('Not safely rewritable text. Binary, lossy and mixed line endings are unsupported.');
      }
      lines -= lineCount(before);
      if (lines < 0) throw new Error('Existing files exceed 100,000 lines in total. Split the patch.');
      const partial = !prior?.hash || !!prior.partial;
      if (action === 'Delete') {
        if (partial) throw new Error('Read the whole file before deleting it.');
        if (!ctx.checkpoints?.current?.files) throw new Error('Delete File requires an active /rewind checkpoint.');
        return { file, action, stat, hash, before, after: '' };
      }
      fs.accessSync(file, fs.constants.W_OK);
      const after = update(before, body);
      return { file, action, stat, hash, before, after, partial, bytes: fileBytes(file, after, meta) };
    } catch (e) { throw new Error(`${file}: ${e.message}`); }
  });
}

function recheck(p) {
  const stat = inspect(p.file, p.action);
  if (stat && (stat.dev !== p.stat.dev || stat.ino !== p.stat.ino || stat.size !== p.stat.size || hashOf(fs.readFileSync(p.file)) !== p.hash)) {
    throw new Error('File changed while preparing the patch. Read it again.');
  }
}

// Agent.runOne tracks single-file tools. Track here instead, immediately before each operation:
// a failed patch must not leave /rewind ready to delete somebody else's newly created file.
function apply(p, ctx) {
  const { file, action } = p;
  const store = ctx.checkpoints;
  const records = store?.current?.files;
  const count = records?.length;
  let started = false;
  try {
    recheck(p);
    store?.track(file);
    if (records) {
      const record = records.find((r) => key(r.path) === key(file));
      if (!record || record.skipped || (records.length > count && record.existed !== !!p.stat)) throw new Error('Cannot checkpoint this file for /rewind.');
    }
    if (action === 'Delete') {
      recheck(p);
      fs.unlinkSync(file);
      started = true;
      ctx.fileState.delete(file);
      return;
    }
    if (p.created) {
      recheck(p);
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const fd = fs.openSync(file, p.created ? 'wx' : 'r+');
    started = !!p.created;
    try {
      if (!p.created) {
        const stat = fs.fstatSync(fd);
        if (stat.dev !== p.stat.dev || stat.ino !== p.stat.ino) throw new Error('File replaced before write.');
        recheck(p);
      }
      started = true;
      const hash = writeBytes(fd, p.bytes);
      ctx.fileState.set(file, { mtimeMs: mtime(file), hash, partial: !!p.partial });
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (started) ctx.fileState.delete(file);
    else if (records?.length > count) {
      records.length = count;
      store.writeIndex();
    }
    throw new Error(`${file}: ${e.message}${started ? ' This file may be partially changed; inspect it.' : ''}`);
  }
}

export const ApplyPatchTool = {
  name: 'ApplyPatch',
  editsFiles: true,
  description: `Apply one or more exact text changes. Use literal lines, for example:
*** Begin Patch
*** Update File: src/a.js
@@
 unchanged context
-old
+new
*** Add File: b.txt
+hello
*** Delete File: obsolete.txt
*** End Patch
Paths are absolute or relative to cwd; one operation per path. Add never overwrites. Delete requires a full current Read and checkpoint. Update hunks (@@ or @@ exact preceding line) must match unique whole lines in original order without overlap. Prefix every line with space, - or +; include context for insertions. Optional *** End of File anchors the last hunk. No moves, links, fuzzy matches or numbered diffs. Prechecked, not atomic: on error check which files were applied.`,
  input_schema: { type: 'object', properties: { patch: { type: 'string' } }, required: ['patch'] },
  filePaths(input, ctx) { return parse(input.patch, ctx.cwd).map(({ file }) => file); },
  summarize(input, ctx) {
    const paths = [...String(input.patch || '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => displayPath(resolvePath(m[1], ctx.cwd), ctx.cwd));
    return paths.length > 3 ? `${paths.length} files` : paths.join(', ');
  },
  validate(input, ctx) {
    delete ctx[prepared];
    try {
      ctx[prepared] = { patch: input.patch, cwd: ctx.cwd, checkpoint: ctx.checkpoints?.current, plans: plan(input, ctx) };
      return null;
    } catch (e) { return e.message; }
  },
  async call(input, ctx) {
    const done = [];
    try {
      const cached = ctx[prepared];
      delete ctx[prepared];
      if (cached && (cached.patch !== input.patch || cached.cwd !== ctx.cwd || cached.checkpoint !== ctx.checkpoints?.current)) {
        throw new Error('Patch, working directory or checkpoint changed after validation. Retry the patch.');
      }
      const plans = cached ? cached.plans : plan(input, ctx);
      // A PreToolUse hook may have run since validation. Check every target again before the first write.
      if (cached) for (const p of plans) {
        try { recheck(p); } catch (e) { throw new Error(`${p.file}: ${e.message}`); }
      }
      for (const p of plans) {
        apply(p, ctx);
        done.push(`${p.action} ${displayPath(p.file, ctx.cwd)}`);
      }
      // No yields between the batch recheck and the last write. Submit one snapshot
      // at a time so a many-file patch neither floods the queue nor retries forever.
      const previews = [];
      const until = performance.now() + 2000;
      for (const p of plans) {
        if (performance.now() >= until) break;
        const preview = await previewFile(p);
        if (preview) previews.push(preview);
      }
      const summary = `Applied patch to ${done.length} file${done.length === 1 ? '' : 's'}`;
      const display = { summary };
      const omitted = done.length - previews.length;
      if (omitted) display.summary += ` (${omitted} preview${omitted === 1 ? '' : 's'} omitted)`;
      if (previews.length > 1) display.previews = previews;
      else if (previews.length === 1) {
        display.preview = previews[0];
        if (omitted) display.summary += ` — ${displayPath(display.preview.path, ctx.cwd)}`;
      }
      return { content: `${summary}:\n${done.join('\n')}`, display };
    } catch (e) {
      return { isError: true, content: `Patch failed: ${e.message}\n${done.length ? `Already applied:\n${done.join('\n')}` : 'No file operations completed.'}` };
    }
  },
};

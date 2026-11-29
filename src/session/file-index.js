import fs from 'node:fs';
import { spawn } from '../utils/proc.js';
import { ripgrepPath } from '../utils/shell.js';

// The files of the working directory, for the completion after an `@`. Listed when an `@` is first typed, not at
// the start, and never more than MAX_FILES of them: the listing is stopped there. (It ran at every start and
// restart and went through the whole directory before keeping the first 50,000: in a home directory of 1.3
// million files that was 10 seconds of ripgrep on every core and 45 MB, for every session open there, each time
// the program's source changed.) `onLoaded` is called when a listing is in, so that the completion is drawn again.
const MAX_FILES = 50_000;
export class FileIndex {
  constructor(cwd, getConfig = () => null, onLoaded = () => {}) {
    Object.assign(this, { cwd, getConfig, onLoaded, files: [], at: 0, took: 0, loading: false });
  }
  refresh() {
    // listed again after 30 seconds, or later where the listing itself takes long
    if (this.loading || Date.now() - this.at < Math.max(30_000, this.took * 30)) return;
    this.loading = true;
    const started = Date.now();
    const done = (list) => {
      Object.assign(this, { files: list.slice(0, MAX_FILES), at: Date.now(), took: Date.now() - started, loading: false });
      this.onLoaded();
    };
    const rg = ripgrepPath(this.getConfig());
    if (rg) {
      const child = spawn(rg, ['--files', '--hidden', '--glob', '!.git'], { cwd: this.cwd, windowsHide: true });
      let out = '';
      let lines = 0;
      child.stdout.setEncoding('utf8'); // a Chinese file name can be split between two chunks
      child.stdout.on('data', (d) => {
        if (lines >= MAX_FILES) return;
        out += d;
        for (let i = d.indexOf('\n'); i !== -1; i = d.indexOf('\n', i + 1)) lines++;
        if (lines >= MAX_FILES) child.kill();
      });
      // (stopped in the middle of a name: the list is cut to MAX_FILES whole ones in done)
      child.on('close', () => done(out.split(/\r?\n/).filter(Boolean).map((f) => f.replace(/\\/g, '/'))));
      child.on('error', () => done([]));
    } else {
      (async () => {
        const list = [];
        try {
          for await (const f of fs.promises.glob('**/*', { cwd: this.cwd, exclude: (p) => /(^|[\\/])(node_modules|\.git)$/.test(p) })) {
            list.push(f.replace(/\\/g, '/'));
            if (list.length > MAX_FILES) break;
          }
        } catch { /* ignore */ }
        done(list);
      })();
    }
  }
  // The files and their directories with what search() compares, made once per listing (it runs on every keypress
  // after an @, and building it from up to 50,000 paths each time made typing lag in a big project).
  entries() {
    if (this.cache && this.cacheAt === this.at) return this.cache;
    const dirs = new Set();
    for (const f of this.files) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/') + '/');
      if (dirs.size > 5000) break;
    }
    // Without ripgrep the listing comes from a glob that also returns directories (as plain names): they are already in `dirs`, with their slash.
    const all = [...dirs, ...this.files.filter((f) => !dirs.has(f + '/'))];
    this.cache = all.map((f) => {
      const lower = f.toLowerCase();
      return { f, lower, base: lower.replace(/\/$/, '').split('/').pop(), depth: f.split('/').length };
    });
    this.cacheAt = this.at;
    return this.cache;
  }
  search(q) {
    this.refresh();
    const query = q.toLowerCase();
    const scored = [];
    for (const { f, lower, base, depth } of this.entries()) {
      let score = -1;
      if (!query) score = depth;
      else if (base.startsWith(query)) score = 0;
      else if (lower.startsWith(query)) score = 1;
      else if (base.includes(query)) score = 2;
      else if (lower.includes(query)) score = 3;
      if (score >= 0) scored.push({ f, score: score * 1000 + f.length });
      if (scored.length > 2000) break;
    }
    return scored.sort((a, b) => a.score - b.score).slice(0, 12).map((s) => s.f);
  }
}

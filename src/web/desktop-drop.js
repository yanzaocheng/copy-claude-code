// Chromium may expose either a .lnk or its target as a File, but not its path. This is a best-effort
// metadata match for the LOCAL console, not proof of where the drag originated or authority to open it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from '../utils/proc.js';

const script = fileURLToPath(new URL('./desktop-drop.ps1', import.meta.url));
const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const basename = (s) => typeof s === 'string' && s.length > 0 && s.length <= 255 && s.isWellFormed() &&
  !/[\p{Cc}\p{Cf}\u2028\u2029<>:"/\\|?*]/u.test(s) && !/[. ]$/.test(s) && !device.test(s);
const diskPath = (s) => typeof s === 'string' && s.length <= 4096 && /^[a-z]:\\/i.test(s) && s.slice(3).split('\\').every(basename);
const program = /\.(exe|com|cmd|bat|msi)$/i;
const descriptor = (f) => f && typeof f === 'object' && !Array.isArray(f) && Object.keys(f).length === 3 && basename(f.name) &&
  Number.isSafeInteger(f.size) && f.size >= 0 && Number.isSafeInteger(f.lastModified);

function lookup(files, desktops) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = execFile(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', script],
      { cwd: path.dirname(script), windowsHide: true, timeout: 6000, maxBuffer: 256 * 1024, encoding: 'buffer' },
      (err, stdout) => err ? reject(err) : resolve(stdout));
    child.stdin.on('error', () => {}); // e.g. policy refused the script; execFile reports its exit
    child.stdin.end(JSON.stringify({ files, desktops }), 'utf8');
  });
}

let active = 0;
// The optional worker/roots are for in-process fixtures. Neither paths nor helper options come from HTTP.
export async function resolveDesktopDrop(body, { desktops, inspect = lookup } = {}) {
  if (!Array.isArray(body?.files) || Object.keys(body).length !== 1 || body.files.length > 16) {
    throw Object.assign(new Error('expected {files: [...]} with at most 16 files'), { status: 400 });
  }
  const paths = body.files.map(() => null);
  const files = [], slots = [];
  for (const [i, f] of body.files.entries()) {
    if (!descriptor(f)) continue;
    files.push({ name: f.name, size: f.size, lastModified: f.lastModified });
    slots.push(i);
  }
  if (!files.length || process.platform !== 'win32' || active >= 2) return paths;
  active++;
  try {
    const bytes = await inspect(files, desktops);
    const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(result?.paths) || Object.keys(result).length !== 1 || result.paths.length !== files.length ||
      !result.paths.every((p, i) => p === null || (diskPath(p) && (path.win32.basename(p) === files[i].name ||
        (/\.lnk$/i.test(files[i].name) && program.test(p)))))) return paths;
    slots.forEach((slot, i) => { paths[slot] = result.paths[i]; });
  } catch { /* missing/blocked/timed out helper or malformed output: no guesses or diagnostic paths */ }
  finally { active--; }
  return paths;
}

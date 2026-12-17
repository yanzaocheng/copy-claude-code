import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep one tree for settings, credentials, session locks and running processes. Never
// move a live directory or mix the contents of two different profiles.
export function configRoot(base) {
  const dir = path.join(base, '.sev');
  const old = path.join(base, '.claude-pro');
  return !fs.existsSync(dir) && fs.existsSync(old) ? old : dir;
}

export const CONFIG_DIR = process.env.SEV_CONFIG_DIR || process.env.CLAUDE_PRO_CONFIG_DIR || configRoot(os.homedir());

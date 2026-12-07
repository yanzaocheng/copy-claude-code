import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function listJsFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'vendor') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listJsFiles(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

describe('module architecture invariants', () => {
  it('has zero static circular imports across src/ (excluding vendor/)', () => {
    const files = listJsFiles(ROOT);
    const graph = new Map();
    const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      const deps = new Set();
      for (const m of src.matchAll(staticRe)) {
        const target = path.resolve(path.dirname(f), m[1]);
        if (fs.existsSync(target)) deps.add(target);
      }
      graph.set(f, [...deps]);
    }
    const cycles = [];
    const state = new Map();
    const stack = [];
    function dfs(u) {
      state.set(u, 1);
      stack.push(u);
      for (const v of graph.get(u) || []) {
        if (state.get(v) === 1) {
          const idx = stack.indexOf(v);
          cycles.push(stack.slice(idx).concat(v).map((p) => path.relative(ROOT, p).replace(/\\/g, '/')));
        } else if (!state.get(v)) dfs(v);
      }
      stack.pop();
      state.set(u, 2);
    }
    for (const f of files) if (!state.get(f)) dfs(f);
    assert.deepEqual(cycles, [], `Circular imports found:\n${cycles.map((c) => c.join(' -> ')).join('\n')}`);
  });

  it('registers unique web API routes and keeps web/routes decoupled from REPL UI & session/page', async () => {
    const routeFiles = [path.join(ROOT, 'web', 'api.js'), ...listJsFiles(path.join(ROOT, 'web', 'routes'))];
    const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    for (const f of routeFiles) {
      const src = fs.readFileSync(f, 'utf8');
      for (const m of src.matchAll(staticRe)) {
        const rel = path.relative(ROOT, path.resolve(path.dirname(f), m[1])).replace(/\\/g, '/');
        assert.ok(!rel.startsWith('ui/') && !rel.startsWith('session/') && rel !== 'web/server.js',
          `${path.relative(ROOT, f)} should not statically import ${rel}`);
      }
    }

    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-arch-'));
    process.env.CLAUDE_PRO_CONFIG_DIR = cfgDir;
    process.env.CLAUDE_PRO_ONLINE = '0';
    try {
      const { routes } = await import('../src/web/api.js');
      assert.ok(routes.length >= 80);
      const keys = routes.map(([method, re]) => `${method} ${re.toString()}`);
      assert.equal(new Set(keys).size, keys.length, 'duplicate web API route found');
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});

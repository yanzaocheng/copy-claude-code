import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-test-visual-'));
const cwd = path.join(dir, 'project');
fs.mkdirSync(cwd);
Object.assign(process.env, { SEV_CONFIG_DIR: path.join(dir, 'config'), SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0', SEV_TRACE: '0' });
const fetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw Error('offline'); };
const { VisualCheckTool: tool } = await import('../src/tools/visual-check.js');
const { localTarget } = await import('../src/browser/visual-check.js');
const { browserExecutables } = await import('../src/browser/executables.js');
const { closeRenderer } = await import('../src/browser/render.js');
after(() => {
  closeRenderer();
  globalThis.fetch = fetch;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  assert.equal(requests, 0);
});
const real = { skip: !browserExecutables().some((p) => p && fs.existsSync(p)) && 'Chrome/Edge not installed' };
const call = (input, signal) => tool.call(input, { cwd, signal });
const fixture = (file, body) => {
  fs.writeFileSync(path.join(cwd, file), `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body>${body}`);
  return file;
};
const report = (r) => r.content[0].text;
function evidence(r, count) {
  assert.equal(r.isError, false, report(r));
  assert.equal(r.content.length, 1 + count, report(r));
  assert.match(report(r), /evidence, not a pass/);
  for (const block of r.content.slice(1)) {
    assert.equal(block.type, 'image');
    assert.equal(block.source.type, 'base64');
    assert.equal(block.source.media_type, 'image/jpeg');
    assert.ok(block.source.data.length <= 768 * 1024);
    const jpeg = Buffer.from(block.source.data, 'base64');
    assert.equal(jpeg.readUInt16BE(0), 0xffd8);
    assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  }
}

test('only literal loopback and workspace HTML; reject credentials, network shares and real path escapes', async () => {
  assert.equal(tool.name, 'VisualCheck');
  assert.deepEqual(tool.input_schema.required, ['url']);
  for (const url of ['http://localhost:3000/', 'http://127.0.0.1:8080', 'http://127.0.2.3', 'https://[::1]/']) assert.ok(localTarget(url, cwd));
  fs.writeFileSync(path.join(dir, 'outside.html'), 'outside');
  const escape = path.join(cwd, 'escape');
  fs.symlinkSync(dir, escape, 'junction');
  for (const url of ['http://localhost.invalid', 'http://127.0.0.1.invalid', 'https://localhost@outside.invalid', 'http://user:secret@localhost',
    'https://outside.invalid/?secret', 'data:text/html,secret', 'file:///secret.html', '//server/a.html', '\\\\server\\a.html', 'missing.html', '../outside.html', 'escape/outside.html']) {
    const r = await call({ url });
    assert.equal(r.isError, true);
    assert.deepEqual(r.visualCheck, { views: [], interacted: false, issues: 1 });
    assert.doesNotMatch(report(r) + tool.summarize({ url }), /secret/);
  }
  fs.unlinkSync(escape);
});

test('reject a whole invalid path before rendering, and propagate cancellation', async () => {
  const url = fixture('validation.html', '<button>Do not click</button>');
  for (const invalid of [{ viewports: [] }, { viewports: ['desktop', 'desktop'] }, { viewports: ['tablet'] },
    { steps: [{ action: 'click', selector: 'button' }, { action: 'eval', script: 'secret' }] }, { steps: [{ action: 'tap', x: 400, y: 0 }] },
    { steps: [{ action: 'wait', ms: 2001 }] }, { steps: [{ action: 'assert' }] }, { steps: [{ action: 'press', key: 'Control+a' }] },
    { steps: Array(13).fill({ action: 'click', selector: 'button' }) }]) {
    const r = await call({ url, ...invalid });
    assert.equal(r.isError, true);
    assert.equal(r.visualCheck.interacted, false);
    assert.doesNotMatch(report(r), /secret/);
  }
  await assert.rejects(call({ url }, AbortSignal.abort()), { name: 'AbortError' });
});

test('real default views are isolated, responsive and passive; hidden and offscreen defects are ignored', real, async () => {
  const url = fixture('passive page.html', `
    <button onclick="console.error('unexpected')">Start</button>
    <div style="overflow:hidden"><div style="width:3000px">carousel</div></div>
    <div style="overflow:hidden;height:0"><img width="24" height="24" src="data:image/png,broken"></div>
    <img hidden src="data:image/png,broken"><img style="position:absolute;top:4000px" src="data:image/png,broken">
    <script>
      if (localStorage.visited) throw Error('storage leak');
      // A touch-capable Windows desktop can have maxTouchPoints > 0 even with touch emulation disabled.
      if (innerWidth === 390 && (!navigator.maxTouchPoints || !matchMedia('(pointer: coarse)').matches)) console.error('bad touch');
      if (![1366, 390].includes(innerWidth)) throw Error('bad viewport');
      localStorage.visited = 'once';
    </script>`);
  const r = await call({ url });
  evidence(r, 2);
  assert.deepEqual(r.visualCheck, { views: ['desktop', 'mobile'], interacted: false, issues: 0 }, report(r));
  assert.notEqual(r.content[1].source.data, r.content[2].source.data);
});

test('loopback UI: detect a mobile-only defect, change the layout and inspect both post-click states again', real, async (t) => {
  const { TaskRun } = await import('../src/core/task-run.js');
  const task = new TaskRun();
  const d = task.delivery;
  d.begin('Build a game', task, {});
  let fixed = false;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <button style="width:${fixed ? '100%' : '650px'}" onclick="this.textContent='Playing'">Start</button>`);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const input = { url: `http://127.0.0.1:${server.address().port}/`, steps: [
    { action: 'click', selector: 'button' }, { action: 'assert', selector: 'button', text: 'Playing' },
  ] };
  const before = await call(input);
  evidence(before, 4);
  assert.equal(before.viewEvidence.desktop.issues, 0, report(before));
  assert.ok(before.viewEvidence.mobile.issues > 0, report(before));
  d.capture(input, before, 0);
  assert.match(d.takeReminder(task), /flagged/);
  fixed = true;
  d.edited(['layout.css']);
  assert.match(d.takeReminder(task), /Recheck/);
  const after = await call(input);
  evidence(after, 4);
  assert.equal(after.visualCheck.issues, 0, report(after));
  d.capture(input, after, 1);
  assert.equal(d.gaps, '');
});

test('real mouse/touch, keyboard and assertions, with before and after screenshots per viewport', real, async () => {
  const url = fixture('input.html', `
    <button id="go" style="position:absolute;left:0;top:0;width:110px;height:70px">Go</button>
    <p style="margin-top:90px" id="out">Waiting</p><script>
      let clicked = false;
      go.onpointerdown = e => clicked = e.isTrusted && e.pointerType === (innerWidth === 390 ? 'touch' : 'mouse');
      onkeydown = e => { if (clicked && e.key === 'ArrowRight') out.textContent = 'Ready'; };
    </script>`);
  const r = await call({ url, steps: [
    { action: 'click', selector: '#go' }, { action: 'press', key: 'ArrowRight' }, { action: 'wait', ms: 30 },
    { action: 'assert', selector: '#out', text: 'Ready' }, { action: 'assert', selector: '.missing', visible: false },
  ] });
  evidence(r, 4);
  assert.match(report(r), /image 1 before, image 2 after/);
  assert.deepEqual(r.visualCheck, { views: ['desktop', 'mobile'], interacted: true, issues: 0 }, report(r));
  const touch = await call({ url, viewports: ['mobile'], steps: [
    { action: 'tap', x: 40, y: 30 }, { action: 'press', key: 'ArrowRight' }, { action: 'assert', text: 'Ready' },
  ] });
  evidence(touch, 2);
  assert.deepEqual(touch.visualCheck, { views: ['mobile'], interacted: true, issues: 0 }, report(touch));
});

test('real layout, image, runtime and assertion failures retain evidence but not private diagnostics', real, async () => {
  const url = fixture('issues.html', `
    <div style="width:2000px">wide</div><img width="48" height="48" src="data:image/png,broken">
    <button onclick="console.error('unreachable')">Continue</button><script>throw Error('secret')</script>`);
  const r = await call({ url, viewports: ['desktop'], steps: [
    { action: 'assert', selector: 'button', text: 'secret' }, { action: 'click', selector: 'button' },
  ] });
  evidence(r, 2);
  assert.deepEqual(r.visualCheck, { views: ['desktop'], interacted: false, issues: 4 }, report(r));
  assert.match(report(r), /Horizontal overflow/);
  assert.match(report(r), /Broken visible images: 1/);
  assert.match(report(r), /JavaScript exception/);
  assert.match(report(r), /Step 1 .*assertion failed/);
  assert.doesNotMatch(report(r), /secret|Console error/);
});

test('real navigation out of the project stops input; only the original screenshot survives', real, async () => {
  const url = fixture('leave.html', '<a href="../outside.html?secret">Leave</a>');
  const r = await call({ url, viewports: ['desktop'], steps: [{ action: 'click', selector: 'a' }, { action: 'press', key: 'Enter' }] });
  evidence(r, 1);
  assert.match(report(r), /outside the local target/);
  assert.doesNotMatch(report(r), /secret|2\/2/);
  assert.equal(r.visualCheck.interacted, true);
});

test('a dialog stops input without disclosing the message or losing the local image', real, async () => {
  const url = fixture('dialog.html', `<button>Go</button><script>confirm('secret')</script>`);
  const r = await call({ url, viewports: ['desktop'], steps: [{ action: 'click', selector: 'button' }] });
  evidence(r, 2);
  assert.deepEqual(r.visualCheck, { views: ['desktop'], interacted: false, issues: 1 }, report(r));
  assert.match(report(r), /dialog dismissed/);
  assert.doesNotMatch(report(r), /secret/);
});

test('cancelling a live check leaves the renderer usable; a bad view cannot discard another view', real, async () => {
  const url = fixture('partial.html', `<script>if (innerWidth === 390) location.replace('about:blank')</script>`);
  await assert.rejects(call({ url, steps: [{ action: 'wait', ms: 1800 }] }, AbortSignal.timeout(600)), { name: 'AbortError' });
  const r = await call({ url });
  evidence(r, 1);
  assert.deepEqual(r.visualCheck, { views: ['desktop'], interacted: false, issues: 1 }, report(r));
  assert.match(report(r), /mobile .*no screenshot/);
});

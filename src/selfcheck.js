// `claude-pro --self-check`: start the program the way a session does, but in a fake terminal, and see that
// it comes up. A restart runs this first in a throwaway process, so that code which does not load or start
// is found out while the session that can still fix it is running.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough, Writable } from 'node:stream';
import { IO_METHODS, missingIo, ioCallsIn } from './core/io.js';
import { EVENTS, missingHandlers, emitsIn } from './session/events.js';

const STARTUP_LIMIT_MS = 30_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function check() {
  const problems = [];
  const fail = (text) => problems.push(text);
  // The App starts as a session does, so that code only a real start runs is checked
  // too, but this process must not show up as a session or go online.
  Object.assign(process.env, { CLAUDE_PRO_PEERS: '0', CLAUDE_PRO_ONLINE: '0' });

  let App;
  try {
    ({ App } = await import('./ui/repl.js'));
    for (const file of ['./main.js', './ui/print.js', './restart.js', './supervisor.js', './web/server.js', './web/api.js', './web/host.js']) await import(file);
  } catch (e) {
    return [`A module does not load: ${e?.stack || e}`];
  }

  let screen = '';
  const stdout = new Writable({ write(chunk, _enc, cb) { screen += chunk; cb(); } });
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 30, getColorDepth: () => 8 });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {} });

  const app = new App({ flags: { noMcp: true }, cwd: process.cwd(), stdin, stdout, selfCheck: true });
  let exited;
  try {
    exited = app.start('');
    exited.catch((e) => fail(`Starting failed: ${e?.stack || e}`));
    const began = Date.now();
    while (!(screen.includes('Welcome to') && (screen.includes('explain this codebase') || screen.includes('Enter to confirm')))) {
      if (problems.length) return problems;
      if (Date.now() - began > STARTUP_LIMIT_MS) return [`The interface did not come up within ${STARTUP_LIMIT_MS / 1000} seconds.\n${screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-800)}`];
      await sleep(25);
    }
    if (/render error/.test(screen)) fail(`The interface failed to render: ${screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').match(/render error[^\n]*/)?.[0]}`);

    const names = new Set();
    for (const tool of app.runtime.agent.toolSchemas()) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(tool.name || '')) fail(`Tool name ${JSON.stringify(tool.name)} is not valid.`);
      if (names.has(tool.name)) fail(`Tool ${tool.name} is defined twice.`);
      names.add(tool.name);
      if (typeof tool.description !== 'string' || !tool.description.trim()) fail(`Tool ${tool.name} has no description.`);
      if (tool.input_schema?.type !== 'object') fail(`Tool ${tool.name} has no object input_schema.`);
    }
    const prompt = app.runtime.systemPrompt();
    if (typeof prompt !== 'string' || prompt.length < 200) fail('The system prompt is empty.');
    for (const problem of await checkIo(app)) fail(problem);
    for (const problem of await checkEvents(app)) fail(problem);
    for (const problem of await checkHolders(app)) fail(problem);
  } catch (e) {
    fail(`The check itself failed: ${e?.stack || e}`);
  } finally {
    try { app.exit(0); } catch { /* ignore */ }
  }
  if (!problems.length) for (const problem of await checkHeadless()) fail(problem);
  return problems;
}

// Each kind of io has what it must (see core/io.js), and what the agent, the runtime and the tools call on an io is
// named in IO_METHODS.
async function checkIo(app) {
  const problems = [];
  const def = { name: 'check' };
  const { printIo } = await import('./ui/print.js');
  const print = printIo({ flags: {}, err: () => {}, emit: () => {}, store: () => null });
  const kinds = [
    ['The session', app.kernel, ['main', 'interactive']],
    ['The session\'s sub-agent io', app.kernel.subagentIo({ def, parentCtx: {} }), ['subagent']],
    ['The io of -p', print, ['main']],
    ['The sub-agent io of -p', print.subagentIo({ def, parentCtx: {} }), ['subagent']],
  ];
  for (const [who, io, wanted] of kinds) {
    const missing = missingIo(io, ...wanted);
    if (missing.length) problems.push(`${who} lacks ${missing.join(', ')} (see io.js).`);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const callers = ['core/agent.js', 'core/runtime.js', 'core/tasks.js', ...fs.readdirSync(path.join(here, 'tools')).map((f) => `tools/${f}`)];
  for (const file of callers.filter((f) => f.endsWith('.js'))) {
    const unknown = ioCallsIn(fs.readFileSync(path.join(here, file), 'utf8')).filter((name) => !(name in IO_METHODS));
    if (unknown.length) problems.push(`${file} calls io.${unknown.join(', io.')}, which io.js does not name: add it to IO_METHODS and to the kinds that need it.`);
  }
  return problems;
}

// A session with no terminal, as the web console holds one (web/host.js): it starts, answers a command (to its only
// view, as the page would get it) and ends.
async function checkHeadless() {
  const { SessionKernel } = await import('./session/kernel.js');
  const holder = {
    host: null, width: 100, shared: true, restarting: false, endable: true,
    canRestart: () => true, restartSession() {}, end: (session, code) => session.close({ code }), idle() {},
  };
  const session = new SessionKernel({ flags: { noMcp: true }, cwd: process.cwd(), holder, selfCheck: true });
  const said = [];
  session.on({ output: ({ items }) => said.push(...items.flat().map(String)), notice: ({ text }) => said.push(text) });
  try {
    await session.start();
    if (!session.runtime) return ['A session without a terminal (as the web console holds one) did not start.'];
    await session.resume();
    // (run as the command, not as typed: what is typed goes into the input history, the real one here)
    await session.commands.get('help').run('');
    for (let i = 0; i < 40 && !said.some((l) => l.includes('Commands:')); i++) await sleep(25);
    if (!said.some((l) => l.includes('Commands:'))) return [`A session without a terminal did not answer /help: ${said.join(' | ').slice(0, 400)}`];
    return [];
  } catch (e) {
    return [`A session without a terminal failed: ${e?.stack || e}`];
  } finally {
    try { session.close(); } catch { /* ignore */ }
  }
}

// The holders of a session (the terminal's App, the console's SessionHost) have what the session asks of them, and
// no method is defined twice where a later one would silently replace the first (a class, or a class and the parts
// put on its prototype): SessionHost's restart() once replaced the holder's restart() that way.
async function checkHolders(app) {
  const problems = [];
  const { HOLDER_MEMBERS } = await import('./session/kernel.js');
  const { SessionHost } = await import('./web/host.js');
  const host = new SessionHost();
  try {
    for (const [who, holder] of [['The terminal\'s App', app], ['The web console\'s SessionHost', host]]) {
      const missing = HOLDER_MEMBERS.filter((name) => !(name in holder));
      if (missing.length) problems.push(`${who} lacks ${missing.join(', ')}, which the session asks its holder for (see session/kernel.js).`);
    }
  } finally {
    host.close();
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const methods = (file) => [...fs.readFileSync(path.join(here, file), 'utf8').matchAll(/^ {2}(?:async |static )?(get |set )?([A-Za-z_]\w*)\([^)]*\)\s*\{/gm)].map((m) => (m[1] || '') + m[2]);
  const groups = [['web/host.js'], ['session/kernel.js', 'session/peers.js', 'session/page.js', 'session/handover.js'], ['ui/repl.js', 'ui/app-reload.js']];
  for (const files of groups) {
    const seen = new Map();
    for (const file of files) {
      for (const name of methods(file)) {
        if (seen.has(name)) problems.push(`${name}() is defined twice (${seen.get(name)} and ${file}): the later one silently replaces the other.`);
        else seen.set(name, file);
      }
    }
  }
  return problems;
}

// The views of a session handle what they must (see session/events.js), and what the session emits is named in
// EVENTS.
async function checkEvents(app) {
  const problems = [];
  const { liveView } = await import('./session/live-view.js');
  for (const [who, view, kind] of [['The terminal\'s view', app.terminalView(), 'terminal'], ['The live view', liveView(app.kernel), 'page']]) {
    const missing = missingHandlers(view, kind);
    if (missing.length) problems.push(`${who} lacks ${missing.join(', ')} (see session/events.js).`);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const emitters = ['session/kernel.js', 'session/peers.js', 'session/page.js', 'session/handover.js', 'ui/commands.js', 'ui/repl.js'];
  for (const file of emitters) {
    let source;
    try { source = fs.readFileSync(path.join(here, file), 'utf8'); } catch { continue; }
    const unknown = emitsIn(source).filter((type) => !(type in EVENTS));
    if (unknown.length) problems.push(`${file} emits ${unknown.join(', ')}, which session/events.js does not name.`);
  }
  return problems;
}

// Prints the result and ends the process (an interface that was started leaves timers and watchers around).
export async function selfCheck() {
  let problems;
  try {
    problems = await check();
  } catch (e) {
    problems = [`The check crashed: ${e?.stack || e}`];
  }
  const text = problems.length ? `Self-check failed:\n- ${problems.join('\n- ')}\n` : 'Self-check passed: every module loads and the interface starts.\n';
  const code = problems.length ? 1 : 0;
  process.stdout.write(text, () => process.exit(code));
  return code;
}

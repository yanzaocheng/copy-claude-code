// Slash commands for the interactive REPL.

import fs from 'node:fs';
import path from 'node:path';
import { c, glyphs, padEnd, truncate } from './ansi.js';
import { SelectDialog, TextInputDialog } from './dialogs.js';
import { renderTodos, resultLines, formatTokens, formatDuration } from './render.js';
import { loadConfig, newConversationModel, settingsFiles, configEntries, writeConfigSetting, unsetConfigSetting, rememberChoice, rememberedChoices, applyRememberedChoices, projectRisk, projectTrusted, trustProject, untrustProject, VERSION, APP_NAME, CLI_NAME, CONFIG_DIR } from '../config.js';
import { loginWithKey, gatewayLogin, gatewayKeyPage, clearGatewayLogin, fetchGatewayAccount, fetchGatewayModels, loadGatewayModels, formatUsd } from '../providers/gateway.js';
import { GATEWAY_PROVIDER, PRESETS, providerInfo, connectedProviders, readConnections, saveConnection, removeConnection, normalizeBaseUrl, validBaseUrl, cleanProviderId, reservedProviderId, listProviderModels, testProviderModel, modelsDevCatalogue, enrichModels } from '../providers/providers.js';
import { modelChoices, webModelChoices, refreshModelLists, effortChoices } from '../providers/choices.js';
import { SessionStore, openElsewhere } from '../core/session.js';
import { memoryFiles, listAutoMemories } from '../core/context.js';
import { INIT_PROMPT, loadCustomPrompt } from '../core/prompts.js';
import { renderSkill, syncDecisionAgents } from '../core/agents.js';
import { listBackgroundShells } from '../tools/bash.js';
import { estimateTokens } from '../core/agent.js';
import { messageTokens } from '../core/context-meter.js';
import { modelCapabilities, modelRoute, quickQuery, cacheRefusals, defaultEffort, effortToSend, modelEffortLevels, outputLimit } from '../providers/api.js';
import { effortSelection, lastEffortReport } from '../providers/effort-report.js';
import { responsesRoute } from '../providers/model-routing.js';
import { hasRipgrep } from '../utils/shell.js';
import { displayPath, normalizeDir, resolvePath } from '../utils/paths.js';
import { cleanName, machineName } from '../remote/peers.js';
import { deviceIdentity, readPaired, removePaired, setPairedMode } from '../remote/devices.js';
import { hostPairing, joinPairing, parseCode, formatCode } from '../remote/pairing.js';
import { RelayClient } from '../remote/relay.js';
import { rewind, promptAt } from '../core/checkpoints.js';
import { runSelfCheck } from '../restart.js';

export { modelChoices, webModelChoices, refreshModelLists, effortChoices };

function effortLines({ responses, compatibility }) {
  const lines = [];
  const state = (r) => [r.attempts > 1 && `${r.attempts} attempts`, r.status !== 'ok' && r.status,
    r.fallback === 'upstream_effort' ? 'effort mismatch' : r.fallback]
    .filter(Boolean).map((label) => ` · ${label}`).join('');
  if (responses) {
    const { selected, sent, reported, persistentMode } = responses;
    const mode = persistentMode === 'client' ? ' (Sev deadline)' : persistentMode === 'hosted' ? ' (hosted)' : '';
    lines.push(`Responses · selected ${selected}${mode}${state(responses)}`,
      `HTTP reasoning.effort: ${sent ?? 'omitted'}${persistentMode === 'hosted' ? ' · reasoning.experimental.persistent' : ''}`,
      `response.reasoning.effort: ${reported} (endpoint metadata, not verified upstream)`);
  }
  if (compatibility) {
    const chat = compatibility.protocol === 'openai';
    lines.push(`Responses unavailable → ${chat ? 'Chat Completions' : 'Messages'} · selected ${compatibility.selected}${state(compatibility)}`,
      `HTTP ${chat ? 'reasoning_effort' : 'output_config.effort'}: ${compatibility.sent ?? 'omitted'}`);
  }
  return lines;
}

// The keys and prefixes of the input box, for /help and "?".
export function shortcutsHelp() {
  const rows = [
    ['! for bash mode', 'double tap esc to clear input'],
    ['/ for commands', 'tab to complete / and @'],
    ['@ for files and sessions', '/verbose for detailed tool output'],
    ['# to memorize', 'esc to interrupt'],
    ['\\⏎ or alt+⏎ for newline', 'ctrl + l to clear, ctrl + d to exit'],
    ['ctrl + v to paste text or an image', 'sev web: the web console'],
  ];
  return rows.map(([a, b]) => c.dim('  ' + padEnd(a, 30) + b));
}

export function buildCommands(app) {
  const commands = new Map();
  const add = (cmd) => commands.set(cmd.name, cmd);
  const log = (...lines) => app.print(...lines);
  const out = (lines) => log(resultLines(Array.isArray(lines) ? lines : [lines]), '');

  // /model and /effort change this conversation alone (kept in its file: opened again, it goes on with them). The
  // default for new conversations is set apart: 模型与供应商 in the web console, or /config set model|effort.
  const keep = (forgotten) => {
    app.saveChoices?.();
    return c.dim(forgotten ? ' · this conversation, the default for new ones' : ' · this conversation only');
  };
  // What a new conversation starts with (the settings, or a choice remembered by an older version).
  const defaultChoice = (key) => {
    const value = rememberedChoices()[key];
    return typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'persistent' ? value.trim() : null;
  };

  const reloadConfig = () => {
    const fresh = loadConfig({ cwd: app.cwd, flags: app.flags });
    const cfg = app.runtime.config;
    const model = cfg.model.id;
    cfg.env = fresh.env;
    cfg.sources = fresh.sources;
    cfg.settings = fresh.settings;
    // What the system prompt is built from may have changed (memory switched off, say). It is not rebuilt in the
    // middle of a conversation, which would lose its prompt cache; it is, at the next /clear or compaction. A
    // different model is the exception: the prompt names it, and the new model has a cache of its own anyway.
    if (cfg.model.id !== model) app.runtime.invalidateSystemPrompt();
    else app.runtime.deferSystemPromptRefresh();
    syncDecisionAgents(app.runtime.agents, Boolean(cfg.decisionModelSpec));
  };

  // Claude Code asks before something makes the next request read the whole conversation without the prompt
  // cache, but only while that cache is still warm: once it has expired there is nothing left to lose. (A model
  // that answered the last request has the cache that is in use, so switching to it loses nothing.)
  const confirmCacheLoss = async (what, { model = null } = {}) => {
    const cache = app.agent.cache;
    if (!app.agent.messages.length || !cache.isWarm() || (model && model === cache.model)) return true;
    const choice = await app.showDialog(new SelectDialog({
      title: what,
      question: `The prompt cache is warm (about ${formatTokens(cache.expected)} tokens, ${formatDuration(cache.expiresAt - Date.now())} left). ${what} makes the next request read the whole conversation again without it, which costs more and takes longer. The restored conversation stays in context; only the model changes. Go on?`,
      color: c.blue,
      options: [{ label: 'Yes, go on', value: 'yes' }, { label: 'No, leave it as it is', value: 'no' }],
      cancelValue: 'no',
    }));
    return choice === 'yes';
  };

  add({
    name: 'help',
    description: 'Show help and available commands',
    run() {
      const lines = [
        c.bold(`${APP_NAME} v${VERSION}`) + c.dim(' — a command line coding agent'),
        '',
        'Always review the agent\'s changes before committing them.',
        '',
        c.bold('Usage modes:'),
        `  • REPL: ${c.bold(CLI_NAME)} (interactive session)`,
        `  • Non-interactive: ${c.bold(`${CLI_NAME} -p "question"`)}`,
        `  Run ${c.bold(`${CLI_NAME} -h`)} for all command line flags`,
        '',
        c.bold('Shortcuts:'),
        ...shortcutsHelp(),
        '',
        c.bold('Commands:'),
      ];
      for (const cmd of commands.values()) {
        if (cmd.hidden) continue;
        lines.push(`  ${c.bold(padEnd('/' + cmd.name + (cmd.argHint ? ' ' + cmd.argHint : ''), 28))} ${c.dim(cmd.description)}`);
      }
      log(lines, '');
    },
  });

  add({
    name: 'cd',
    argHint: '<directory>',
    argRequired: true,
    description: 'Change the working directory; the conversation goes on there (with that project\'s settings, SEV.md and memory)',
    run(args) {
      const wanted = args.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
      if (!wanted) { out(`Working directory: ${app.cwd} ${c.dim('(/cd <directory> changes it)')}`); return; }
      // absolute, ~ for the home directory, D: for a drive; else from the working directory
      const dir = normalizeDir(wanted) ?? path.resolve(app.cwd, wanted);
      let st = null;
      try { st = fs.statSync(dir); } catch { /* below */ }
      if (!st) { out(c.red(`No such directory: ${dir}`)); return; }
      if (!st.isDirectory()) { out(c.red(`Not a directory: ${dir}`)); return; }
      const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
      if (same(dir, app.cwd)) { out(`Working directory: ${app.cwd} ${c.dim('(already)')}`); return; }
      const res = app.changeDirectory(dir);
      if (!res.ok) out(c.red(res.message));
    },
  });

  add({
    name: 'clear',
    aliases: ['reset', 'new'],
    description: 'Clear conversation history and free up context',
    run() {
      // the conversation it ends stays one esc esc away (the rewind menu), until the end of this process
      const previous = app.agent.messages.length ? { file: app.store.file, id: app.store.id } : null;
      app.agent.resetConversation();
      app.newSession();
      if (previous) app.previousSession = previous;
      app.runtime.invalidateSystemPrompt();
      app.emit('conversation', { reason: 'clear' });
    },
  });

  add({
    name: 'trust',
    argHint: '[off]',
    description: "Trust this project's hooks, MCP servers and env (or stop trusting it): they apply after a restart of the session",
    async run(args) {
      const cwd = app.agent?.cwd || app.cwd;
      const risk = projectRisk(cwd);
      if (/\b(off|remove|revoke|no)\b/i.test(args)) {
        untrustProject(cwd);
        out(risk ? c.dim("This project is no longer trusted: its hooks, MCP servers and env are off from the next start (/restart).") : c.dim('This project has nothing to trust.'));
        return;
      }
      if (!risk) { out(c.dim('This project has no hooks, MCP servers or env of its own: nothing to trust.')); return; }
      if (projectTrusted(cwd, risk)) { out(c.dim('This project is trusted already (/trust off to stop trusting it).')); return; }
      const kinds = { mcp: 'MCP servers (programs it starts)', hooks: 'hooks (commands it runs)', env: 'env (it can point the gateway or the shell elsewhere)' };
      const body = Object.entries(kinds).map(([k, label]) => [label, risk.items.filter((i) => i.kind === k).map((i) => i.name)]).filter(([, n]) => n.length).map(([label, n]) => `${label}: ${n.join(', ')}`);
      const choice = await app.showDialog(new SelectDialog({
        title: 'Trust this project',
        body: [...body, c.dim(`from ${[...new Set(risk.items.map((i) => path.relative(cwd, i.file) || i.file))].join(', ')}`)],
        question: 'Turn them on? Only for a project you trust (your own, say).',
        color: c.yellow,
        options: [
          { label: 'Trust it and restart', value: 'yes', description: 'The session restarts with them, the conversation goes on' },
          { label: 'Cancel', value: 'no' },
        ],
      }));
      if (choice !== 'yes') return;
      if (!trustProject(cwd, risk.hash)) { out(c.yellow('The project\'s configuration changed meanwhile: run /trust again to see it as it is now.')); return; }
      const res = app.canRestart() ? app.requestRestart({ reason: 'trusted the project', alone: true }) : { ok: false };
      if (!res.ok) out(c.dim(`Trusted. ${res.message ? `${res.message} ` : ''}It applies from the next start of ${APP_NAME} here.`));
    },
  });

  add({
    name: 'restart',
    aliases: ['reload'],
    argHint: '[force]',
    description: "Restart to load changes to the program's own source code (the conversation continues)",
    async run(args) {
      if (!app.canRestart()) {
        out(c.red(`Restarting needs an interactive session started with \`${CLI_NAME}\` (not -p, and without SEV_NO_SUPERVISOR). Quit and start it again.`));
        return;
      }
      const force = /\bforce\b/i.test(args);
      const blockers = app.restartBlockers();
      if (blockers.length && !force) {
        out(c.yellow(`A restart would kill: ${blockers.join('; ')}. Run /restart force to do it anyway.`));
        return;
      }
      if (!force) {
        out(c.dim('Checking that the new code starts…'));
        const check = await runSelfCheck();
        if (!check.ok) {
          out([c.red('Not restarting: the new code does not start.'), ...check.output.split('\n').slice(0, 15).map((l) => c.dim(l)), c.dim('Fix it, or run /restart force to restart anyway.')]);
          return;
        }
      }
      const res = app.requestRestart({ force: true });
      if (!res.ok) out(c.red(res.message));
    },
  });

  add({
    name: 'compact',
    argHint: '[instructions]',
    description: 'Clear history but keep a summary in context',
    async run(args) {
      if (!app.agent.messages.length) { out(c.dim('Nothing to compact yet.')); return; }
      // (what was typed during a long compaction, or its pause, goes out when it ends: see SessionControl.run)
      await app.control.run({}, async (signal) => {
        try {
          const summary = await app.agent.compact({ signal, instructions: args });
          if (summary && app.verbose) log(c.dim(summary), '');
        } catch (e) {
          if (!signal.aborted) app.logError(e);
          else out(c.red('Compaction interrupted'));
        }
      });
    },
  });

  add({
    name: 'config',
    argHint: '[advanced | set KEY VALUE | unset KEY] [--project|--local]',
    description: 'Show or change configuration (API URL, models, effort, …)',
    run(args) {
      const parts = args.split(/\s+/).filter(Boolean);
      const scope = parts.includes('--project') ? 'project' : parts.includes('--local') ? 'local' : 'user';
      const rest = parts.filter((p) => p !== '--project' && p !== '--local');
      const file = settingsFiles(app.cwd)[scope];
      if (rest[0] === 'set' && rest[1] && rest.length >= 3) {
        const value = rest.slice(2).join(' ');
        const key = writeConfigSetting(file, rest[1], value);
        reloadConfig();
        out([`Set ${c.bold(key)} in ${file}`, ...(app.runtime.config.sources[key] !== file ? [c.yellow(`Note: overridden by ${app.runtime.config.sources[key]}`)] : [])]);
        return;
      }
      if (rest[0] === 'unset' && rest[1]) {
        const key = unsetConfigSetting(file, rest[1]);
        reloadConfig();
        out(`Removed ${c.bold(key)} from ${file}`);
        return;
      }
      const cfg = app.runtime.config;
      const advanced = rest[0] === 'advanced' || rest.includes('--advanced');
      const lines = [c.bold(advanced ? 'Configuration · advanced' : 'Configuration'), ''];
      for (const entry of configEntries(cfg, { advanced })) {
        lines.push(`${padEnd(entry.key, 28)} ${c.bold(String(entry.value ?? '(default)'))}  ${c.dim(entry.source)}`);
        if (advanced) lines.push(c.dim(`  ${entry.description}`));
      }
      lines.push('', c.dim('Precedence: user settings < project settings < local settings; shell env applies only to advanced keys; --model/--effort win.'));
      if (cfg.modelOverride || cfg.effortOverride) lines.push(c.dim('The choices made with /model and /effort override the configured defaults above.'));
      if (!advanced) lines.push(c.dim('More controls: /config advanced'));
      lines.push('', `${c.dim('Change with')} /config set KEY VALUE [--project|--local] ${c.dim('or edit')} ${file}`);
      log(lines, '');
    },
  });

  add({
    name: 'model',
    argHint: '[model]',
    description: 'Set the AI model for this conversation (/model default: the one new conversations get)',
    async run(args) {
      const cfg = app.runtime.config;
      let choice = args.trim();
      if (!choice) {
        const opts = (await modelChoices(cfg)).map((o) => ({ label: `${o.label}${o.description ? ` ${c.dim(o.description.startsWith('→') ? o.description : `(${o.description})`)}` : ''}`, value: o.value }));
        choice = await app.showDialog(new SelectDialog({ title: 'Select model', question: `Current: ${c.bold(cfg.model.label)}. Any name works too: /model <name>`, options: opts }));
        if (!choice) return;
      }
      const forget = choice === '__default__' || choice === 'default';
      const spec = forget ? newConversationModel(cfg.cwd) : choice;
      const target = cfg.resolveModel(spec);
      const sameProvider = target.provider === cfg.model.provider;
      const changed = target.id !== cfg.model.id || !sameProvider;
      // (Not asked at a pause for a rate limit: the cache runs out while waiting for the limit as well. Another
      // provider's model of the same name has no cache of this one.)
      if (changed && !app.agent.pausedForLimit && !(await confirmCacheLoss('Switching the model', { model: sameProvider ? target.id : target.label }))) { out(c.dim('The model was not changed.')); return; }
      if (changed && cfg.tierOverride === 'fast') cfg.tierOverride = null;
      if (changed && cfg.effort === 'persistent') {
        cfg.effortOverride = 'auto';
        out(c.dim('Persistent mode is specific to the selected model. Effort reset to auto.'));
      }
      cfg.modelOverride = forget && spec === cfg.configuredModelSpec ? null : spec;
      if (changed) app.runtime.invalidateSystemPrompt(); // the prompt names the model; the new model starts a cache of its own anyway
      const kept = keep(forget);
      await loadGatewayModels(cfg); // the window shown may come from the gateway's model list (see Config.resolveModel)
      // A turn paused for the other model's rate limit goes on with this one now (the one case in which /model runs
      // during a turn, see App.modelSwitchAtPause).
      const resumed = changed && app.agent.wakePause();
      out(`Model set to ${c.bold(cfg.model.label)} ${c.dim(`(${formatTokens(cfg.model.contextWindow)} context)`)}${kept}${resumed ? c.dim(' · the paused request goes on with it now') : changed ? c.dim(' · restored conversation remains in context for the next request') : ''}`);
    },
  });

  add({
    name: 'fast', argHint: '[on|off]',
    description: 'Opt into premium Fast processing on supported OpenAI main requests (this run only)',
    run(args) {
      const cfg = app.runtime.config;
      const value = args.trim().toLowerCase();
      if (value && !['on', 'off'].includes(value)) return out(c.red('Usage: /fast on|off'));
      if (value === 'off') cfg.tierOverride = 'auto';
      if (!modelCapabilities(cfg.model, cfg).fast) return out(c.dim('Fast unavailable on this route. Requires a supported direct OpenAI connection.'));
      if (cfg.effort === 'persistent') return out(c.dim('Fast is inactive during persistent reasoning.'));
      if (value === 'on') cfg.tierOverride = 'fast';
      out(`Processing: ${cfg.serviceTier}${cfg.serviceTier === 'fast' ? ' (premium pricing; see /status for the reported tier)' : ''}`);
    },
  });

  add({
    name: 'delegate', argHint: '[auto|parallel|off|default]',
    description: 'Set delegation independently of reasoning effort (this session)',
    run(args) {
      const cfg = app.runtime.config;
      const value = args.trim().toLowerCase();
      if (value && !['auto', 'parallel', 'off', 'default'].includes(value)) return out(c.red('Usage: /delegate auto|parallel|off|default'));
      if (value) cfg.delegationOverride = value === 'default' ? null : value;
      out(`Delegation: ${cfg.delegation} · effort: ${cfg.effort || 'auto'}${cfg.delegation === 'off' ? ' (no new workers)' : ' (each worker uses its own tokens)'}`);
    },
  });

  add({
    name: 'effort',
    get argHint() {
      const cfg = app.runtime.config;
      const levels = modelEffortLevels(cfg.model, cfg);
      return levels.length ? `[${levels.join('|')}|auto|default|status]` : 'status';
    },
    description: 'Set reasoning effort (/effort default: new conversations; /effort status: last Responses request)',
    async run(args) {
      const cfg = app.runtime.config;
      const model = cfg.model;
      const id = model.id;
      let choice = args.trim().toLowerCase();
      // Read-only, including on the gateway: don't refresh the picker's model list.
      if (choice === 'status') {
        const report = lastEffortReport(cfg, model);
        return out([`Current selection: ${effortSelection(cfg.effort)}`,
          ...(report ? effortLines(report) : ['No main Responses request recorded for this session and model.'])]);
      }
      const { levels, options } = await effortChoices(cfg);
      if (!levels.length) { out(c.dim(`${id} does not support reasoning effort.`)); return; }
      if (!choice) {
        const fallback = defaultEffort(model, cfg);
        // A level this model does not take goes out as the nearest one it does.
        const sent = effortToSend(cfg, model, cfg.effort);
        const current = !cfg.effort ? c.bold(`auto (${fallback ? `model default: ${fallback}` : 'not sent'})`)
          : `${c.bold(cfg.effort)}${sent !== cfg.effort ? c.yellow(` (${id} does not take it: maps to ${sent})`) : ''}`;
        choice = await app.showDialog(new SelectDialog({
          title: `Reasoning effort · ${id}`,
          question: `Current: ${current}`,
          options: options.map((o) => ({ label: `${o.label}${o.description ? ` ${c.dim(`(${o.description})`)}` : ''}`, value: o.value })),
        }));
        if (!choice) return;
      }
      if (choice === 'ultra') {
        choice = effortToSend(cfg, model, 'max');
        out(c.dim('Ultra is retired. Use /delegate parallel separately for automatic work splitting.'));
      }
      if (choice !== 'auto' && choice !== 'default' && !levels.includes(choice)) { out(c.red(`${id} does not take effort "${choice}". Use one of: ${levels.join(', ')}, auto, default`)); return; }
      const forget = choice === 'default';
      const wanted = (forget ? defaultChoice('effort') || cfg.configuredEffort : choice).trim().toLowerCase();
      const next = wanted && wanted !== 'auto' && wanted !== 'default' ? wanted : null;
      if (effortToSend(cfg, model, next) !== effortToSend(cfg, model, cfg.effort) && !(await confirmCacheLoss('Changing the effort'))) { out(c.dim('The effort was not changed.')); return; }
      // A 24-hour reasoning window is an explicit session choice, never a remembered default.
      cfg.effortOverride = forget ? defaultChoice('effort') : choice;
      cfg.effortBoost = null; // the user's choice replaces what the model set for itself with the Effort tool
      const note = choice === 'persistent' ? (app.saveChoices?.(), ` (${modelCapabilities(model, cfg).persistentMode === 'hosted' ? 'OpenAI hosted' : 'Sev local deadline + highest fixed effort'}; this run only; may use significantly more tokens)`) : keep(forget);
      out(`Effort set to ${c.bold(cfg.effort || 'auto')}${note}`);
    },
  });

  // After the gateway was connected: the configuration read again, with the remembered /model and /effort.
  const afterLogin = () => {
    const cfg = app.runtime.config;
    const model = cfg.model.id;
    reloadConfig();
    cfg.modelOverride = null;
    cfg.effortOverride = null;
    cfg.effortBoost = null;
    applyRememberedChoices(cfg, app.flags);
    if (cfg.model.id !== model) app.runtime.invalidateSystemPrompt();
  };
  const accountLine = (account) => `${account.name || ''}${account.email ? ` <${account.email}>` : ''} · balance ${c.bold(formatUsd(account.available_usd ?? account.balance_usd))}`;
  const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };
  // A check that goes over the network (a key, a model): the footer says so meanwhile, and Esc cancels it, as /doctor's.
  // (one step of the command: what waited is sent when the command ends, see SessionControl.run)
  const checking = (status, fn) => app.control.run({ status, idle: false }, fn);
  // Connecting the gateway (7bit.fun in /connect): a key of the user's account, made on the gateway's page and pasted
  // here (/login did this until 2026-11-19, and before that sent the browser to the gateway). As with the other
  // providers, a saved key is kept with Enter or replaced by pasting another; a refused one is asked for again, with
  // what the gateway said, three times at most.
  async function connectGateway() {
    const cfg = app.runtime.config;
    const url = cfg.gatewayUrl;
    const page = gatewayKeyPage(url);
    let saved = gatewayLogin(url);
    let error = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const typed = await app.showDialog(new TextInputDialog({
        title: `Connect ${hostOf(url)}`,
        body: [
          `Make an API key on ${c.blue(page)} (创建新密钥) and paste it here.`,
          c.dim(`The key is checked with the gateway, then kept in ${path.join(CONFIG_DIR, 'gateway.json')}, readable by you alone.`),
        ],
        question: 'API key:',
        placeholder: saved ? 'Enter: keep the saved key · or paste another (Ctrl+V)' : 'paste the key (Ctrl+V)',
        secret: true,
        allowEmpty: Boolean(saved),
        error,
      }));
      if (typed === null) { out(c.dim(saved ? `${hostOf(url)}: the saved key is kept.` : `${hostOf(url)} was not connected. /connect connects it.`)); return; }
      try {
        let account;
        if (typed) account = (await checking('Checking the key', (signal) => loginWithKey({ url, apiKey: typed, signal }))).balance;
        else account = await checking('Checking the saved key', (signal) => fetchGatewayAccount(saved, { signal }));
        afterLogin();
        out([`${c.green('✔')} Connected the gateway ${c.bold(url)}: ${cfg.model.label}`, accountLine(account), c.dim(`Top up and usage: ${page}`)]);
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
        if (e.status !== 401 && e.status !== 403) { out(c.red(`Cannot reach the gateway ${url}: ${e.message}`)); return; }
        if (!typed) { clearGatewayLogin(); saved = null; }
        error = `The gateway refused ${typed ? 'that' : 'the saved'} key (${e.status}${e.message ? `: ${e.message}` : ''}). ${typed ? `Check it on ${page}.` : 'Paste another.'}`;
      }
    }
    out(c.red(`${hostOf(url)} was not connected: the gateway refused the key three times. Check it on ${page}, then /connect again.`));
  }

  // After a provider was disconnected: the model in use, when its provider is not connected any more, gives way to the
  // default (which follows the providers still connected, see Config.defaultModelSpec). Returns what to say, or ''.
  function fallBack() {
    const cfg = app.runtime.config;
    if (cfg.providerConnected(cfg.model.provider)) return '';
    cfg.modelOverride = null;
    try { rememberChoice({ model: null }); } catch { /* the settings file cannot be written: for this session */ }
    app.runtime.invalidateSystemPrompt();
    const now = cfg.model;
    return cfg.providerConnected(now.provider)
      ? ` The model is ${c.bold(now.label)} now (the default).`
      : ` No connected provider serves a model now: /connect connects one.`;
  }

  // Forgetting the gateway's key (7bit.fun in /disconnect; /logout until 2026-11-19). (The paired computers do not
  // depend on it: they reach each other through the relay without any account.)
  function disconnectGateway() {
    const cfg = app.runtime.config;
    const had = clearGatewayLogin();
    out(had
      ? `Disconnected 7bit.fun: its key is forgotten.${fallBack()}`
      : c.dim(`7bit.fun (${cfg.gatewayUrl}) was not connected.`));
  }

  // ---------------------------------------------------------------- /connect: the providers of models

  // A provider's key, checked by asking for its models with it (the header the key goes in is found on the way); asked
  // again when refused, three times at most. Resolves with {apiKey, authHeader, listed}, or null (cancelled, refused,
  // unreachable: said).
  async function askProviderKey(info, existing) {
    const base = normalizeBaseUrl(info.baseUrl, info.protocol);
    let error = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const keep = Boolean(existing?.apiKey);
      const typed = await app.showDialog(new TextInputDialog({
        title: `Connect ${info.name}`,
        body: [
          info.keyPage ? `Make an API key on ${c.blue(info.keyPage)} and paste it here.` : `The API key for ${base}${info.keyless ? ' (none needed: Enter)' : ''}.`,
          c.dim(`${info.protocol === 'openai' ? 'OpenAI Chat Completions' : 'Anthropic Messages API'} · ${base} · kept in ${path.join(CONFIG_DIR, 'providers.json')}, readable by you alone.`),
        ],
        question: 'API key:',
        placeholder: keep ? 'Enter: keep the saved key · or paste another (Ctrl+V)' : info.keyless ? 'Enter: no key' : 'paste the key (Ctrl+V)',
        secret: true,
        allowEmpty: keep || Boolean(info.keyless),
        error,
      }));
      if (typed === null) { out(c.dim(`${info.name} was not connected.`)); return null; }
      const apiKey = typed || existing?.apiKey || '';
      try {
        const r = await checking(`Checking the key with ${info.name}`, (signal) => listProviderModels({ ...info, apiKey }, { signal }));
        return { apiKey, authHeader: r.authHeader, listed: r.models };
      } catch (e) {
        if (e.name === 'AbortError') return null;
        if (!e.refused) { out(c.red(`Cannot reach ${info.name}: ${e.message}`)); return null; }
        error = `${info.name} refused that key: ${e.message}`;
      }
    }
    out(c.red(`${info.name} was not connected: it refused the key three times.`));
    return null;
  }

  // Connect a provider: its key, the model to use now (or none), one request to that model (the protocol, the key, the
  // model: nothing is saved before it answers), then the connection is saved and /model switches to the model.
  async function connectProvider(info) {
    const existing = readConnections()[info.id];
    const key = await askProviderKey(info, existing);
    if (!key) return;
    const catalogue = info.modelsDev ? await checking('Reading models.dev', (signal) => modelsDevCatalogue({ signal })).catch(() => null) : null;
    const models = enrichModels(key.listed, catalogue, info.modelsDev);
    const cfg = app.runtime.config;
    const KEEP = '__keep__';
    // ("keep" only where the model in use can be used: with nothing else connected, one of this provider's is the model)
    const canKeep = cfg.providerConnected(cfg.model.provider) && cfg.model.provider !== info.id;
    const choice = models.length
      ? await app.showDialog(new SelectDialog({
        title: `Connect ${info.name} · model`,
        question: `${canKeep ? 'Use one of its models now?' : 'Which of its models?'} (/model switches any time; its models are ${info.id}/<model>)`,
        options: [
          ...(canKeep ? [{ label: `Keep using ${cfg.model.label}`, value: KEEP }] : []),
          ...models.map((m) => ({ label: m.id, value: m.id, description: [m.name, m.window ? `${formatTokens(m.window)} context` : '', m.price ? `$${m.price.input} / $${m.price.output} per M tokens` : ''].filter(Boolean).join(' · ') })),
        ],
        otherOption: true,
      }))
      : await app.showDialog(new TextInputDialog({
        title: `Connect ${info.name} · model`,
        body: [`${info.name} lists no models here: name the one to use, as ${info.name} documents it.`],
        question: 'Model:',
      }));
    if (choice === null || choice === undefined) { out(c.dim(`${info.name} was not connected.`)); return; }
    // One request: to the model chosen; with "keep", to the first one listed when the endpoint is the user's own (its
    // protocol is not known to work) or the key's header is not known yet (an Anthropic endpoint without a list).
    let authHeader = key.authHeader;
    let quirks = {};
    const tryModel = choice !== KEEP ? choice : (info.custom || !authHeader) ? models[0]?.id : null;
    if (tryModel) {
      try {
        ({ authHeader, quirks } = await checking(`Trying ${tryModel}`, (signal) => testProviderModel({ ...info, apiKey: key.apiKey, authHeader, model: tryModel }, { signal })));
      } catch (e) {
        if (e.name === 'AbortError') return;
        out(c.red(`${info.name} was not connected: ${tryModel} answered ${e.message}`));
        return;
      }
    }
    const kept = models.length ? models : choice !== KEEP ? [{ id: choice }] : [];
    saveConnection(info.id, {
      ...(info.custom ? { custom: true, name: info.name, protocol: info.protocol, baseUrl: info.baseUrl } : {}),
      // (another account of a provider stays one, with the name the user gave it)
      ...(existing?.preset ? { preset: existing.preset, ...(existing.baseUrl ? { protocol: existing.protocol, baseUrl: existing.baseUrl } : {}) } : {}),
      ...(existing?.name && !info.custom ? { name: existing.name } : {}),
      apiKey: key.apiKey,
      authHeader: info.protocol === 'openai' ? 'bearer' : authHeader || 'x-api-key',
      ...(Object.keys(quirks).length ? { quirks } : {}),
      // the model chosen: the default when this provider is the first connected (see Config.defaultModelSpec)
      ...(choice !== KEEP ? { model: choice } : existing?.model ? { model: existing.model } : {}),
      models: kept,
    });
    out([`${c.green('✔')} Connected ${c.bold(info.name)}${kept.length ? c.dim(` · ${kept.length} model${kept.length === 1 ? '' : 's'}`) : ''}`, c.dim(`Its models are ${info.id}/<model> in /model · /disconnect ${info.id} forgets the key.`)]);
    if (choice !== KEEP) await commands.get('model').run(`${info.id}/${choice}`);
  }

  // A provider of the user's own: a name (what its models are named after), the address, then as a built-in one.
  async function connectCustom(protocol) {
    const kind = protocol === 'openai' ? 'OpenAI-compatible' : 'Anthropic-compatible';
    const name = await app.showDialog(new TextInputDialog({
      title: `Your own provider (${kind})`,
      body: ['A name for it: its models are named <name>/<model> in /model (letters, digits and -).'],
      question: 'Name:',
      validate: (text) => {
        const id = cleanProviderId(text);
        if (!id) return 'Letters, digits and - only.';
        return reservedProviderId(id) ? `"${id}" is a built-in provider: pick it from the /connect list, or give another name.` : null;
      },
    }));
    if (!name) return;
    const id = cleanProviderId(name);
    const existing = readConnections()[id];
    const examples = protocol === 'openai' ? ['https://api.example.com/v1', 'http://localhost:1234/v1   (LM Studio)', 'http://localhost:8000/v1   (vLLM)'] : ['https://api.example.com/anthropic'];
    const typed = await app.showDialog(new TextInputDialog({
      title: `${name} (${kind})`,
      body: [`The address it takes requests at (${protocol === 'openai' ? 'POST <address>/chat/completions' : 'POST <address>/v1/messages'}), for example:`, ...examples.map((e) => c.dim(`  ${e}`))],
      question: 'Base URL:',
      initial: existing?.baseUrl || '',
      placeholder: 'https://…',
      validate: (text) => (validBaseUrl(normalizeBaseUrl(text, protocol)) ? null : 'An http(s) address.'),
    }));
    if (!typed) return;
    await connectProvider({ id, name: name.trim(), protocol, baseUrl: normalizeBaseUrl(typed, protocol), custom: true, keyless: true });
  }

  add({
    name: 'connect',
    argHint: '[provider]',
    description: 'Connect a model provider with its API key: 7bit.fun, Anthropic, OpenAI, DeepSeek, Kimi, GLM, Qwen, your own…',
    async run(args) {
      const connections = readConnections();
      const gatewayIn = Boolean(gatewayLogin(app.runtime.config.gatewayUrl));
      let choice = args.trim().toLowerCase();
      if (!choice) {
        const mark = (on) => (on ? c.green('✔ ') : '  ');
        const protocolName = (p) => (p === 'openai' ? 'OpenAI' : 'Anthropic');
        choice = await app.showDialog(new SelectDialog({
          title: 'Connect a provider',
          question: 'Several can be connected at once (✔): their models are all in /model. Picking a connected one again replaces its key.',
          options: [
            { label: `${mark(gatewayIn)}7bit.fun`, value: GATEWAY_PROVIDER, description: 'the gateway: Claude and GPT models, balance, the web page, your other computers' },
            ...PRESETS.map((p) => ({ label: `${mark(Boolean(connections[p.id]))}${p.name}`, value: p.id, description: `${protocolName(p.protocol)} protocol · ${hostOf(p.baseUrl)}` })),
            ...Object.entries(connections).filter(([, conn]) => conn?.custom).map(([id, conn]) => ({ label: `${mark(true)}${conn.name || id}`, value: id, description: `your own · ${protocolName(conn.protocol)} protocol · ${hostOf(conn.baseUrl)}` })),
            // (the other accounts added in the web console: their key replaced here)
            ...Object.entries(connections).filter(([id, conn]) => conn?.preset && providerInfo(id, connections)).map(([id, conn]) => ({ label: `${mark(true)}${conn.name || id}`, value: id, description: `${id}/<model> · another account` })),
            { label: '  Your own (Anthropic-compatible)', value: '__custom_anthropic__', description: 'any endpoint with POST /v1/messages' },
            { label: '  Your own (OpenAI-compatible)', value: '__custom_openai__', description: 'any endpoint with POST /chat/completions: relays, LM Studio, vLLM…' },
          ],
        }));
        if (!choice) return;
      }
      if (choice === GATEWAY_PROVIDER || choice === 'gateway' || choice === '7bit.fun') return connectGateway();
      if (choice === '__custom_anthropic__') return connectCustom('anthropic');
      if (choice === '__custom_openai__') return connectCustom('openai');
      const info = providerInfo(choice, connections);
      if (!info) { out(c.red(`There is no provider "${choice}". /connect lists them.`)); return; }
      await connectProvider(info.custom ? { ...info, keyless: true } : info);
    },
  });

  add({
    name: 'disconnect',
    argHint: '[provider]',
    description: 'Forget a model provider\'s key (including 7bit.fun); remote console access is independent',
    async run(args) {
      const cfg = app.runtime.config;
      let id = args.trim().toLowerCase();
      if (!id) {
        const options = connectedProviders().map((p) => ({ label: p.name, value: p.id, description: `${p.id}/<model>` }));
        if (gatewayLogin(cfg.gatewayUrl)) options.unshift({ label: '7bit.fun', value: GATEWAY_PROVIDER, description: 'disconnect its model API key' });
        if (!options.length) { out(c.dim('No provider is connected. /connect connects one.')); return; }
        id = await app.showDialog(new SelectDialog({
          title: 'Disconnect a provider',
          question: 'Its key is forgotten, and its models cannot be used until it is connected again.',
          options,
        }));
        if (!id) return;
      }
      if (id === GATEWAY_PROVIDER || id === 'gateway' || id === '7bit.fun') { disconnectGateway(); return; }
      const info = providerInfo(id);
      if (!removeConnection(id)) { out(c.dim(`${info?.name || id} is not connected.`)); return; }
      out(`Disconnected ${info?.name || id}: its key is forgotten.${fallBack()}`);
    },
  });

  add({
    name: 'status',
    description: 'Show version, model, API endpoint and session info',
    run() {
      const cfg = app.runtime.config;
      const mem = memoryFiles(app.cwd);
      const mcp = app.runtime.mcp.status();
      const last = app.runtime.agent.lastTransport;
      const report = lastEffortReport(cfg);
      const review = (app.runtime.agent.task || app.runtime.agent.lastTask)?.delivery?.summary();
      const caps = modelCapabilities(cfg.model, cfg);
      // lastTransport alone survives /clear and cannot identify the session or
      // the account that sent a Responses request (including a learned fallback).
      const attempt = report?.compatibility || report?.responses;
      const same = last && last.provider === cfg.model.provider && last.model === cfg.model.id &&
        (attempt ? attempt.status === 'ok' && last.protocol === (attempt.protocol || 'responses')
          : last.protocol !== 'responses' && !responsesRoute(cfg.model));
      const reasoning = same && Number.isFinite(last.reasoning) ? ` · ${last.reasoning} reasoning tokens` : '';
      const customPrompt = loadCustomPrompt(app.cwd, { id: cfg.promptOverride });
      const row = (k, v) => `${c.dim(padEnd(k, 18))} ${v}`;
      log([
        c.bold('Status'), '',
        row('Version', VERSION),
        row('Session ID', app.store.id),
        row('cwd', app.cwd),
        row('Provider', `${cfg.providerName(cfg.model.provider)} ${c.dim(`(${cfg.model.provider}/…)`)}${cfg.providerConnected(cfg.model.provider) ? '' : c.red(' not connected (/connect)')}`),
        row('Endpoint', cfg.endpointLabel),
        row('Connected', [...(gatewayLogin(cfg.gatewayUrl) ? [`7bit.fun ${c.dim(`(${gatewayLogin(cfg.gatewayUrl).account?.email || 'key of this machine'}; /cost shows the balance)`)}`] : []), ...connectedProviders().map((p) => p.name)].join(', ') || c.red('no provider (/connect)')),
        row('Model', `${cfg.model.label} ${c.dim(`(sent as "${cfg.model.id}", ${formatTokens(cfg.model.contextWindow)} context)`)}`),
        row('Protocol', modelRoute(cfg, cfg.model)?.protocol || 'not connected'),
        row('Effort', cfg.effort === 'persistent' ? `persistent (${caps.persistentMode || 'unsupported'})` : effortSelection(cfg.effort)),
        row('Delegation', cfg.delegation),
        row('Outcome checks', (app.runtime.agent.task || app.runtime.agent.lastTask)?.verification?.status || 'inactive'),
        ...(review ? [row('VisualCheck', [review.profile, ...review.views, review.interacted && 'interaction', review.gaps].filter(Boolean).join(' · '))] : []),
        row('Tool search', `${cfg.toolSearch} · ${caps.hostedSearch ? 'hosted' : 'local'}`),
        row('Fast', caps.fast ? cfg.effort === 'persistent' ? 'inactive during persistent' : cfg.serviceTier : 'unavailable on this route'),
        ...(same && (last.sentTier || last.effectiveTier) ? [row('Last tier', `sent ${last.sentTier || 'auto'} · reported ${last.effectiveTier || 'unknown'}`)] : []),
        row('Audio / video', caps.audioInput ? 'direct · sev -p --audio / --video' : 'not available on this route'),
        ...(report ? effortLines(report).map((line, i) => row(i ? '' : 'Last request', line + (i ? '' : reasoning)))
          : same ? [row('Last request', `${last.protocol} · sent ${last.sent || '–'} · reported ${last.effective || 'unknown'}${reasoning}${last.fallback ? ` · ${last.fallback}` : ''}`)] : []),
        row('System prompt', app.flags.systemPrompt !== undefined ? 'command line override'
          : customPrompt ? `${customPrompt.name} (${customPrompt.mode === 'append' ? 'append' : 'replace'} · ${customPrompt.file})`
          : 'built-in default'),
        row('Max output', cfg.model.provider === '7bit' && /^gpt-/.test(cfg.model.id) ? `gateway estimate ${formatTokens(cfg.maxOutputTokens)} (not a generation cap)` : formatTokens(outputLimit(cfg, cfg.model))),
        row('Prompt cache', cfg.promptCachingDisabled() ? 'off (DISABLE_PROMPT_CACHING)' : `on · TTL ${cfg.cacheTtl('main')} for the conversation, ${cfg.cacheTtl('other')} for sub-agents and compaction${cacheRefusals(cfg, cfg.model).length ? c.yellow(` · the endpoint refused: ${cacheRefusals(cfg, cfg.model).join(', ')}`) : ''}${app.runtime.systemPromptStale ? c.dim(' · memory/config changes reach the system prompt at /clear or /compact') : ''}`),
        row('Auto-compact', `at ${formatTokens(cfg.compactWindow())} tokens (the window, less room for the summary)`),
        row('Access', 'full (ImageGen requires separate approval)'),
        row('Checkpoints', `${app.runtime.checkpoints.list().length} (/rewind)`),
        row('Shell', `${app.runtime.shell.name} ${c.dim(app.runtime.shell.path)}`),
        row('ripgrep', hasRipgrep(cfg) ? 'yes' : 'no (using JS fallback)'),
        row('Memory', mem.length ? mem.map((m) => m.file).join(', ') : c.dim('none')),
        row('MCP servers', mcp.length ? mcp.map((m) => `${m.name} (${m.status})`).join(', ') : c.dim('none')),
        '',
        ...remoteLines(row),
      ], '');
    },
  });

  // /status about this session's name for the other sessions, and, where 7bit.fun is connected, whether it is online
  // there (its web page) and its name on the other computers.
  function remoteLines(row) {
    const cfg = app.runtime.config;
    const me = app.peerLabel();
    if (!gatewayLogin(cfg.gatewayUrl)) return [row('Name', `@${me} ${c.dim('(for the other sessions of this computer; /rename changes it)')}`)];
    return [
      row('Other computers', app.remoteState().text),
      row('Name', `@${me} ${c.dim(`(on your other computers: @${machineName(cfg.env)}/${me}; /rename changes it)`)}`),
    ];
  }

  add({
    name: 'cost',
    aliases: ['usage'],
    description: 'Show token usage for this session (and the gateway balance)',
    async run() {
      const a = app.agent;
      const u = a.totalUsage();
      const b = a.subUsage;
      const cacheLines = a.cache.describe();
      const trace = a.trace?.summary();
      const toolCalls = trace?.tools?.reduce((n, item) => n + item.calls, 0) || 0;
      const toolSuccesses = trace?.tools?.reduce((n, item) => n + item.successes, 0) || 0;
      out([
        `Total cost:    ${formatUsd(app.cost)} ${c.dim('for this conversation, at list prices (sub-agents, compaction and side requests included)')}`,
        `Total input:   ${formatTokens(u.input + u.cacheRead + u.cacheWrite)} tokens ${c.dim(`(${formatTokens(u.cacheRead)} cache read, ${formatTokens(u.cacheWrite)} cache write${u.cacheWrite1h ? `, ${formatTokens(u.cacheWrite1h)} of it for 1 hour` : ''})`)}`,
        `Total output:  ${formatTokens(u.output)} tokens`,
        `API requests:  ${u.requests}${u.compactions ? c.dim(` + ${u.compactions} to compact the conversation`) : ''}`,
        ...cacheLines.map((line, i) => (i ? c.dim(line) : line)),
        ...(trace ? [`Trace:         ${trace.requests} requests · ${toolCalls} tool calls${toolCalls ? ` · ${Math.round((toolSuccesses / toolCalls) * 100)}% tool success` : ''} · ${trace.compactions} compactions`] : []),
        ...(b.runs ? [c.dim(`Sub-agents:    ${b.runs} run${b.runs === 1 ? '' : 's'}, ${b.requests + b.compactions} request${b.requests + b.compactions === 1 ? '' : 's'}, ${formatTokens(b.input + b.cacheRead + b.cacheWrite)} input (${formatTokens(b.cacheRead)} cached), ${formatTokens(b.output)} output; included in the totals`)] : []),
        `Session time:  ${formatDuration(Date.now() - app.sessionStart)}`,
      ]);
      const cfg = app.runtime.config;
      const saved = gatewayLogin(cfg.gatewayUrl);
      if (!saved) return;
      try {
        const account = await fetchGatewayAccount(saved);
        out([
          `Gateway:       ${accountLine(account)}${Number(account.reserved_usd) ? c.dim(` (${formatUsd(account.reserved_usd)} held for requests in flight)`) : ''}`,
          c.dim(`               ${account.request_count} requests in all, ${formatTokens(account.input_tokens + account.cache_read_input_tokens + account.cache_creation_input_tokens)} input, ${formatTokens(account.output_tokens)} output · top up and usage: ${cfg.gatewayUrl}/user`),
        ]);
      } catch (e) {
        out(c.yellow(`Gateway: could not read the balance (${e.message})`));
      }
    },
  });

  add({
    name: 'trace',
    argHint: '[recent count]',
    description: 'Show runtime quality metrics and the privacy-preserving trace file',
    run(args) {
      const trace = app.runtime.trace;
      if (!trace) { out(c.dim('Runtime trace is unavailable.')); return; }
      const summary = trace.summary();
      const lines = [
        `Trace file:    ${summary.file || c.dim('(not persisted: no session id)')}`,
        `Enabled:       ${summary.enabled ? 'yes' : 'no'}`,
        `Turns:         ${summary.turns}`,
        `Requests:      ${summary.requests} (${summary.request_successes} succeeded, ${summary.request_failures} failed)`,
        `Cache:         ${summary.cache_hits} hits${summary.cache_misses ? `, ${summary.cache_misses} misses` : ''}${summary.cache_hit_rate == null ? '' : ` (${Math.round(summary.cache_hit_rate * 100)}% request hit rate)`}`,
        `Compactions:   ${summary.compactions}${summary.compaction_failures ? ` (${summary.compaction_failures} failed)` : ''}`,
      ];
      if (summary.tools.length) {
        lines.push('', 'Tools:');
        for (const tool of summary.tools) lines.push(`  ${padEnd(tool.name, 18)} ${tool.calls} calls · ${Math.round((tool.success_rate || 0) * 100)}% success · ${Math.round(tool.avg_duration_ms)}ms avg · ${formatTokens(tool.output_tokens_estimate)} output tokens est.`);
      }
      const count = Math.max(0, Math.min(50, parseInt(args, 10) || 0));
      if (count) {
        lines.push('', `Recent events (${count}):`);
        lines.push(...trace.recent(count).map((event) => c.dim(JSON.stringify(event))));
      }
      out(lines);
    },
  });

  add({
    name: 'context',
    description: 'Show context window usage',
    run() {
      const cfg = app.runtime.config;
      const a = app.agent;
      const window = cfg.model.contextWindow;
      const threshold = cfg.compactWindow();
      const sys = estimateTokens(app.runtime.systemPrompt());
      const tools = estimateTokens(a.toolSchemas());
      const msgs = messageTokens(a.messages);
      const used = a.lastContextTokens ? a.contextEstimate : sys + tools + msgs;
      const barW = 40;
      const fill = Math.min(barW, Math.round((used / window) * barW));
      const mark = Math.min(barW - 1, Math.round((threshold / window) * barW));
      let bar = '';
      for (let i = 0; i < barW; i++) bar += i < fill ? c.claude('█') : i === mark ? c.yellow('┃') : c.dim(glyphs.track);
      out([
        `${bar}  ${c.bold(formatTokens(used))} / ${formatTokens(window)} tokens (${Math.round((used / window) * 100)}%)`,
        c.dim(`System prompt ~${formatTokens(sys)} · Tools ~${formatTokens(tools)} · Messages ~${formatTokens(msgs)} (${a.messages.length})`),
        c.dim(`Auto-compact at ${formatTokens(threshold)} tokens (┃) — ${Math.max(0, Math.round((1 - used / threshold) * 100))}% left`),
      ]);
    },
  });

  add({
    name: 'init',
    description: 'Initialize a SEV.md file with codebase documentation',
    run() { return app.startTurn(INIT_PROMPT, { echo: false }); },
  });

  add({
    name: 'review',
    argHint: '[focus]',
    description: 'Review the current changes (git diff) for bugs',
    run(args) {
      return app.startTurn(`Review the uncommitted changes in this repository (run git status and git diff, including staged changes). Look for correctness bugs, edge cases, security issues and leftover debug code. Report concrete findings with file_path:line_number references, most severe first. Do not modify files.${args ? `\nFocus: ${args}` : ''}`, { echo: false });
    },
  });

  add({
    name: 'memory',
    description: 'Show memory files (SEV.md and auto memory); use # to add memories',
    run() {
      const mem = memoryFiles(app.cwd);
      const lines = mem.length ? mem.map((m) => `${m.file} ${c.dim(`(${m.scope}, ${m.text.split('\n').length} lines)`)}`) : [c.dim('No instruction files. Start a message with # to save one, or run /init.')];
      if (app.runtime.config.autoMemoryEnabled) {
        const files = listAutoMemories(app.runtime.memoryDir);
        lines.push('', `Auto memory: ${app.runtime.memoryDir} ${c.dim(`(${files.length} memor${files.length === 1 ? 'y' : 'ies'}; the agent maintains these itself)`)}`);
        lines.push(...files.slice(0, 30).map((f) => c.dim(`  ${f}`)));
        if (files.length > 30) lines.push(c.dim(`  … +${files.length - 30} more`));
      } else {
        lines.push('', c.dim('Auto memory is off (SEV_DISABLE_AUTO_MEMORY).'));
      }
      out(lines);
    },
  });

  add({
    name: 'tasks',
    argHint: '[kill ID]',
    description: 'List background agents, or stop one',
    run(args) {
      const tasks = app.runtime.tasks;
      const [action, id] = args.split(/\s+/).filter(Boolean);
      if (action === 'kill' && id) { out(tasks.kill(id) ? `Stopping ${c.bold(id)}` : c.red(`${id} is not running`)); return; }
      const list = tasks.list();
      out(list.length
        ? list.map((t) => `${c.bold(t.id)} ${t.status === 'running' ? c.yellow(t.status) : t.status === 'completed' ? c.green(t.status) : c.red(t.status)} ${c.dim(`${t.subagentType} · ${formatDuration((t.ended || Date.now()) - t.started)}`)} ${truncate(t.description, 60)}`)
        : [c.dim('No background agents. The agent starts them with Task run_in_background.')]);
    },
  });

  add({
    name: 'update',
    description: `Look for a newer ${APP_NAME} on npm now and install it`,
    async run() { out(c.dim(`Version ${VERSION} · checking npm…`)); await app.updateFromNpm(); },
  });

  add({
    name: 'peers',
    aliases: ['sessions'],
    argHint: '[name NEW-NAME]',
    description: 'List the other sessions, on this computer and on your paired computers (/pair); send one a task with @name ...',
    async run(args) {
      const [action, ...rest] = args.split(/\s+/).filter(Boolean);
      if (action === 'name' && rest.length) { out(`This session is now ${c.bold('@' + app.renameSession(rest.join('-')))}`); return; }
      const { me, local, remote, online } = await app.listAllPeers();
      out([
        `This session: ${c.bold('@' + me.name)} ${c.dim(displayPath(me.cwd, app.cwd))}${online ? c.dim(` · from other computers: @${me.label}`) : ''}`,
        ...local.map((p) => `${c.bold('@' + p.name)} ${c.dim(`${p.cwd} · pid ${p.pid}`)}`),
        ...(remote.length ? [c.dim('On your paired computers:'), ...remote.map((p) => `${c.bold('@' + p.label)} ${c.dim(`${p.cwd}${p.busy ? ' · busy' : ''}`)}`)] : []),
        ...(local.length || remote.length ? [] : [c.dim('No other session is running.')]),
        c.dim(online
          ? 'Type "@" for the combined file/session list, "@name task" to send a task; its answer is shown here. On another computer: "@computer/name task", or "@computer task" when it runs one session. /rename names this session. The agent can use ListPeers / MessagePeer too.'
          : 'Type "@" for the combined file/session list, "@name task" to send a task; its answer is shown here. Sessions on your other computers show up here once this computer is paired with them (/pair; /status says why it is not connected).'),
      ]);
    },
  });

  // The local web console and password-protected remote access through its own operator-issued relay credential.
  const remoteUsage = '/web remote [setup|on|off|rename|password|logout]';
  add({
    name: 'web',
    argHint: '[remote [setup|on|off|rename|password|logout]]',
    description: 'Open the local web console; /web remote setup configures its independent relay, /web remote on enables password-protected access',
    async run(args) {
      const [what = '', action = '', ...extra] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const web = await import('../web/server.js');
      if (what === 'remote' && !extra.length) return remoteAccess(web, action);
      if (what) { out(c.red(`/web, or ${remoteUsage}（不要在命令行附上令牌）`)); return; }
      out(c.dim('Starting the web console…'));
      try {
        const { url, port } = await web.ensureWebServer();
        const opened = await web.openBrowser(url);
        out(`${c.green('✔')} Web console: ${c.blue(`http://127.0.0.1:${port}`)}${opened ? c.dim(' (opened in your browser)') : ''}`);
        if (!opened) out(c.dim(`Open this link to log in: ${url}`));
      } catch (e) {
        out(c.red(`Could not start the web console: ${e.message}`));
      }
    },
  });

  async function askPassword(ra) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const first = await app.showDialog(new TextInputDialog({
        title: '远程访问密码',
        body: [`在手机或别的电脑上打开控制台时要输入它。至少 ${ra.MIN_PASSWORD} 位（空格不算）；它能让人在这台电脑上执行命令，请用强密码。`, c.dim('本机只保存密码哈希；登录流量经过中继，请只使用信任的运营方。')],
        question: '密码:',
        secret: true,
        validate: (t) => (t.replace(/\s+/g, '').length < ra.MIN_PASSWORD ? `至少 ${ra.MIN_PASSWORD} 位` : null),
      }));
      if (first === null) return null;
      const again = await app.showDialog(new TextInputDialog({ title: '远程访问密码', body: ['再输一次。'], question: '密码:', secret: true }));
      if (again === null) return null;
      if (again === first) return first;
      out(c.yellow('两次输入不一样，再来一次。'));
    }
    return null;
  }

  // Only the local console secret goes to this verified loopback server. The relay credential is never a CLI
  // argument and is not passed to this API by the terminal.
  async function consoleRemote(web, suffix = '', body) {
    const state = JSON.parse(fs.readFileSync(web.stateFile(), 'utf8'));
    if (!(await web.consoleIsOurs(state))) throw new Error('本机控制台身份未验证');
    const res = await fetch(`http://127.0.0.1:${state.port}/api/remote${suffix}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(body ? 35_000 : 3000),
      headers: { authorization: `Bearer ${state.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || '本机控制台请求失败');
    return result;
  }

  async function remoteStatus(web, waitOnline = 0) {
    await web.ensureWebServer();
    const until = Date.now() + waitOnline;
    for (;;) {
      const view = await consoleRemote(web);
      if (typeof view.relayConfigured !== 'boolean') throw new Error('控制台还在运行旧版本，请等待会话空闲后再试');
      if (Date.now() >= until || ['online', 'error'].includes(view.tunnel?.status)) return view;
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  async function setupRelay(ra, web) {
    if (app.host) { out(c.red('请在本机终端或本机控制台「远程访问」页配置中继')); return; }
    const before = ra.readRelay();
    const url = await app.showDialog(new TextInputDialog({
      title: '配置独立中继', question: '运营方提供的中继控制地址:', placeholder: 'https://remote.market3.fun', initial: before?.relayUrl || '',
      body: ['中继会转发登录和控制台流量。请核对运营方提供的 HTTPS 源地址，不要输入带账号、路径或查询参数的地址。', '开发时仅回环 IP 字面量可以用 HTTP。'],
      validate: (s) => { try { ra.normalizeRelayUrl(s); return null; } catch (e) { return e.message; } },
    }));
    if (url === null) return;
    const relayUrl = ra.normalizeRelayUrl(url);
    const token = await app.showDialog(new TextInputDialog({
      title: '信任此中继并验证', question: '该运营方签发的专用中继令牌:', secret: true,
      body: [`只发送到：${relayUrl}`, ...(before && before.relayUrl !== relayUrl ? [`将替换中继 ${before.relayUrl}，必须使用新中继的令牌。`] : []),
        '不要输入模型 API Key。地址和令牌验证后一起保存在本机；Esc 取消。',
        ...(before ? ['换令牌也可能改变访问域名和选机列表，不会自动清除已有登录。不再信任旧中继时请先关闭访问并修改密码。'] : []),
        ra.readRemote().enabled ? '远程访问已开启，保存后这台电脑会接入此中继。' : '保存配置不会开启远程访问。'],
      validate: (s) => ra.validRelayToken(s) ? null : '令牌格式不正确，请检查运营方提供的专用令牌',
    }));
    if (token === null) return;
    const h = await ra.configureRelay({ url: relayUrl, token });
    const d = ra.readRemote();
    out([`独立中继已验证，已分配地址：${h.handle}.${h.domain}`, c.dim(`${d.enabled ? '/web remote 查看连接状态' : '/web remote on 使用这个前缀开启访问'}${h.canRename ? '；/web remote rename 修改前缀' : '；运营方未开放改名'}。`)]);
    if (d.enabled && ra.hasPassword(d)) await web.ensureWebServer();
  }

  async function remoteAccess(web, action) {
    const ra = await import('../web/remote-access.js');
    if (action === 'setup') {
      try { await setupRelay(ra, web); } catch (e) { out(c.red(e.message)); }
      return;
    }
    if (action === 'off') {
      ra.setEnabled(false);
      out(`${c.green('✔')} 远程访问已关闭：${c.dim('外网打不开这台电脑的控制台了（本机的 /web 照常可用）。')}`);
      return;
    }
    if (action === 'logout') {
      ra.endAllSessions();
      out(`${c.green('✔')} 所有远程登录的设备都已退出，下次要重新输密码。`);
      return;
    }
    if (action === 'password') {
      const pw = await askPassword(ra);
      if (!pw) { out(c.dim('密码没有改。')); return; }
      ra.setPassword(pw);
      out(`${c.green('✔')} 密码已修改，所有远程登录的设备都已退出。`);
      return;
    }
    const relay = ra.readRelay();
    const setupHint = `${ra.NEEDS_RELAY}：在本机运行 /web remote setup。`;
    if (action === 'rename') {
      if (app.host) { out(c.red('只能在本机终端或本机控制台修改域名前缀')); return; }
      if (!relay) { out(c.red(setupHint)); return; }
      try {
        const h = await ra.addressPrefix(relay);
        if (!h.canRename) { out(c.yellow('运营方未允许修改域名前缀')); return; }
        const wanted = await app.showDialog(new TextInputDialog({ title: '修改域名前缀', initial: h.handle, question: '新前缀:',
          body: [`当前地址：${h.handle}.${h.domain}。修改后旧地址将失效，同一令牌下的电脑都会使用新地址。`, '3–20 个小写字母、数字或 -，字母开头且不以 - 结尾。'] }));
        if (!wanted || wanted === h.handle) return;
        await web.ensureWebServer();
        if (!ra.sameRelay(relay, ra.readRelay())) throw new Error('中继配置已更改，请重新确认');
        const next = await consoleRemote(web, '/handle', { handle: wanted.trim().toLowerCase() });
        out(`已更新域名前缀：${next.handle}.${next.domain}`);
      } catch (e) { out(c.red(e.message)); }
      return;
    }
    if (action === 'on') {
      if (!relay) { out(c.red(setupHint)); return; }
      if (!ra.hasPassword()) {
        const pw = await askPassword(ra);
        if (!pw) { out(c.dim('远程访问没有开启。')); return; }
        ra.setPassword(pw);
      }
      try {
        await ra.addressPrefix(relay);
        if (!ra.sameRelay(relay, ra.readRelay())) throw new Error('中继配置已更改，请重新确认');
        ra.setEnabled(true);
      } catch (e) { out(c.red(e.message)); return; }
      out(c.dim('正在连接独立中继…'));
    } else if (action) { out(c.red(remoteUsage)); return; }
    const d = ra.readRemote();
    if (!d.enabled || !relay) {
      out([`远程访问：${d.enabled ? c.yellow('未连接') : c.dim('关闭')}`, !relay ? setupHint : c.dim('/web remote on 使用已分配的前缀开启密码访问。'),
        c.dim('/web remote password 设置或修改密码 · /web remote logout 让设备全部退出 · /web remote off 关闭')]);
      return;
    }
    let view;
    try { view = await remoteStatus(web, action === 'on' ? 12_000 : 0); } catch (e) { out(c.red(`读不到控制台状态：${e.message}`)); return; }
    const t = view.tunnel || {};
    const lines = [];
    if (t.status === 'online') lines.push(`${c.green('✔')} 远程访问已开启：${c.bold(c.blue(`https://${t.host}`))}`, c.dim('在手机上打开它，输入密码。电脑休眠或关机时打不开；Sev 的任何会话启动时都会把它重新接上。'));
    else if (t.status === 'error') lines.push(c.red(`远程访问没有接上：${t.error}`));
    else lines.push(c.yellow(`远程访问正在连接独立中继…${t.error ? c.dim(`（${t.error}）`) : ''}`));
    lines.push(c.dim(`登录着的设备 ${view.sessions?.length || 0} 台 · /web remote logout 让它们全部退出 · /web remote password 改密码 · /web remote off 关闭`));
    out(lines);
  }

  // Pairing this computer with another (pairing.js), as remote desktop programs pair: one shows a code, the other types
  // it. Then the sessions of the two can send each other tasks (@computer/name ...), through the relay, sealed end to
  // end; no account is involved.
  add({
    name: 'pair',
    argHint: '[CODE | cancel]',
    description: 'Pair this computer with another, as remote desktop programs do: /pair shows a code, /pair CODE on the other computer takes it; then their sessions can send each other tasks',
    async run(args) {
      const arg = args.trim();
      if (arg === 'cancel') {
        if (app.pairing) { app.pairing.abort(); out('The pairing code is cancelled.'); } else out(c.dim('No pairing code is shown now.'));
        return;
      }
      const name = machineName(app.config.env);
      if (arg) {
        if (!parseCode(arg)) { out(c.red('A pairing code is nine digits, as the other computer shows it: /pair 482 913 706')); return; }
        try {
          const d = await checking('Pairing', (signal) => joinPairing({ code: arg, name, signal }));
          out([`${c.green('✔')} Paired with ${c.bold(d.name)}.`, c.dim(`The sessions of the two computers can send each other tasks now: @${d.name}/session task, or ask the agent. /devices lists your paired computers.`)]);
          app.syncRemote();
        } catch (e) { if (e.name !== 'AbortError') out(c.red(`Not paired: ${e.message}`)); }
        return;
      }
      if (app.pairing) { out(c.dim('A pairing code is shown already (above). /pair cancel cancels it.')); return; }
      const ctrl = new AbortController();
      app.pairing = ctrl;
      hostPairing({
        name, signal: ctrl.signal,
        onCode: (code, until) => out([
          `Pairing code: ${c.bold(formatCode(code))}  ${c.dim(`(until ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`)}`,
          c.dim(`On the other computer: /pair ${code}, or in its web console 我的电脑 → 添加电脑. A wrong code may be tried three times. /pair cancel cancels it.`),
        ]),
      }).then((d) => {
        app.print(resultLines([`${c.green('✔')} Paired with ${c.bold(d.name)}.`, c.dim('Its sessions and the sessions here can send each other tasks now. /devices lists your paired computers, and sets which ones ask you first.')]), '');
        app.syncRemote();
      }, (e) => {
        if (e.name !== 'AbortError') app.notice(`Not paired: ${e.message}`, 'warn');
      }).finally(() => { if (app.pairing === ctrl) app.pairing = null; });
    },
  });

  // The computers paired with this one (devices.js): their tasks run at once or ask first, and unpairing.
  add({
    name: 'devices',
    argHint: '[ask|run|remove NAME]',
    description: 'Your paired computers (/pair pairs one): list them, set whether their tasks ask you first (ask) or run at once (run), or unpair one (remove)',
    async run(args) {
      const [action = '', ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const what = rest.join(' ');
      try {
        if (action === 'remove') {
          if (!what) { out(c.red('/devices remove NAME')); return; }
          const removed = removePaired(what);
          if (!removed.length) { out(c.yellow(`No paired computer "${what}".`)); return; }
          // (told before this session lets go of the relay: with no paired computer left it disconnects)
          await (app.remote || new RelayClient({ session: null })).tellUnpaired().catch(() => {});
          await app.syncRemote();
          out(`${c.green('✔')} Unpaired ${removed.map((d) => d.name).join(', ')}: it cannot reach the sessions here any more, and is told to forget this computer too.`);
          return;
        }
        if (action === 'ask' || action === 'run') {
          if (!what) { out(c.red(`/devices ${action} NAME`)); return; }
          const set = setPairedMode(what, action);
          out(set.length ? `${c.green('✔')} ${set.map((d) => d.name).join(', ')}: ${action === 'ask' ? 'its tasks wait for you to allow each.' : 'its tasks run at once.'}` : c.yellow(`No paired computer "${what}".`));
          return;
        }
        if (action) { out(c.red('/devices, /devices ask|run NAME, /devices remove NAME')); return; }
      } catch (e) { out(c.red(e.message)); return; }
      const { devices } = readPaired();
      const rows = Object.entries(devices).sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0));
      let me = null;
      try { me = deviceIdentity(); } catch (e) { out(c.yellow(e.message)); }
      await app.refreshRemotePeers();
      const sessions = (id) => app.remotePeers.filter((p) => p.device === id).length;
      out([
        `This computer: ${c.bold(machineName(app.config.env))}${me ? c.dim(` · device ${me.id}`) : ''}`,
        ...(rows.length
          ? [c.dim('Paired computers:'), ...rows.map(([id, d]) => {
            const n = sessions(id);
            return `  ${c.bold(d.name)} ${n ? c.green(`● ${n} session${n === 1 ? '' : 's'}`) : c.dim('○ no session connected')} ${d.mode === 'ask' ? c.yellow('asks first') : c.dim('runs at once')} ${c.dim(`· paired ${new Date(d.pairedAt).toLocaleDateString()} · ${id}`)}`;
          })]
          : [c.dim('No paired computer yet: /pair shows a code to type on the other one.')]),
        c.dim('/pair pairs another computer · /devices ask|run NAME · /devices remove NAME unpairs one. Sessions of this computer talk to each other directly.'),
      ]);
    },
  });

  add({
    name: 'rename',
    argHint: '<name>',
    argRequired: true,
    description: 'Name this session: the other sessions send it tasks with @name, and it is the title (tab, /resume, the web page)',
    run(args) {
      const name = args.trim();
      if (!name) { out(`This session is ${c.bold('@' + app.peerLabel())}. /rename NAME gives it another name.`); return; }
      const got = app.renameSession(name);
      const note = got !== cleanName(name) ? c.dim(' (another session on this computer has that name)') : '';
      out(`This session is now ${c.bold('@' + got)}${note}${app.remote ? c.dim(` · from your other computers: @${machineName(app.config.env)}/${got}`) : ''}`);
    },
  });

  add({
    name: 'rewind',
    aliases: ['checkpoint'],
    description: 'Go back to an earlier prompt (or esc esc): restore the code and/or the conversation, or summarize part of it',
    async run() {
      const store = app.runtime.checkpoints;
      // Like Claude Code: the prompts of the session, the newest at the bottom and highlighted; above them the
      // conversation before a /clear of this process. "Never mind" comes back to this list.
      let entry;
      let mode;
      for (;;) {
        const entries = store.list().slice(0, 30).reverse();
        const previous = app.previousSession;
        if (!entries.length && !previous) { out(c.dim('No checkpoints yet: one is created for every prompt you send.')); return; }
        const options = entries.map((e) => {
          const n = store.filesSince(e.id).length;
          return {
            label: truncate(e.label || '(empty prompt)', 60),
            value: e.id,
            description: `${new Date(e.time).toLocaleTimeString()} · ${n ? `${n} file${n === 1 ? '' : 's'} changed since` : 'no file changes since'}${e.conversationValid ? '' : ' · conversation compacted since'}`,
          };
        });
        if (previous) options.unshift({ label: `/resume ${previous.id.slice(0, 8)} (previous session)`, value: 'previous', description: 'the conversation before /clear' });
        const id = await app.showDialog(new SelectDialog({
          title: 'Rewind',
          question: 'Go back to which prompt? (the code and/or the conversation as they were before it)',
          color: c.blue,
          options,
          selected: options.length - 1,
        }));
        if (!id) return;
        if (app.isTurnRunning()) { out(c.yellow('A turn started meanwhile: /rewind again once it is done.')); return; }
        if (id === 'previous') {
          await app.control.run({ status: 'Resuming' }, (signal) => app.loadSession(previous.file, previous.id, { reset: true, signal }));
          return;
        }
        entry = store.get(id);
        const files = store.filesSince(id);
        const valid = entry.conversationValid;
        const actions = [];
        if (files.length && valid) actions.push({ label: 'Restore code and conversation', value: 'both', description: `${files.length} file(s) go back and the chat continues from before this prompt` });
        if (valid) actions.push({ label: 'Restore conversation', value: 'conversation', description: files.length ? 'the chat continues from before this prompt; files stay as they are' : 'the chat continues from before this prompt' });
        if (files.length) actions.push({ label: 'Restore code', value: 'code', description: `${files.length} file(s) go back; the conversation stays as it is` });
        if (valid) actions.push({ label: 'Summarize from here', value: 'summarize-after', description: 'this prompt and everything after it become a summary, to free context' });
        if (valid && entry.messageIndex > 0) actions.push({ label: 'Summarize up to here', value: 'summarize-before', description: 'everything before this prompt becomes a summary; the rest stays as it is' });
        if (!actions.length) { out(c.dim('Nothing to restore for that prompt (the conversation was compacted and no files changed).')); return; }
        actions.push({ label: 'Never mind', value: 'cancel', description: 'back to the list' });
        mode = await app.showDialog(new SelectDialog({ title: 'Rewind', question: `At: ${c.bold(truncate(entry.label || '(empty prompt)', 60))}`, color: c.blue, options: actions, cancelValue: 'cancel' }));
        if (mode && mode !== 'cancel' && app.isTurnRunning()) { out(c.yellow('A turn started meanwhile: /rewind again once it is done.')); return; }
        if (mode && mode !== 'cancel') break;
      }
      const id = entry.id;
      if (mode.startsWith('summarize-')) {
        const part = mode === 'summarize-after' ? 'after' : 'before';
        const prompt = promptAt(app.agent, entry);
        const index = entry.messageIndex;
        await app.control.run({}, async (signal) => {
          try {
            await app.agent.summarizePart(index, { part, label: entry.label, signal });
            store.summarized(id, part, index);
            app.emit('conversation', { reason: 'rewind' });
            // as Claude Code does: the prompt to send again or edit; not over what was typed while it summarized
            if (part === 'after' && prompt) app.emit('draft', { text: prompt, ifEmpty: true });
          } catch (e) {
            if (!signal.aborted) out(c.red(`Could not summarize: ${e.message}`));
            else out(c.red('Summarizing interrupted'));
          }
        });
        return;
      }
      let result;
      try { result = rewind(app.agent, store, id, mode); } catch (e) { out(c.red(e.message)); return; }
      const lines = [];
      if (result.restore) {
        const r = result.restore;
        lines.push(`Restored ${r.restored.length} file${r.restored.length === 1 ? '' : 's'}${r.removed.length ? `, deleted ${r.removed.length} created since` : ''}${r.skipped.length ? `, ${c.red(`could not restore ${r.skipped.length}`)}` : ''}`);
        lines.push(...[...r.restored, ...r.removed].slice(0, 12).map((f) => c.dim(`  ${displayPath(f, app.cwd)}`)));
        lines.push(...r.skipped.slice(0, 5).map((f) => c.red(`  skipped: ${f}`)));
      }
      if (result.conversation) lines.push(`Conversation rewound to before: ${truncate(result.prompt, 60)}`);
      if (result.conversation) app.emit('conversation', { reason: 'rewind' });
      out(lines);
      if (result.conversation && result.prompt) app.emit('draft', { text: result.prompt });
    },
  });

  add({
    name: 'resume',
    argHint: '[session id]',
    description: 'Resume a previous conversation',
    async run(args) {
      const sessions = (await SessionStore.listAsync(app.cwd)).filter((s) => s.id !== app.store.id);
      if (!sessions.length) { out(c.dim('No previous conversations in this directory.')); return; }
      let chosen = args ? sessions.find((s) => s.id.startsWith(args.trim())) : null;
      if (!chosen) {
        const id = await app.showDialog(new SelectDialog({
          title: 'Resume a conversation',
          options: sessions.slice(0, 20).map((s) => ({
            label: `${truncate(s.title, 60)}`,
            value: s.id,
            description: `${new Date(s.mtime).toLocaleString()} · ${s.count} messages · ${s.id.slice(0, 8)}`,
          })),
        }));
        if (!id) return;
        chosen = sessions.find((s) => s.id === id);
      }
      // (a task of another session or a background agent's report may have started a turn while the list was open)
      if (app.isTurnRunning()) { out(c.yellow('A turn started meanwhile: /resume again once it is done.')); return; }
      const elsewhere = openElsewhere(chosen.id);
      if (elsewhere) { out(c.yellow(elsewhere)); return; }
      await app.control.run({ status: 'Resuming' }, (signal) => app.loadSession(chosen.file, chosen.id, { reset: true, signal }));
    },
  });

  add({
    name: 'todos',
    description: 'Show the current todo list',
    run() {
      const todos = app.agent.todos;
      log(todos.length ? renderTodos(todos) : resultLines([c.dim('No todos')]), '');
    },
  });

  add({
    name: 'agents',
    description: 'List available sub-agent types',
    run() {
      const lines = [];
      for (const a of app.runtime.agents.values()) {
        const model = a.model === 'decision' && app.config.decisionModelSpec ? ` · ${app.config.resolveModel(app.config.decisionModelSpec).label}` : '';
        lines.push(`${c.bold(a.name)} ${c.dim(`(${a.source === 'built-in' ? 'built-in' : a.source}${model})`)}`, c.dim('  ' + truncate(a.description, app.width - 12)));
      }
      lines.push(c.dim(`Add custom agents as markdown files in .claude/agents/ or ${path.join(CONFIG_DIR, 'agents')}`));
      if (!app.config.decisionModelSpec) lines.push(c.dim('Set decisionModel (/config set decisionModel <provider/model>) to have a stronger model plan, decide and review: the architect and reviewer agents'));
      out(lines);
    },
  });

  add({
    name: 'mcp',
    description: 'Show MCP server status',
    run() {
      const status = app.runtime.mcp.status();
      if (!status.length) { out(c.dim(`No MCP servers configured. Add them to .mcp.json or "mcpServers" in ${path.join(CONFIG_DIR, 'settings.json')}.`)); return; }
      out(status.map((s) => `${s.status === 'connected' ? c.green('✔') : c.red('✘')} ${c.bold(s.name)} ${c.dim(s.status === 'connected' ? `${s.tools} tools${s.serverInfo?.name ? ` · ${s.serverInfo.name} ${s.serverInfo.version || ''}` : ''}` : s.error || s.status)}`));
    },
  });

  add({
    name: 'bashes',
    description: 'List background shells',
    run() {
      const list = listBackgroundShells(app.config.owner);
      out(list.length ? list.map((b) => `${c.bold(b.id)} ${b.status}${b.exitCode !== null ? ` (exit ${b.exitCode})` : ''} ${c.dim(truncate(b.command, 60))}`) : [c.dim('No background shells')]);
    },
  });

  add({
    name: 'verbose',
    description: 'Toggle detailed tool output and compaction summaries',
    run() {
      app.verbose = !app.verbose;
      out(`Verbose mode ${app.verbose ? 'on' : 'off'}`);
    },
  });

  add({
    name: 'export',
    argHint: '[file]',
    description: 'Export the conversation to a markdown file',
    run(args) {
      const file = path.resolve(app.cwd, args || `conversation-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`);
      const parts = [];
      for (const m of app.agent.messages) {
        const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
        for (const b of blocks) {
          if (b.type === 'text' && !b.text.startsWith('<system-reminder>')) parts.push(m.role === 'user' ? `## User\n\n${b.text}` : `## Assistant\n\n${b.text}`);
          else if (b.type === 'tool_use') parts.push(`**Tool: ${b.name}**\n\n\`\`\`json\n${JSON.stringify(b.input, null, 2)}\n\`\`\``);
          else if (b.type === 'tool_result') {
            const t = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join('\n');
            parts.push(`<details><summary>Result${b.is_error ? ' (error)' : ''}</summary>\n\n\`\`\`\n${t.slice(0, 5000)}\n\`\`\`\n</details>`);
          }
        }
      }
      fs.writeFileSync(file, `# ${APP_NAME} conversation ${app.store.id}\n\n${parts.join('\n\n')}\n`);
      out(`Exported to ${file}`);
    },
  });

  add({
    name: 'doctor',
    description: 'Check the installation and test the API connection',
    async run() {
      const cfg = app.runtime.config;
      const rg = hasRipgrep(cfg);
      const lines = [
        `${c.green('✔')} Node ${process.versions.node}`,
        `${app.runtime.shell.kind === 'bash' ? c.green('✔') : c.yellow('!')} Shell: ${app.runtime.shell.name} (${app.runtime.shell.path})`,
        `${rg ? c.green('✔') : c.yellow('!')} ripgrep ${rg ? 'found' : 'not found (Grep uses the built-in JS scanner, which is slower; install ripgrep on PATH, e.g. winget install BurntSushi.ripgrep.MSVC on Windows)'}`,
        ...(gatewayLogin(cfg.gatewayUrl) ? [`${c.green('✔')} 7bit.fun connected ${c.dim(`(7bit/…, ${cfg.gatewayUrl})`)}`] : []),
        ...connectedProviders().map((p) => `${c.green('✔')} ${p.name} connected ${c.dim(`(${p.id}/…, ${normalizeBaseUrl(p.connection.baseUrl || p.baseUrl, p.protocol)})`)}`),
        ...(cfg.providerConnected(cfg.model.provider) ? [] : [`${c.red('✘')} ${cfg.model.label} is a model of ${cfg.providerName(cfg.model.provider)}, which is not connected (/connect)`]),
      ];
      out(lines);
      const started = Date.now();
      await app.control.run({ status: 'Testing API' }, async (signal) => {
        try {
          const reply = await quickQuery(cfg, { model: cfg.model, system: 'Reply with exactly: pong', prompt: 'ping', maxTokens: 200, signal, waitForRateLimit: false });
          out(`${c.green('✔')} ${cfg.endpointLabel} · model ${cfg.model.id} replied "${truncate(reply, 40)}" in ${Date.now() - started}ms`);
        } catch (e) {
          out(`${c.red('✘')} API request failed: ${e.message}`);
        }
      });
    },
  });

  add({
    name: 'exit',
    aliases: ['quit'],
    description: `Exit ${APP_NAME}`,
    run() { app.exit(0); },
  });

  // Skills can be run directly as /<skill-name> [arguments].
  for (const skill of app.runtime.skills.values()) {
    if (commands.has(skill.name)) continue;
    add({
      name: skill.name,
      argHint: '[arguments]',
      description: `${truncate(skill.description, 70)} ${c.dim('(skill)')}`,
      run(args) { return app.startTurn(renderSkill(skill, args), { echo: false }); },
    });
  }

  add({
    name: 'skills',
    description: 'List available skills',
    run() {
      const list = [...app.runtime.skills.values()];
      out(list.length
        ? list.flatMap((s) => [`${c.bold(s.name)} ${c.dim(`(${s.scope})`)}`, c.dim(`  ${truncate(s.description, app.width - 12)}`)])
        : [c.dim(`No skills. Add <name>/SKILL.md (with name and description in the frontmatter) under .claude/skills/ or ${path.join(CONFIG_DIR, 'skills')}.`)]);
    },
  });

  app.sessionStart = Date.now();
  return commands;
}

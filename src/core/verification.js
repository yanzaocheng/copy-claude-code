// Per TaskRun, not per conversation. This is a passive observer, never a source of
// tool calls, permissions or continuations. Only the main agent feeds it live results.
const outcomes = {
  deploy: 'the intended revision at the live endpoint, not just build or rollout logs',
  publish: 'the requested version or item at the destination, not a local artifact',
  install: 'the installed version in the intended environment, not the installer log',
};
const guidance = (kind) => `Independently verify ${outcomes[kind]} only if authorized. Use existing evidence first. Never repeat a side effect to verify it. If blocked or uncertain, say what is known and what remains unverified.`;

// A narrow hint for direct requests, never a gate. Don't mine attachments, reports,
// code snippets, explanations or the model's answer for instructions.
function requested(content) {
  const text = typeof content === 'string' ? content : content?.[0]?.type === 'text' && content[0].text;
  if (typeof text !== 'string') return null;
  const first = text.trimStart().slice(0, 240).split(/[\n。！!]/, 1)[0];
  if (/[?？]|(?:如何|怎么|什么|区别|不要|不用|别|禁止|只需|方案|教程|流程|失败|报错|文档|脚本|命令)|\b(?:how|why|guide|instructions|release notes|script|failed|error|dry.run|do not|don't)\b/i.test(first)) return null;
  const verb = /^(?:(?:please|can you|could you)\s+)?(deploy|publish|release|install)(?=\s|$)/i.exec(first)?.[1]?.toLowerCase()
    || /^(?:请你?|麻烦)?(?:帮我|给我)?(?:(?:把|将)[^，。；：]{1,64})?(部署|上线|发布|安装)/.exec(first)?.[1];
  if (verb) return /deploy|部署|上线/.test(verb) ? 'deploy' : /install|安装/.test(verb) ? 'install' : 'publish';
  return null;
}

// Only recognize direct invocations. Shell syntax, wrappers and combined commands
// are deliberately not interpreted. A match buys a hint, not proof of a change.
function actionKind(command, intent) {
  if (/[\r\n;&|`$<>]|(?:^|\s)(?:--(?:dry-run|help|version)|-h)\b/.test(command)) return null;
  if (/^(?:(?:npm|pnpm|yarn) (?:publish|run release)|gh release create|docker push)(?: |$)/.test(command)) return 'publish';
  if (/^(?:(?:npm|pnpm|yarn) run deploy|(?:fly|flyctl|wrangler) deploy|kubectl apply|vercel --prod)(?: |$)/.test(command)) return 'deploy';
  if (/^(?:(?:npm|pnpm) (?:i|install) (?:-g|--global)|(?:brew|winget) install)(?: |$)/.test(command)) return 'install';
  if (intent === 'install' && /^(?:npm|pnpm|pip3?|yarn) (?:i|install|add)(?: |$)/.test(command)) return 'install';
  return null;
}

// Literal selectors for an independently issued foreground Bash call. No scripts,
// regexes, shell expansion, upload options, URL credentials or cached page summaries.
function probeKind(probe) {
  if (/^npm view (?:@[\w.-]+\/)?[\w][\w.-]*(?:@[\w.+-]+)? version$/.test(probe)) return 'publish';
  if (/^[\w][\w.-]* --version$/.test(probe)) return 'install';
  if (/^curl -fsS https?:\/\/[\w.-]+(?::\d+)?(?:\/[\w./~-]*)?$/.test(probe)) return 'deploy';
  return null;
}

const MAX_CHECKS = 8;
function line(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}

function checkpoint(item, restoring = false) {
  if (!line(item?.name, 160)) throw new Error('Each check needs a one-line name (up to 160 characters).');
  const { name, status = 'pending', evidence, probe, expect } = item;
  const check = { name: name.trim(), status };
  if (probe != null || expect != null) {
    if (!line(probe, 240) || !probeKind(probe) || !line(expect, 160) || expect.trim() === '(no output)') throw new Error('Use a supported literal probe and a short, exact expected output. No command was run.');
    if (status !== 'pending' && !restoring) throw new Error('A probe starts pending. Only a matching tool result can settle it.');
    check.probe = probe;
    check.expect = expect.trim();
    if (restoring && line(item.toolUseId, 160)) check.toolUseId = item.toolUseId;
  }
  if (status === 'pending' || (restoring && status === 'passed' && check.probe)) return check;
  if (!['observed', 'blocked', 'failed'].includes(status) || !line(evidence, 240)) throw new Error('Use pending, or observed/blocked/failed with a one-line observation or reason (up to 240 characters).');
  check.evidence = evidence.trim();
  return check;
}

export class Verification {
  constructor(saved) {
    this.goal = '';
    this.checks = [];
    this.intent = null;
    this.action = null;
    this.hinted = false;
    this.changed = false;
    if (saved?.version !== 1) return;
    if (Object.hasOwn(outcomes, saved.intent)) this.intent = saved.intent;
    if (Object.hasOwn(outcomes, saved.action?.kind) && ['succeeded', 'failed', 'started', 'unknown'].includes(saved.action.status)) {
      this.action = { kind: saved.action.kind, status: saved.action.status };
    }
    this.hinted = saved.hinted === true;
    if (line(saved.goal, 240) && Array.isArray(saved.checks) && saved.checks.length <= MAX_CHECKS) {
      try {
        this.checks = saved.checks.map((item) => checkpoint(item, true));
        this.goal = saved.goal;
      } catch { /* An invalid handover is not evidence. */ }
    }
  }

  snapshot() {
    if (!this.intent && !this.action && !this.goal) return undefined;
    return structuredClone({ version: 1, intent: this.intent, action: this.action, hinted: this.hinted, goal: this.goal, checks: this.checks });
  }

  // Plain text for Agent.addReminder; no request of its own.
  begin(content) {
    if (this.intent || this.action || this.goal) return null;
    this.intent = requested(content);
    return this.intent ? guidance(this.intent) : null;
  }

  // Atomic upsert by name. Omitting a check cannot silently erase a failure.
  update({ goal = this.goal, checks }) {
    if (!line(goal, 240) || !Array.isArray(checks) || !checks.length || checks.length > MAX_CHECKS) throw new Error('Give a short one-line goal (up to 240 characters) and 1–8 checks.');
    if (this.goal && this.goal !== goal.trim()) throw new Error('Keep the original goal while updating its checks.');
    const next = new Map(this.checks.map((c) => [c.name, c]));
    const seen = new Set();
    for (const item of checks) {
      const check = checkpoint(item);
      if (seen.has(check.name)) throw new Error('Give each check a distinct name.');
      seen.add(check.name);
      const old = next.get(check.name);
      if (old?.probe) {
        if (check.status === 'blocked') next.set(check.name, { ...old, ...check });
        else if (old.probe !== check.probe || old.expect !== check.expect) throw new Error('A machine check cannot be replaced with a claim. Mark it blocked with the reason if needed.');
        continue; // repeating the declaration does not erase the result
      }
      next.set(check.name, check);
    }
    if (next.size > MAX_CHECKS) throw new Error('At most eight checks per goal.');
    this.goal = goal.trim();
    this.checks = [...next.values()];
  }

  // Feed the raw result after tool.call, BEFORE PostToolUse notes, deduplication and
  // clipping. Neither command output nor the command itself is copied into the ledger.
  observe(tu, result) {
    if (tu.name !== 'Bash' || typeof tu.input?.command !== 'string' || tu.input.command.length > 1024) return;
    const command = tu.input.command.trim();
    const kind = actionKind(command, this.intent);
    const exit = result.display?.exitCode;
    const failed = result.isError || (Number.isInteger(exit) && exit !== 0);
    if (kind) {
      this.action = { kind, status: failed ? 'failed' : tu.input.run_in_background ? 'started' : exit === 0 ? 'succeeded' : 'unknown' };
      // A previous read of this state can no longer certify it, even on an error:
      // the action could have taken effect before failing.
      for (const c of this.checks) {
        if (c.probe && probeKind(c.probe) === kind && c.status === 'passed') {
          c.status = 'pending';
          delete c.toolUseId;
          this.changed = true;
        }
      }
      return;
    }
    if (tu.input.run_in_background || tu.input.stdin != null || result.stopTurn) return;
    for (const c of this.checks) {
      if (c.probe !== command) continue;
      const match = !failed && exit === 0 && typeof result.content === 'string' && result.content.trim() === c.expect;
      const status = match ? 'passed' : 'failed';
      if (status !== c.status) this.changed = true;
      c.status = status;
      if (line(tu.id, 160)) c.toolUseId = tu.id;
      else delete c.toolUseId;
      if (match) delete c.evidence;
      else c.evidence = failed || exit !== 0 ? 'Probe did not exit successfully.' : 'Output did not match.';
    }
  }

  // Append to a tool-result message that is ALREADY going back to the model.
  // Never interpolate untrusted tool output, user text or checkpoint names here.
  takeReminder() {
    const notes = [];
    if (this.action && !this.hinted) {
      this.hinted = true;
      const { kind, status } = this.action;
      notes.push(`The ${kind} command ${status === 'unknown' ? 'has an unknown outcome' : status}. That does not establish the final state. ${guidance(kind)}`);
    }
    if (this.changed) {
      this.changed = false;
      notes.push(`${this.summary()} Report any gaps honestly; do not retry a change to satisfy a check.`);
    }
    return notes.join(' ') || null;
  }

  get status() {
    if (!this.checks.length) return this.intent || this.action ? 'unverified' : 'inactive';
    for (const status of ['failed', 'blocked', 'pending', 'observed']) {
      if (this.checks.some((c) => c.status === status)) return status;
    }
    // A CLI version alone cannot certify a publication or deployment. Only a
    // concrete action (not the prompt heuristic) adds this constraint.
    if (this.action && !this.checks.some((c) => probeKind(c.probe) === this.action.kind)) return 'unverified';
    return 'passed'; // every explicit check matched an actual result
  }

  summary() {
    return `Checks: ${this.checks.map((c, i) => `#${i + 1} ${c.status}`).join(', ')}.`;
  }

  // A local notice only. A blocked report is a valid final answer. An inferred
  // request alone never triggers a warning; the command must actually have run.
  finalNotice() {
    const status = this.status;
    if (status === 'pending' || status === 'failed') return `${this.summary()} Not all completion conditions were confirmed.`;
    if (status === 'unverified' && this.action?.status === 'succeeded' && (this.action.kind === this.intent || this.checks.length)) {
      return `The ${this.action.kind} command exited successfully. No independent outcome for it was recorded in the task checks.`;
    }
    if (status === 'passed' || (status === 'observed' && this.checks.some((c) => c.probe))) return this.summary();
    return null;
  }
}

// A scheduling barrier (not readOnly): a declaration before a probe in the same
// batch must be in place before that probe runs. No files, commands or network.
export const VerifyTool = {
  name: 'Verify',
  description: `Record a user-visible goal and outcome checks for substantial changes. Optional; skip for chat. Combine with other calls. This records only; it never runs or authorizes a command. Update by check name. Mark observed with independent evidence, failed with a discrepancy, or blocked with the reason. A change command's exit is not evidence of the final state. Never repeat an action to collect evidence. Omit secrets.
Optional: declare a pending probe BEFORE an already authorized Bash check. Its exact command and trimmed output must match; no pipes, wrappers or background jobs. Do not rerun a check merely to record it.`,
  input_schema: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: 'One-line requested outcome. Required on first use.' },
      checks: {
        type: 'array', minItems: 1, maxItems: 8,
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Stable name for an observable condition.' },
            status: { type: 'string', enum: ['pending', 'observed', 'failed', 'blocked'] },
            evidence: { type: 'string', description: 'Short observation or reason. Required unless pending.' },
            probe: { type: 'string', description: 'Literal selector only: npm view PACKAGE version, PROGRAM --version, or curl -fsS URL.' },
            expect: { type: 'string', description: 'Exact, short, non-secret output expected for this probe.' },
          },
          required: ['name'],
        },
      },
    },
    required: ['checks'],
  },
  summarize(input) { return typeof input.goal === 'string' ? input.goal.slice(0, 240) : 'Update checks'; },
  async call(input, ctx) {
    const v = ctx.task?.verification;
    if (!v || ctx.agent?.isSubagent) return { isError: true, content: 'Only the main task can update its checks.' };
    try { v.update(input); }
    catch (err) { return { isError: true, content: err.message }; }
    const todos = v.checks.map((c) => ({
      content: `[${c.status}] ${c.name}${c.evidence ? ` — ${c.evidence}` : ''}`,
      status: c.status === 'passed' || c.status === 'observed' ? 'completed' : 'pending',
    }));
    return { content: JSON.stringify({ goal: v.goal, checks: v.checks }), display: { todos } };
  },
};

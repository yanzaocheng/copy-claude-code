import { ReadTool, WriteTool, EditTool, MultiEditTool } from './files.js';
import { ApplyPatchTool } from './patch.js';
import { makeBashTool, BashOutputTool, KillShellTool } from './bash.js';
import { GlobTool, GrepTool } from './search.js';
import { makeWebFetchTool, WebSearchTool } from './web.js';
import { makeBrowserTool, browserToolEnabled } from './browser.js';
import { VisualCheckTool } from './visual-check.js';
import { ImageGenTool } from './image-gen.js';
import { makeReplTool } from './code.js';
import { ProcessesTool } from './processes.js';
import { TodoWriteTool, AskUserQuestionTool } from './interaction.js';
import { makeTaskTool, TaskOutputTool, TaskStopTool } from './task.js';
import { NotebookEditTool } from './notebook.js';
import { makeSkillTool } from './skill.js';
import { VerifyTool } from './verify.js';
import { RestartTool } from './restart.js';
import { makeEffortTool } from './effort.js';
import { ListPeersTool, MessagePeerTool } from './peers.js';

// Build the full tool set for the main agent.
// `restart`: this session can restart itself (it runs under the supervisor), so it gets the Restart tool.
// `peers`: an interactive session, which can talk to the other sessions on this machine.
export function buildTools(config, { agents, skills, mcpTools = [], restart = false, peers = false }) {
  return [
    makeTaskTool(agents, config),
    ...(skills?.size ? [makeSkillTool(skills)] : []),
    TaskOutputTool,
    TaskStopTool,
    makeBashTool(config),
    makeReplTool(config),
    ProcessesTool,
    GlobTool,
    GrepTool,
    ReadTool,
    EditTool,
    MultiEditTool,
    ApplyPatchTool,
    WriteTool,
    NotebookEditTool,
    makeWebFetchTool(config),
    WebSearchTool,
    ...(browserToolEnabled(config) ? [makeBrowserTool(), VisualCheckTool] : []),
    ImageGenTool,
    TodoWriteTool,
    VerifyTool,
    BashOutputTool,
    KillShellTool,
    AskUserQuestionTool,
    makeEffortTool(config),
    ...(restart ? [RestartTool] : []),
    ...(peers ? [ListPeersTool, MessagePeerTool] : []),
    ...mcpTools,
  ];
}

// Effort: a sub-agent shares the main agent's settings, so it must not change them.
const NEVER_FOR_SUBAGENTS = new Set(['TaskOutput', 'TaskStop', 'TodoWrite', 'Verify', 'AskUserQuestion', 'Restart', 'Effort', 'ListPeers', 'MessagePeer', 'ImageGen']);

// Tools for a sub-agent. `allowTask`: it is below the nesting limit, so it may start sub-agents of its own.
export function toolsForSubagent(allTools, def, { allowTask = false } = {}) {
  const base = allTools.filter((t) => !NEVER_FOR_SUBAGENTS.has(t.name) && (allowTask || t.name !== 'Task'));
  if (def.tools === '*' || !def.tools) return base;
  const wanted = new Set(def.tools);
  if (wanted.has('Edit')) wanted.add('MultiEdit'); // the same permission, several changes in one call
  return base.filter((t) => wanted.has(t.name) || [...wanted].some((w) => w.startsWith('mcp__') && t.name.startsWith(w)));
}

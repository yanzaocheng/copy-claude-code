// A projection of this agent's *already allowed* tools. Discovery never imports a
// server, executes the selected tool, or looks in another agent's registry.
const specialists = new Set(['NotebookEdit', 'Processes', 'ListPeers', 'MessagePeer', 'REPL', 'Browser', 'VisualCheck', 'ImageGen']);
const isMcp = (name) => name.startsWith('mcp__');
export function deferredNames(tools, mode = 'auto') {
  if (mode === 'off') return new Set();
  const names = tools.map((t) => t.name).filter(Boolean);
  const mcp = names.filter(isMcp);
  if (mode !== 'on' && mcp.length < 8) return new Set();
  return new Set(mode === 'on' ? names.filter((n) => isMcp(n) || specialists.has(n)) : mcp);
}

const describe = (tool) => String(typeof tool.description === 'function' ? tool.description() : tool.description || '');
const words = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 12);
const MAX_LOADED = 24;

export function localTools(allowed, deferred, loaded) {
  if (!deferred.size || allowed.some((t) => t.name === 'ToolSearch')) return allowed;
  const catalog = allowed.filter((t) => deferred.has(t.name));
  const servers = [...new Set(catalog.map((t) => t.mcp?.server || t.name.split('__', 2)[1] || t.name))];
  const search = {
    name: 'ToolSearch', readOnly: true,
    description: `Find and load up to five more tools by exact name, server or keywords. They become callable on the next step, not in the search batch. No operation runs. Available sources: ${servers.join(', ').slice(0, 700)}.`,
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Tool name or short search terms' } }, required: ['query'] },
    async call({ query }) {
      const text = String(query || '').trim().toLowerCase().slice(0, 160);
      const terms = words(text);
      if (!terms.length) return { isError: true, content: 'Give a tool name or search term.' };
      const matches = catalog.map((t) => {
        const name = t.name.toLowerCase();
        const description = describe(t).slice(0, 4000).toLowerCase();
        const score = name === text ? 1000 : terms.reduce((s, w) => s + (name.includes(w) ? 5 : description.includes(w) ? 1 : 0), 0);
        return { t, score };
      }).filter((r) => r.score).sort((a, b) => b.score - a.score).slice(0, 5);
      if (!matches.length) return { content: 'No matching tools. Try a shorter term or a server name.' };
      for (const { t } of matches) {
        loaded.delete(t.name);
        loaded.add(t.name);
        if (loaded.size > MAX_LOADED) loaded.delete(loaded.values().next().value);
      }
      return { content: `Loaded for the next step:\n${matches.map(({ t }) => t.name).join('\n')}` };
    },
  };
  return [...allowed.filter((t) => !deferred.has(t.name)), search, ...catalog.filter((t) => loaded.has(t.name))];
}

import { compileCustomAgents, type ConfigItem, type McpServer, type SafetyGate } from "@mermaide/config";
import { AgentRegistry, BUILTIN_AGENTS, SAFETY_PROMPT, type AgentDefinition } from "@mermaide/engine";

/** Adapt approved config data without coupling the config compiler to the engine. */
export function updateCustomAgents(input: { registry: AgentRegistry; items: readonly ConfigItem[]; safety: SafetyGate; servers: readonly McpServer[] }) {
  const compiled = compileCustomAgents({ items: input.items, safety: input.safety, reservedNames: BUILTIN_AGENTS.map(agent => agent.name), globalServerNames: input.servers.map(server => server.name) });
  const agents: AgentDefinition[] = compiled.agents.map(agent => ({
    name: agent.name, identity: agent.identity, description: agent.description, system: `${agent.system}\n\n${SAFETY_PROMPT}`,
    tools: agent.tools.some(tag => tag === "write" || tag === "shell" || tag.startsWith("mcp:")) ? "all" : "read-only",
    toolTags: agent.tools, inlineServers: agent.inlineServers,
    ...(agent.role ? { role: agent.role } : {}), ...(agent.model === undefined ? {} : { model: agent.model }),
    permissionLayers: [{ source: agent.source.scope, origin: `agent:${agent.name}`, file: agent.source.source.path, config: { version: 1, rules: agent.permissions.map(rule => {
      const mapped = { ...(rule as Record<string, unknown>) };
      if (mapped.kind === "mcp" && typeof mapped.pattern === "string") for (const [name, owned] of Object.entries(agent.inlineServers)) if (mapped.pattern.startsWith(`${name}.`)) { mapped.pattern = owned + mapped.pattern.slice(name.length); break; }
      return mapped;
    }) } }],
    admitted: () => input.safety.isApproved(agent.source),
  }));
  input.registry.replaceCustom(agents);
  return { servers: [...input.servers, ...compiled.mcpServers], problems: compiled.problems };
}

import { jobFingerprint } from "@mermaide/storage";
import type { AgentDefinition, AgentRegistry } from "./agents.ts";

/** Functions and source approval closures never enter a durable snapshot. */
function data(agent: AgentDefinition): Omit<AgentDefinition, "admitted"> {
  const { admitted: _admitted, ...snapshot } = agent;
  return JSON.parse(JSON.stringify(snapshot)) as Omit<AgentDefinition, "admitted">;
}
export function admittedJobAgent(base: AgentDefinition, effective: AgentDefinition) {
  return { base: jobFingerprint(data(base)), agent: data(effective) };
}
export function restoreJobAgent(payload: unknown, registry: AgentRegistry, name: string): AgentDefinition {
  const stored = payload as ReturnType<typeof admittedJobAgent>;
  const current = registry.get(name);
  if (!current || !stored?.agent || stored.agent.name !== name || stored.base !== jobFingerprint(data(current)))
    throw new Error("The durable job's admitted agent or MCP ownership changed. Review the configuration and start a new turn.");
  // Keep the current admission closure: approval can be revoked while a recovered turn runs.
  return { ...stored.agent, ...(current.admitted ? { admitted: current.admitted } : {}) };
}

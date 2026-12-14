import type { Tool, ToolContext, ToolOutput } from "./turn/tools.ts";

export interface PearlCapability {
  readonly name: string; readonly description: string; readonly revision: string; readonly capability: string; readonly keywords: readonly string[];
  readonly servers: readonly string[];
  readonly steering: readonly { readonly name: string; readonly path: string }[];
  readonly skills: readonly { readonly name: string; readonly path: string }[];
}
export interface PearlUse { readonly server: string; readonly tool: string; readonly arguments: Record<string, unknown> }
export interface PearlsHost {
  /** Only admitted winners. Inventory contains metadata, never MCP tool schemas. */
  list(): readonly PearlCapability[];
  activate(entry: PearlCapability, context: ToolContext): Promise<unknown>;
  use(entry: PearlCapability, input: PearlUse, context: ToolContext): Promise<ToolOutput>;
  read(entry: PearlCapability, kind: "steering" | "skill", resource: string, context: ToolContext): Promise<ToolOutput>;
}
type Args = { action: "list" } | { action: "activate"; name: string; revision: string } | { action: "use"; name: string; revision: string; server: string; tool: string; arguments: Record<string, unknown> } | { action: "readSteering" | "readSkill"; name: string; revision: string; resource: string };
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function parse(args: unknown): Args | undefined {
  if (!object(args)) return undefined;
  if (args.action === "list") return { action: "list" };
  if (typeof args.name !== "string" || args.name.length > 200 || typeof args.revision !== "string" || !/^[a-f0-9]{64}$/.test(args.revision)) return undefined;
  if (args.action === "activate") return { action: args.action, name: args.name, revision: args.revision };
  if (args.action === "use" && typeof args.server === "string" && args.server.length <= 200 && typeof args.tool === "string" && args.tool.length <= 500 && object(args.arguments)) return { action: args.action, name: args.name, revision: args.revision, server: args.server, tool: args.tool, arguments: args.arguments };
  if ((args.action === "readSteering" || args.action === "readSkill") && typeof args.resource === "string" && args.resource.length <= 500) return { action: args.action, name: args.name, revision: args.revision, resource: args.resource };
  return undefined;
}

/** One stable interface; server schemas enter only the explicit activation result. */
export function createPearlsTool(host: PearlsHost): Tool {
  const current = (args: Args) => args.action === "list" ? undefined : host.list().find(entry => entry.name === args.name && entry.revision === args.revision);
  return {
    name: "pearls", description: "List reviewed capability bundles. Copy the current revision from list when activating, using a server, or reading guidance. Activation returns that bundle's MCP schemas; use calls a returned tool. Bundles do not grant permissions.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["list", "activate", "use", "readSteering", "readSkill"] }, name: { type: "string" }, revision: { type: "string" }, resource: { type: "string" }, server: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } }, required: ["action"], additionalProperties: false },
    effect: "side-effect", parallel: false, timeoutMs: 120_000,
    effectFor: input => { const args = parse(input); return args?.action === "list" || args?.action === "readSteering" || args?.action === "readSkill" ? "read-only" : "side-effect"; },
    mcpServerFor: input => { const args = parse(input); return args && args.action !== "list" ? current(args)?.capability : undefined; },
    permissions: input => {
      const args = parse(input); if (!args) return undefined;
      if (args.action === "list") return [];
      const entry = current(args); if (!entry) return undefined;
      if (args.action === "activate") return [{ kind: "mcp", target: `${entry.capability}.*` }];
      if (args.action === "use") return [{ kind: "mcp", target: `${entry.capability}.${args.server}.${args.tool}` }];
      const resource = (args.action === "readSteering" ? entry.steering : entry.skills).find(resource => resource.name === args.resource);
      return resource ? [{ kind: "read", target: resource.path }] : undefined;
    },
    async run(input, context) {
      const args = parse(input); if (!args) return { output: "Invalid pearls action or arguments.", isError: true };
      if (context.signal.aborted) return { output: "The Pearl action was cancelled.", isError: true };
      if (args.action === "list") return { output: JSON.stringify(host.list().map(({ name, description, revision, capability, keywords, servers, steering, skills }) => ({ name, description, revision, capability, keywords, servers, steering: steering.map(({ name }) => name), skills: skills.map(({ name }) => name) }))) };
      const entry = current(args);
      if (!entry) return { output: "This Pearl changed, is excluded, or awaits review. List current admitted bundles before trying again.", isError: true };
      if (args.action === "activate") return { output: JSON.stringify(await host.activate(entry, context)) };
      if (args.action === "use") {
        if (!entry.servers.includes(args.server)) return { output: "No such server in this reviewed Pearl.", isError: true };
        return host.use(entry, args, context);
      }
      const kind = args.action === "readSteering" ? "steering" : "skill";
      if (!(kind === "steering" ? entry.steering : entry.skills).some(resource => resource.name === args.resource)) return { output: "No such resource in this reviewed Pearl.", isError: true };
      return host.read(entry, kind, args.resource, context);
    },
  };
}

const stems = (word: string) => word.toLowerCase().replace(/(?:ing|ed|s)$/u, "");
/** Suggestions are bounded metadata comparisons and never activate a server. */
export function pearlSuggestions(entries: readonly PearlCapability[], prompt: string): PearlCapability[] {
  const words = new Set((prompt.slice(0, 100_000).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stems));
  return entries.slice(0, 200).filter(entry => entry.keywords.slice(0, 32).some(keyword => {
    const parts = keyword.slice(0, 100).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return parts.length > 0 && parts.every(part => words.has(stems(part)));
  })).slice(0, 3);
}

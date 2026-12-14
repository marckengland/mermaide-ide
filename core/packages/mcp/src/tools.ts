// An MCP server's tools as engine tools (R6.1): `mcp:<server>.<tool>`, run through the engine's
// tool-action pipeline like every other tool: exclusion, the permission policy (`kind: mcp`,
// target `<server>.<tool>`; `autoApprove` becomes allow rules, see `autoApproveLayers`), hooks,
// execution with the tool timeout, redaction, and the `<untrusted_context>` label on the output.
//
// Calls count as side effects whatever the server's annotations say: `readOnlyHint` comes from
// the server, so it doesn't make a call safe to re-run or open it to read-only agents.
import type { Tool, ToolContext, ToolOutput } from "@mermaide/engine";
import type { LayerInput } from "@mermaide/policy";
import type { ServerSpec } from "./config.ts";

/** One tool as the server listed it. */
export interface ListedTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** Calls one tool on a connected server; the result is the server's `tools/call` answer, read by `resultText`. */
export type CallTool = (input: { readonly name: string; readonly arguments: Record<string, unknown> }, context: ToolContext) => Promise<unknown>;

export const mcpToolName = (server: string, tool: string): string => `mcp:${server}.${tool}`;
/** The policy's target for an MCP tool: `server.tool`. */
export const mcpPolicyTarget = (server: string, tool: string): string => `${server}.${tool}`;

export const DEFAULT_MCP_TOOL_TIMEOUT_MS = 120_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A result's content as text for the model. */
export function resultText(result: unknown): string {
  if (!isRecord(result)) return "";
  const parts: string[] = [];
  for (const block of Array.isArray(result.content) ? result.content : []) {
    if (!isRecord(block)) continue;
    switch (block.type) {
      case "text":
        if (typeof block.text === "string") parts.push(block.text);
        break;
      case "image":
      case "audio":
        parts.push(`[${block.type}${typeof block.mimeType === "string" ? ` ${block.mimeType}` : ""} left out]`);
        break;
      case "resource": {
        const resource = isRecord(block.resource) ? block.resource : {};
        if (typeof resource.text === "string") parts.push(resource.text);
        else parts.push(`[resource ${typeof resource.uri === "string" ? resource.uri : ""} left out]`);
        break;
      }
      case "resource_link":
        parts.push(`[resource link ${typeof block.uri === "string" ? block.uri : ""}]`);
        break;
      default:
        break;
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  return parts.join("\n");
}

/** A listed tool as the model sees it: its engine name, description, and input schema. */
export function toolDefinition(server: string, tool: ListedTool): Pick<Tool, "name" | "description" | "inputSchema"> {
  return {
    name: mcpToolName(server, tool.name),
    description: tool.description?.trim() || `The ${tool.name} tool of the ${server} MCP server.`,
    inputSchema: { ...tool.inputSchema, type: "object" },
  };
}

export function mcpTool(input: { readonly ownerAgent?: string; readonly ownerIdentity?: string; readonly server: string; readonly tool: ListedTool; readonly call: CallTool; readonly timeoutMs?: number }): Tool {
  const { server, tool } = input;
  const target = mcpPolicyTarget(server, tool.name);
  return {
    ...toolDefinition(server, tool),
    mcpServer: server,
    ...(input.ownerAgent ? { ownerAgent: input.ownerAgent } : {}),
    ...(input.ownerIdentity ? { ownerIdentity: input.ownerIdentity } : {}),
    effect: "side-effect",
    parallel: false,
    timeoutMs: input.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS,
    permissions: () => [{ kind: "mcp", target }],
    async run(args: unknown, context: ToolContext): Promise<ToolOutput> {
      if (input.ownerIdentity !== undefined && context.agentDefinition?.identity !== input.ownerIdentity) return { output: "This MCP tool belongs to a different reviewed agent revision.", isError: true };
      if (input.ownerAgent !== undefined && context.agent !== input.ownerAgent) return { output: "This MCP tool belongs to a different agent.", isError: true };
      if (args !== undefined && !isRecord(args)) return { output: `The arguments for ${tool.name} must be a JSON object.`, isError: true };
      const result = await input.call({ name: tool.name, arguments: args ?? {} }, context);
      const text = resultText(result);
      const isError = isRecord(result) && result.isError === true;
      return { output: text === "" ? "(no output)" : text, ...(isError ? { isError: true } : {}) };
    },
  };
}

/**
 * Each server's `autoApprove` list as permission rules (R6.7): `allow` rules for `mcp`
 * `<server>.<tool>`, in a layer ranked with connector files, so the user's and the workspace's
 * `permissions.yaml` rules (an `ask`, say) override it, and a deny from any layer still wins.
 */
export function autoApproveLayers(specs: readonly Pick<ServerSpec, "name" | "scope" | "source" | "autoApprove">[]): LayerInput[] {
  return specs
    .filter((spec) => spec.autoApprove.length > 0)
    .map((spec) => ({
      source: spec.scope,
      origin: `mcp:${spec.name}`,
      file: spec.source.path,
      config: { version: 1, rules: spec.autoApprove.map((tool) => ({ kind: "mcp", pattern: mcpPolicyTarget(spec.name, tool), decision: "allow", reason: `autoApprove for the ${spec.name} MCP server` })) },
    }));
}

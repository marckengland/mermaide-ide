// The schema token meter (R6.5; design: "Schema token meter"). Every connected server's tool
// schemas ride along on every model call, so each costs tokens whether or not its tools are
// used. A server's cost is counted once per connection (and again when it changes its tool
// list), with the steering meter's estimate (`estimateTokens`, labeled approx.), over the tool
// definitions as the model gets them. When the total passes the threshold (default 8k), servers
// whose tools had no call in the last `unusedDays` (default 7; from the stored tool calls) are
// suggested for disabling, largest first.
import { estimateTokens } from "@mermaide/engine";
import type { McpMeter, McpMeterQuery } from "@mermaide/protocol";
import { mcpToolName, toolDefinition, type ListedTool } from "./tools.ts";

export const DEFAULT_METER_THRESHOLD_TOKENS = 8000;
export const DEFAULT_UNUSED_DAYS = 7;
const DAY_MS = 86_400_000;

/** Tokens a server's tools add to each model call: each definition as JSON, the way providers send it. */
export function schemaTokens(server: string, tools: readonly ListedTool[]): number {
  let total = 0;
  for (const tool of tools) {
    const definition = toolDefinition(server, tool);
    total += estimateTokens(JSON.stringify({ name: definition.name, description: definition.description, input_schema: definition.inputSchema }));
  }
  return total;
}

/** Stored calls of one tool (by its engine name): how many since the window's start, and the last one ever. */
export interface ToolUsage {
  readonly name: string;
  readonly recentCalls: number;
  readonly lastAt: string;
}

/** Where the meter reads tool calls: the turn store's `toolUsage`, for `mcp:` tools since a time. */
export type ToolUsageSource = (input: { readonly prefix: string; readonly since: string }) => readonly ToolUsage[];

export interface MeterServer {
  readonly name: string;
  readonly connected: boolean;
  readonly schemaTokens: number;
}

/**
 * Which server a stored tool name belongs to. Server names may contain dots, so the longest name
 * whose `mcp:<server>.` prefix matches wins.
 */
function owner(tool: string, servers: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const server of servers) {
    if (tool.startsWith(mcpToolName(server, "")) && (best === undefined || server.length > best.length)) best = server;
  }
  return best;
}

export function meter(input: { readonly servers: readonly MeterServer[]; readonly usage: readonly ToolUsage[]; readonly now: number; readonly query?: Partial<McpMeterQuery> }): McpMeter {
  const thresholdTokens = input.query?.thresholdTokens ?? DEFAULT_METER_THRESHOLD_TOKENS;
  const unusedDays = input.query?.unusedDays ?? DEFAULT_UNUSED_DAYS;
  const names = input.servers.map((server) => server.name);
  const used = new Map<string, { recentCalls: number; lastAt: string | null }>();
  for (const row of input.usage) {
    const server = owner(row.name, names);
    if (server === undefined) continue;
    const seen = used.get(server) ?? { recentCalls: 0, lastAt: null };
    used.set(server, { recentCalls: seen.recentCalls + row.recentCalls, lastAt: seen.lastAt === null || row.lastAt > seen.lastAt ? row.lastAt : seen.lastAt });
  }
  const servers = input.servers.map((server) => {
    const usage = used.get(server.name) ?? { recentCalls: 0, lastAt: null };
    return { name: server.name, tokens: server.connected ? server.schemaTokens : 0, recentCalls: usage.recentCalls, lastUsedAt: usage.lastAt, unused: usage.recentCalls === 0 };
  });
  const totalTokens = servers.reduce((sum, server) => sum + server.tokens, 0);
  const overThreshold = totalTokens > thresholdTokens;
  const suggestions = overThreshold
    ? servers
        .filter((server) => server.unused && server.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens || (a.name < b.name ? -1 : 1))
        .map((server) => ({ name: server.name, tokens: server.tokens, lastUsedAt: server.lastUsedAt }))
    : [];
  return { approx: true, totalTokens, thresholdTokens, overThreshold, unusedDays, servers, suggestions };
}

/** The start of the meter's window, as the stored calls' ISO timestamps compare. */
export const windowStart = (now: number, unusedDays: number): string => new Date(now - unusedDays * DAY_MS).toISOString();

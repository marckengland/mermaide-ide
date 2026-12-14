// The manager as the Core's HTTP server uses it (`McpPort` in @mermaide/server): statuses in
// the protocol's shape, for `/mermaide/v1/mcp/*` and the OAuth callback. A sign-in's
// authorization URL leaves only through `signIn`, never in the list. The schema token meter
// (R6.5) reads the stored tool calls through `usage`; the starter pack (R6.6) writes to `files`.
import { existsSync, readFileSync } from "node:fs";
import type { ConfigScope, McpMeter, McpMeterQuery, McpServerList, McpServerState, McpServerView, McpSignIn, McpStarterInstallRequest, McpStarterInstallResult, McpStarterList, McpStatusEvent } from "@mermaide/protocol";
import type { ManagerError, McpManager, ServerStatus } from "./manager.ts";
import { meter, windowStart, type ToolUsageSource } from "./meter.ts";
import { installStarter, STARTER_PACK, starterView, type StarterEntry, type StarterError } from "./starter.ts";

type PortResult<T, E = ManagerError> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

function stateView(state: ServerStatus["state"]): McpServerState {
  switch (state.kind) {
    case "disabled":
    case "connecting":
      return { kind: state.kind };
    case "connected":
      return { kind: "connected", since: state.since };
    case "failed":
      return { kind: "failed", error: state.error, at: state.at };
    case "needs_auth":
      return { kind: "needs_auth" };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

const source = (value: ServerStatus["source"]) => ({ connector: value.connector, path: value.path, ...(value.line === undefined ? {} : { line: value.line }) });

export function serverView(status: ServerStatus): McpServerView {
  return {
    name: status.name,
    scope: status.scope,
    source: source(status.source),
    overridden: status.overridden.map(source),
    transport: status.transport,
    sandboxed: status.sandboxed,
    autoApprove: [...status.autoApprove],
    enabled: status.state.kind !== "disabled",
    enabledOverride: status.enabledOverride,
    state: stateView(status.state),
    tools: status.tools.map((tool) => ({ name: tool.name, description: tool.description })),
    schemaTokens: status.schemaTokens,
  };
}

/** What an `mcp.status` event carries: each server's name, state, and tool count. */
export const statusSummary = (manager: Pick<McpManager, "status">): McpStatusEvent => ({ servers: manager.status().map((status) => ({ name: status.name, state: status.state.kind, tools: status.tools.length })) });

const mapped = <T, U>(result: PortResult<T>, map: (value: T) => U): PortResult<U> => (result.ok ? { ok: true, value: map(result.value) } : result);

export interface McpPortOptions {
  /** The stored tool calls (the turn store's `toolUsage`). Without it every server counts as unused. */
  readonly usage?: ToolUsageSource;
  readonly clock?: () => number;
  readonly starter?: {
    /** Each scope's `.mermaide/settings/mcp.json`. */
    readonly files: Readonly<Record<ConfigScope, string>>;
    /** Runs after a write: recompile the config, so the new server connects without waiting for the watcher. */
    readonly afterInstall?: () => Promise<void>;
    readonly pack?: readonly StarterEntry[];
  };
}

/** Whether a settings/mcp.json has a server by this name (a missing or broken file has none). */
function fileHas(file: string, name: string): boolean {
  if (!existsSync(file)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("mcpServers" in parsed)) return false;
    const servers = parsed.mcpServers;
    return typeof servers === "object" && servers !== null && Object.hasOwn(servers, name);
  } catch {
    return false;
  }
}

export function mcpPort(manager: McpManager, options: McpPortOptions = {}) {
  const clock = options.clock ?? Date.now;
  const pack = options.starter?.pack ?? STARTER_PACK;
  const scopes: readonly ConfigScope[] = ["workspace", "user"];
  /** The scopes that define a server by this name: the merged winner's, and each scope's file. */
  const installedIn = (name: string): ConfigScope[] => {
    const winner = manager.get(name)?.scope;
    const files = options.starter?.files;
    return scopes.filter((scope) => scope === winner || (files !== undefined && fileHas(files[scope], name)));
  };
  return {
    meter: (query: McpMeterQuery): McpMeter => {
      const now = clock();
      const usage = options.usage?.({ prefix: "mcp:", since: windowStart(now, query.unusedDays) }) ?? [];
      const servers = manager.status().map((status) => ({ name: status.name, connected: status.state.kind === "connected", schemaTokens: status.schemaTokens }));
      return meter({ servers, usage, now, query });
    },
    starters: (): McpStarterList => ({ entries: pack.map((entry) => starterView(entry, installedIn(entry.id))) }),
    installStarter: async (input: McpStarterInstallRequest): Promise<PortResult<McpStarterInstallResult, StarterError>> => {
      const starter = options.starter;
      if (!starter) return { ok: false, error: { kind: "invalid_input", message: "This Core can't add MCP servers to a settings file." } };
      const entry = pack.find((candidate) => candidate.id === input.id);
      if (!entry) return { ok: false, error: { kind: "not_found", message: `There's no starter MCP server named ${input.id}.` } };
      // A server by that name in this scope, from any file (Kiro's too), would clash with the new entry.
      if (manager.get(entry.id)?.scope === input.scope) return { ok: false, error: { kind: "conflict", message: `The ${input.scope} MCP config already has a server named ${entry.id}.` } };
      const written = installStarter({ entry, file: starter.files[input.scope] });
      if (!written.ok) return written;
      await starter.afterInstall?.();
      return { ok: true, value: { id: entry.id, scope: input.scope, path: written.value.path } };
    },
    list: (): McpServerList => ({ servers: manager.status().map(serverView), problems: manager.problems.map((problem) => ({ name: problem.name, source: source(problem.source), message: problem.message })) }),
    enable: async (name: string) => mapped(await manager.enable(name), serverView),
    disable: async (name: string) => mapped(await manager.disable(name), serverView),
    reconnect: async (name: string) => mapped(await manager.reconnect(name), serverView),
    signIn: async (name: string): Promise<PortResult<McpSignIn>> => mapped(await manager.signIn(name), (value) => ({ server: serverView(value.status), authorizationUrl: value.authorizationUrl })),
    completeSignIn: async (input: { readonly state: string; readonly code: string }) => mapped(await manager.completeSignIn(input), serverView),
    abandonSignIn: (input: { readonly state: string; readonly error: string }) => mapped(manager.abandonSignIn(input), serverView),
  };
}

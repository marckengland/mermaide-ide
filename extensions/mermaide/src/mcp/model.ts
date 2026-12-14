// The MCP view's model (R6.3, task 4.7; design: "MCP, Pearls, Hooks, Steering: tree views"): the
// Core's MCP servers grouped by scope, each with its status (connected, failed with its error,
// needs sign-in, connecting, disabled), tool count, and sandbox flag, its tools as children, the
// entries that can't be used, and the actions behind the view (enable, disable, reconnect, sign
// in). Every change goes through the Core; `mcp.status` events say when to load the list again.
// The schema token meter (R6.5) sits on top: each server's schema tokens, the total against the
// threshold, and, over it, the unused servers to disable. The starter pack (R6.6) is added
// through the Core, which writes settings/mcp.json.
// No VS Code APIs here, so it runs in tests against a real Core.
import { MCP_STATUS_EVENT, McpMeter, McpServerList, McpServerView, McpSignIn, McpStarterInstallResult, McpStarterList, type ConfigScope, type EventEnvelope, type McpStarterView } from "@mermaide/protocol";
import type { CallResult, CoreCall } from "../chat/store.ts";

type T = (message: string, ...args: (string | number)[]) => string;

type McpTool = McpServerView["tools"][number];
type McpProblem = McpServerList["problems"][number];
type McpSuggestion = McpMeter["suggestions"][number];

export type McpNode =
  | { readonly kind: "meter"; readonly meter: McpMeter }
  | { readonly kind: "suggestion"; readonly suggestion: McpSuggestion; readonly unusedDays: number }
  | { readonly kind: "scope"; readonly scope: ConfigScope; readonly servers: readonly McpServerView[] }
  | { readonly kind: "server"; readonly server: McpServerView }
  | { readonly kind: "tool"; readonly server: string; readonly tool: McpTool }
  | { readonly kind: "problems"; readonly problems: readonly McpProblem[] }
  | { readonly kind: "problem"; readonly problem: McpProblem };

/** What a tree item shows for a node: plain data, so it's testable; ui.ts turns it into a TreeItem. */
export interface McpItemView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly tooltip: string;
  /** Codicon name. */
  readonly icon: string;
  /** For view/item/context `when` clauses: `mermaide.mcpServer;<state>;<transport>`. */
  readonly contextValue: string;
  readonly accessibilityLabel: string;
  readonly collapsible: boolean;
}

export const scopeLabel = (t: T, scope: ConfigScope): string => (scope === "workspace" ? t("Workspace") : t("User"));

/** A server's status in words; a failure carries its error's first line. */
export function stateLabel(t: T, server: McpServerView): string {
  const state = server.state;
  switch (state.kind) {
    case "connected":
      return t("connected");
    case "connecting":
      return t("connecting");
    case "disabled":
      return t("disabled");
    case "needs_auth":
      return t("needs sign-in");
    case "failed":
      return t("failed: {0}", state.error.trim().split("\n")[0] ?? "");
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function stateIcon(server: McpServerView): string {
  switch (server.state.kind) {
    case "connected":
      return "pass";
    case "connecting":
      return "loading~spin";
    case "disabled":
      return "circle-slash";
    case "needs_auth":
      return "key";
    case "failed":
      return "error";
    default: {
      const _exhaustive: never = server.state;
      return _exhaustive;
    }
  }
}

const toolCount = (t: T, count: number) => (count === 1 ? t("1 tool") : t("{0} tools", count));
const tokenCount = (t: T, count: number) => t("~{0} tokens", count);
/** When a server's tools were last called, for the suggestions. */
const lastUsed = (t: T, at: string | null, days: number) => (at === null ? t("never used") : t("unused for {0}+ days", days));

/** The tree item for a node. */
export function describeNode(t: T, node: McpNode): McpItemView {
  switch (node.kind) {
    case "meter": {
      const { meter } = node;
      const count = meter.suggestions.length;
      const summary = t("{0} of {1} tokens per request (approx.)", meter.totalTokens, meter.thresholdTokens);
      const advice = meter.overThreshold ? (count > 0 ? t("Over the threshold: consider disabling the servers below, unused for {0} days.", meter.unusedDays) : t("Over the threshold, but every server was used in the last {0} days.", meter.unusedDays)) : t("Under the threshold.");
      return {
        id: "meter",
        label: t("Schema tokens"),
        description: summary,
        tooltip: [t("Every connected server's tool schemas are sent with each model call. Estimated like the steering meter."), summary, advice].join("\n\n"),
        icon: meter.overThreshold ? "warning" : "dashboard",
        contextValue: `mermaide.mcpMeter;${meter.overThreshold ? "over" : "under"}`,
        accessibilityLabel: t("MCP schema tokens: {0}. {1}", summary, advice),
        collapsible: count > 0,
      };
    }
    case "suggestion": {
      const { suggestion } = node;
      const used = lastUsed(t, suggestion.lastUsedAt, node.unusedDays);
      return {
        id: `suggestion:${suggestion.name}`,
        label: t("Disable {0}?", suggestion.name),
        description: `${tokenCount(t, suggestion.tokens)} · ${used}`,
        tooltip: t("{0} adds about {1} tokens to every request and its tools weren't called in the last {2} days. Disabling it lasts until the Core restarts.", suggestion.name, suggestion.tokens, node.unusedDays),
        icon: "lightbulb",
        contextValue: "mermaide.mcpSuggestion",
        accessibilityLabel: t("Suggestion: disable {0}, which adds about {1} tokens per request and is {2}", suggestion.name, suggestion.tokens, used),
        collapsible: false,
      };
    }
    case "scope": {
      const count = node.servers.length;
      const label = scopeLabel(t, node.scope);
      return {
        id: `scope:${node.scope}`,
        label,
        description: count === 1 ? t("1 server") : t("{0} servers", count),
        tooltip: node.scope === "workspace" ? t("MCP servers for this workspace (.mermaide/settings/mcp.json and connectors)") : t("Your MCP servers for every workspace (~/.mermaide/settings/mcp.json and connectors)"),
        icon: node.scope === "workspace" ? "folder" : "account",
        contextValue: `mermaide.mcpScope;${node.scope}`,
        accessibilityLabel: t("{0} MCP servers: {1}", label, count),
        collapsible: true,
      };
    }
    case "server": {
      const { server } = node;
      const status = stateLabel(t, server);
      const connected = server.state.kind === "connected";
      const parts = [status, connected ? toolCount(t, server.tools.length) : undefined, connected ? tokenCount(t, server.schemaTokens) : undefined, server.sandboxed ? t("sandboxed") : undefined, server.transport === "http" ? t("remote") : undefined].filter((part): part is string => part !== undefined);
      const file = server.source.line === undefined ? server.source.path : `${server.source.path}:${server.source.line}`;
      const error = server.state.kind === "failed" ? server.state.error : undefined;
      const tooltip = [status, error, connected ? t("Its tool schemas add about {0} tokens to every request (approx.).", server.schemaTokens) : undefined, t("Defined in {0}", file), server.autoApprove.length > 0 ? t("Auto-approved: {0}", server.autoApprove.join(", ")) : undefined].filter((line): line is string => typeof line === "string" && line.length > 0).join("\n\n");
      return {
        id: `server:${server.name}`,
        label: server.name,
        description: parts.join(" · "),
        tooltip,
        icon: stateIcon(server),
        contextValue: ["mermaide.mcpServer", server.state.kind, server.transport].join(";"),
        accessibilityLabel: t("MCP server {0}: {1}", server.name, parts.join(", ")),
        collapsible: server.tools.length > 0,
      };
    }
    case "tool": {
      const { tool } = node;
      return { id: `tool:${node.server}:${tool.name}`, label: tool.name, description: tool.description?.split("\n")[0] ?? "", tooltip: tool.description ?? tool.name, icon: "tools", contextValue: "mermaide.mcpTool", accessibilityLabel: t("Tool {0} of {1}", tool.name, node.server), collapsible: false };
    }
    case "problems":
      return { id: "problems", label: t("Problems"), description: String(node.problems.length), tooltip: t("MCP entries that can't be used"), icon: "warning", contextValue: "mermaide.mcpProblems", accessibilityLabel: t("{0} MCP problems", node.problems.length), collapsible: true };
    case "problem": {
      const { problem } = node;
      return { id: `problem:${problem.source.path}:${problem.name}:${problem.message}`, label: problem.name, description: problem.message, tooltip: `${problem.source.path}\n\n${problem.message}`, icon: "error", contextValue: "mermaide.mcpProblem", accessibilityLabel: t("Problem in MCP server {0}: {1}", problem.name, problem.message), collapsible: false };
    }
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

/** Which actions apply to a server now: what the context menu and the palette offer. */
export function serverActions(server: McpServerView): { readonly enable: boolean; readonly disable: boolean; readonly reconnect: boolean; readonly signIn: boolean } {
  return {
    enable: !server.enabled,
    disable: server.enabled,
    reconnect: server.enabled,
    signIn: server.enabled && server.transport === "http",
  };
}

export type SignInResult = { readonly ok: true; readonly value: McpSignIn } | Extract<CallResult, { ok: false }>;
export type StartersResult = { readonly ok: true; readonly value: readonly McpStarterView[] } | Extract<CallResult, { ok: false }>;
export type InstallResult = { readonly ok: true; readonly value: McpStarterInstallResult } | Extract<CallResult, { ok: false }>;
const invalidResponse = (message: string) => ({ ok: false as const, error: { status: 0, code: "invalid_response", message } });

export class McpModel {
  readonly #call: CoreCall;
  readonly #onLog: (line: string) => void;
  readonly #listeners = new Set<() => void>();
  readonly #threshold: () => number | undefined;
  #list: McpServerList | undefined;
  #meter: McpMeter | undefined;
  #error: string | undefined;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** `meterThreshold`: the schema token total that triggers suggestions (the Core's default, 8k, when unset). */
  constructor(options: { readonly call: CoreCall; readonly onLog?: (line: string) => void; readonly meterThreshold?: () => number | undefined }) {
    this.#call = options.call;
    this.#threshold = options.meterThreshold ?? (() => undefined);
    this.#onLog = options.onLog ?? (() => undefined);
  }

  get list(): McpServerList | undefined {
    return this.#list;
  }

  /** The schema token meter from the last load (undefined when it couldn't load). */
  get meter(): McpMeter | undefined {
    return this.#meter;
  }

  /** Why the last load failed, if it did. */
  get error(): string | undefined {
    return this.#error;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  async refresh(): Promise<void> {
    const mine = ++this.#generation;
    const threshold = this.#threshold();
    const [result, metered] = await Promise.all([this.#call("listMcpServers", {}), this.#call("getMcpMeter", threshold === undefined ? {} : { query: { thresholdTokens: threshold } })]);
    if (mine !== this.#generation) return;
    const meter = metered.ok ? McpMeter.safeParse(metered.value) : undefined;
    this.#meter = meter?.success ? meter.data : undefined;
    if (!meter?.success) this.#onLog(`[mcp] couldn't load the schema token meter: ${metered.ok ? "unexpected response" : metered.error.message}`);
    const parsed = result.ok ? McpServerList.safeParse(result.value) : undefined;
    if (parsed?.success) {
      this.#list = parsed.data;
      this.#error = undefined;
    } else {
      this.#error = result.ok ? "The Core sent an unexpected MCP server list." : result.error.message;
      this.#onLog(`[mcp] couldn't load the MCP servers: ${this.#error}`);
    }
    this.#changed();
  }

  /** A Core event: `mcp.status` loads the list again (debounced, as several can come at once). */
  handle(event: EventEnvelope): void {
    if (event.type !== MCP_STATUS_EVENT) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.refresh(), 50);
  }

  /** The tree's top level: the meter (with servers), each scope with servers (the workspace always), then problems. */
  roots(): McpNode[] {
    const list = this.#list;
    if (!list) return [];
    const meter = this.#meter;
    const top: McpNode[] = meter && list.servers.length > 0 ? [{ kind: "meter", meter }] : [];
    const scopes = (["workspace", "user"] as const).flatMap((scope): McpNode[] => {
      const servers = list.servers.filter((server) => server.scope === scope);
      return scope === "workspace" || servers.length > 0 ? [{ kind: "scope", scope, servers }] : [];
    });
    return [...top, ...scopes, ...(list.problems.length > 0 ? [{ kind: "problems" as const, problems: list.problems }] : [])];
  }

  children(node: McpNode): McpNode[] {
    switch (node.kind) {
      case "meter":
        return node.meter.suggestions.map((suggestion) => ({ kind: "suggestion", suggestion, unusedDays: node.meter.unusedDays }));
      case "scope":
        return node.servers.map((server) => ({ kind: "server", server }));
      case "server":
        return node.server.tools.map((tool) => ({ kind: "tool", server: node.server.name, tool }));
      case "problems":
        return node.problems.map((problem) => ({ kind: "problem", problem }));
      case "tool":
      case "problem":
      case "suggestion":
        return [];
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }

  server(name: string): McpServerView | undefined {
    return this.#list?.servers.find((server) => server.name === name);
  }

  /** Put a changed server into the list in place, so the view shows it before the next event. */
  #replace(server: McpServerView): void {
    const list = this.#list;
    if (!list) return;
    this.#list = { ...list, servers: list.servers.map((candidate) => (candidate.name === server.name ? server : candidate)) };
    this.#changed();
  }

  async #serverCall(route: "enableMcpServer" | "disableMcpServer" | "reconnectMcpServer", server: Pick<McpServerView, "name">): Promise<CallResult> {
    const result = await this.#call(route, { params: { name: server.name } });
    if (!result.ok) {
      // The server may be gone or changed: show what's there now.
      void this.refresh();
      return result;
    }
    const parsed = McpServerView.safeParse(result.value);
    if (!parsed.success) return { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
    this.#replace(parsed.data);
    return { ok: true, value: parsed.data };
  }

  setEnabled(server: Pick<McpServerView, "name">, enabled: boolean): Promise<CallResult> {
    return this.#serverCall(enabled ? "enableMcpServer" : "disableMcpServer", server);
  }

  reconnect(server: Pick<McpServerView, "name">): Promise<CallResult> {
    return this.#serverCall("reconnectMcpServer", server);
  }

  /** Start a remote server's sign-in: the URL to open in the browser, or null when it connected without one. */
  async signIn(server: Pick<McpServerView, "name">): Promise<SignInResult> {
    const result = await this.#call("signInMcpServer", { params: { name: server.name } });
    if (!result.ok) {
      void this.refresh();
      return result;
    }
    const parsed = McpSignIn.safeParse(result.value);
    if (!parsed.success) return { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
    this.#replace(parsed.data.server);
    return { ok: true, value: parsed.data };
  }

  /** The starter pack, with the scopes that already have each entry. */
  async starters(): Promise<StartersResult> {
    const result = await this.#call("listMcpStarters", {});
    if (!result.ok) return result;
    const parsed = McpStarterList.safeParse(result.value);
    return parsed.success ? { ok: true, value: parsed.data.entries } : invalidResponse(parsed.error.message);
  }

  /** Add a starter entry to a scope's settings/mcp.json (the Core writes and recompiles it), then reload. */
  async installStarter(input: { readonly id: string; readonly scope: ConfigScope }): Promise<InstallResult> {
    const result = await this.#call("installMcpStarter", { body: { id: input.id, scope: input.scope } });
    void this.refresh();
    if (!result.ok) return result;
    const parsed = McpStarterInstallResult.safeParse(result.value);
    return parsed.success ? { ok: true, value: parsed.data } : invalidResponse(parsed.error.message);
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#listeners.clear();
  }
}

// The config compiler (design: "Resolution order"). Items are grouped by `kind + id`; when
// several share a key, the first in this order wins:
//   1. workspace `.mermaide/`
//   2. workspace connectors, in connectors.yaml's priority order
//   3. user `~/.mermaide/`
//   4. user connectors, in the same order
// Losing items are kept, marked `overriddenBy` (R32.4). MCP servers resolve per server name in
// that order. Permissions merge instead of overriding: every file becomes a policy layer, and the
// policy engine keeps a deny from any of them (design: "Permissions merge rule lists, and a deny
// from any source is kept"). Their precedence is the permission policy's (design: "Permission
// policy"): connector files below Mermaide's own, and the user's `.mermaide` file above the
// workspace's, so a cloned repository can't loosen the user's own rules.
//
// The compiler is a pure function of what was loaded. It sorts everything it returns, so the
// result doesn't depend on the order files or connectors were discovered in.
import type { LayerInput } from "@mermaide/policy";
import { CONFIG_KINDS, CONNECTOR_IDS, sourceKey, type ConfigItem, type ConfigOrigin, type ConfigProblem, type ConfigScope, type ConfigSource, type ConnectorId, type PermissionFile, type Unmapped } from "./model.ts";

/** What one source (a `.mermaide` folder or a connector, in one scope) loaded. */
export interface SourceLoad {
  readonly scope: ConfigScope;
  readonly origin: ConfigOrigin;
  readonly items: readonly ConfigItem[];
  readonly unmapped: readonly Unmapped[];
  readonly problems: readonly ConfigProblem[];
  readonly permissions: readonly PermissionFile[];
}

/** A permission file as a policy layer, with its scope and origin always set. */
export type PermissionLayer = LayerInput & { readonly source: ConfigScope; readonly origin: ConfigOrigin; readonly file: string };

export interface McpServer {
  /** Host-owned plugin launch context; never taken from native settings fields. */
  readonly cwd?: string;
  readonly literalConfig?: boolean;
  /** Inline servers are visible only to this agent. */
  readonly ownerAgent?: string;
  readonly ownerIdentity?: string;
  readonly name: string;
  readonly scope: ConfigScope;
  readonly source: ConfigSource;
  /** The server's entry, as in settings/mcp.json (`command` or `url`, `sandbox`, `sandboxAllowHosts`, …). */
  readonly config: unknown;
  /** Sources of same-named servers this one overrides. */
  readonly overridden: readonly ConfigSource[];
}

export interface CompiledConfig {
  /** Every item, grouped by key: the winner first, then the items it overrides (marked `overriddenBy`). */
  readonly items: readonly ConfigItem[];
  /** The winners only. */
  readonly effective: readonly ConfigItem[];
  /** MCP servers merged per server name. */
  readonly mcpServers: readonly McpServer[];
  /** Every permission file as a policy layer, lowest precedence first. The built-in layer isn't included. */
  readonly permissionLayers: readonly PermissionLayer[];
  readonly unmapped: readonly Unmapped[];
  readonly problems: readonly ConfigProblem[];
}

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function compareTuples(a: readonly (number | string)[], b: readonly (number | string)[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    const order = typeof x === "number" && typeof y === "number" ? x - y : compareStrings(String(x), String(y));
    if (order !== 0) return order;
  }
  return 0;
}

/** Where an origin ranks inside its scope: `.mermaide` first, then connectors by priority, then any others in the default order. */
export function originRank(origin: ConfigOrigin, priority: readonly ConnectorId[]): number {
  if (origin === "mermaide") return 0;
  const listed = priority.indexOf(origin);
  return listed >= 0 ? 1 + listed : 1 + priority.length + CONNECTOR_IDS.indexOf(origin);
}

const scopeRank = (scope: ConfigScope): number => (scope === "workspace" ? 0 : 1);

/** The resolution order for an item, as a sort key (smaller wins). Ties break on the path, the line, then the data, so the order is total. */
const pearlSkillRank = (item: ConfigItem): number => item.pearl !== undefined || item.kind === "skill" && /[/\\]pearls[/\\][^/\\]+[/\\]skills[/\\]/.test(item.source.path) ? 1 : 0;
export const resolutionKey = (item: ConfigItem, priority: readonly ConnectorId[]): readonly (number | string)[] => [scopeRank(item.scope), originRank(item.source.connector, priority), pearlSkillRank(item), item.source.path, item.source.line ?? 0, JSON.stringify(item.data) ?? ""];

const kindRank = (item: ConfigItem): number => CONFIG_KINDS.indexOf(item.kind);

export function compileConfig(input: { readonly sources: readonly SourceLoad[]; readonly priority: readonly ConnectorId[] }): CompiledConfig {
  const { priority } = input;
  const groups = new Map<string, ConfigItem[]>();
  for (const source of input.sources) {
    for (const item of source.items) {
      const key = `${item.kind}\u0000${item.id}`;
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }
  }
  const items: ConfigItem[] = [];
  const effective: ConfigItem[] = [];
  const collisions: ConfigProblem[] = [];
  const mcpServers: McpServer[] = [];
  const keys = [...groups.keys()].sort((a, b) => {
    const [first, second] = [groups.get(a)?.[0], groups.get(b)?.[0]];
    return (first && second ? kindRank(first) - kindRank(second) : 0) || compareStrings(a, b);
  });
  for (const key of keys) {
    const ordered = distinctItems((groups.get(key) ?? []).slice().sort((a, b) => compareTuples(resolutionKey(a, priority), resolutionKey(b, priority))));
    const [winner, ...losers] = ordered;
    if (!winner) continue;
    if (winner.kind === "skill" && losers.some((other) => scopeRank(other.scope) === scopeRank(winner.scope) && originRank(other.source.connector, priority) === originRank(winner.source.connector, priority) && pearlSkillRank(other) === pearlSkillRank(winner))) {
      items.push(...ordered.map(withoutOverride));
      collisions.push({ file: winner.source.path, path: "", message: `Ambiguous skill collision for ${winner.id}; select a source explicitly before activation.`, scope: winner.scope, connector: winner.source.connector });
      continue;
    }
    // Permissions merge rather than override: each file is its own layer.
    if (winner.kind === "permission") {
      for (const item of ordered) {
        items.push(withoutOverride(item));
        effective.push(withoutOverride(item));
      }
      continue;
    }
    const clean = withoutOverride(winner);
    items.push(clean, ...losers.map((loser) => ({ ...withoutOverride(loser), overriddenBy: sourceKey(winner.source) })));
    effective.push(clean);
    if (winner.kind === "mcp") mcpServers.push({ name: winner.id.slice("mcp:".length), scope: winner.scope, source: winner.source, config: winner.data, overridden: losers.map((loser) => loser.source) });
  }
  return {
    items,
    effective,
    mcpServers,
    permissionLayers: permissionLayers(input.sources.flatMap((source) => source.permissions), priority),
    unmapped: distinctSorted(input.sources.flatMap((source) => source.unmapped), (entry) => [entry.connector, entry.path, entry.reason]),
    problems: distinctSorted([...input.sources.flatMap((source) => source.problems), ...collisions], (problem) => [problem.file, problem.line ?? 0, problem.path, problem.message, problem.scope, problem.connector]),
  };
}

function withoutOverride(item: ConfigItem): ConfigItem {
  const { overriddenBy: _dropped, ...rest } = item;
  return rest;
}

/** Drop items loaded twice from the same place (the list is sorted, so repeats are adjacent). */
function distinctItems(sorted: readonly ConfigItem[]): ConfigItem[] {
  return sorted.filter((item, index) => {
    const previous = sorted[index - 1];
    return !previous || previous.scope !== item.scope || sourceKey(previous.source) !== sourceKey(item.source) || previous.source.line !== item.source.line || JSON.stringify(previous.data) !== JSON.stringify(item.data);
  });
}

function distinctSorted<T>(entries: readonly T[], key: (entry: T) => readonly (number | string)[]): T[] {
  const sorted = entries.slice().sort((a, b) => compareTuples(key(a), key(b)) || compareStrings(JSON.stringify(a), JSON.stringify(b)));
  return sorted.filter((entry, index) => index === 0 || JSON.stringify(entry) !== JSON.stringify(sorted[index - 1]));
}

/**
 * Permission files as policy layers, lowest precedence first: connector files (workspace, then
 * user; inside each, the lowest-priority connector first, so a higher-priority one decides), then
 * the workspace's `.mermaide` file, then the user's. A deny from any of them survives (the policy
 * engine's rule), so this order only settles allow against ask.
 */
export function permissionLayers(files: readonly PermissionFile[], priority: readonly ConnectorId[]): PermissionLayer[] {
  const key = (file: PermissionFile): readonly (number | string)[] =>
    file.origin === "mermaide" ? [1, scopeRank(file.scope), 0, file.file] : [0, scopeRank(file.scope), -originRank(file.origin, priority), file.file];
  const sorted = distinctSorted(files, key);
  const unique = sorted.filter((file, index) => {
    const previous = sorted[index - 1];
    return !previous || previous.scope !== file.scope || previous.origin !== file.origin || previous.file !== file.file;
  });
  return unique.map((file): PermissionLayer => ("error" in file ? { source: file.scope, origin: file.origin, file: file.file, error: file.error } : { source: file.scope, origin: file.origin, file: file.file, config: file.config }));
}

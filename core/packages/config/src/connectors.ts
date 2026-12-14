// What the compiler takes from connectors (design: "The connector interface"), and the
// per-workspace connector settings from connectors.yaml (R32.3). A connector reports items in
// Mermaide's shape; they're checked against the same schemas as `.mermaide/` files, so a
// connector can't slip in config Mermaide's own folder couldn't hold.
import type { SourceLoad } from "./compile.ts";
import { CONNECTOR_IDS, isConnectorId, type ConfigItem, type ConfigKind, type ConfigProblem, type ConfigScope, type ConnectorId, type ConnectorLoad, type ConnectorMode, type PermissionFile, type Unmapped } from "./model.ts";
import { schemaIssues, type Issue, type SchemaName } from "./validate.ts";

/** The schema each kind's `data` must match. Specs check their spec.json; instructions have none. */
const KIND_SCHEMA: Readonly<Partial<Record<ConfigKind, SchemaName>>> = { steering: "steering", hook: "hooks", agent: "agent", skill: "skill", command: "command", pearl: "pearl", permission: "permissions" };

function issuesFor(item: ConfigItem): Issue[] {
  if (item.kind === "mcp") {
    // One server, checked as a one-server settings/mcp.json; the pointer is made relative to the server.
    const name = item.id.slice("mcp:".length);
    const prefix = `/mcpServers/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    return schemaIssues("mcp", { mcpServers: { [name]: item.data } }).map((issue) => ({ ...issue, path: issue.path.startsWith(prefix) ? issue.path.slice(prefix.length) : issue.path }));
  }
  if (item.kind === "spec") {
    const spec = typeof item.data === "object" && item.data !== null && "spec" in item.data ? item.data.spec : undefined;
    return spec === undefined ? [] : schemaIssues("spec", spec).map((issue) => ({ ...issue, path: `/spec${issue.path}` }));
  }
  const schema = KIND_SCHEMA[item.kind];
  return schema ? schemaIssues(schema, item.data) : [];
}

/**
 * Take a connector's load for one scope: every item is stamped with the connector and scope,
 * checked against its kind's schema, and dropped with a problem when it doesn't match. A
 * permission file that doesn't match becomes a broken layer, so nothing runs without asking
 * until it's fixed.
 */
export function acceptConnectorLoad(input: { readonly connector: ConnectorId; readonly scope: ConfigScope; readonly load: ConnectorLoad }): SourceLoad {
  const { connector, scope } = input;
  const items: ConfigItem[] = [];
  const permissions: PermissionFile[] = [];
  const problems: ConfigProblem[] = (input.load.problems ?? []).map((problem) => ({ ...problem, scope, connector }));
  const report = (file: string, issue: Issue) => problems.push({ file, path: issue.path, message: issue.message, ...(issue.line === undefined ? {} : { line: issue.line }), scope, connector });
  for (const reported of input.load.items) {
    const item: ConfigItem = { ...reported, scope, source: { ...reported.source, connector } };
    if (!item.id.startsWith(`${item.kind}:`) || item.id.length === item.kind.length + 1) {
      report(item.source.path, { path: "", message: `the ${connector} connector reported the id "${item.id}", which isn't "${item.kind}:<name>"` });
      continue;
    }
    const issues = issuesFor(item);
    for (const issue of issues) report(item.source.path, issue);
    if (item.kind === "permission") {
      permissions.push(issues.length === 0 ? { scope, origin: connector, file: item.source.path, config: item.data } : { scope, origin: connector, file: item.source.path, error: issues.map((issue) => `${issue.path || "file"}: ${issue.message}`).join("; ") });
    }
    if (issues.length === 0) items.push(item);
  }
  for (const broken of input.load.brokenPermissions ?? []) permissions.push({ scope, origin: connector, file: broken.file, error: broken.error });
  const unmapped: Unmapped[] = input.load.unmapped.map((entry) => ({ ...entry, connector }));
  return { scope, origin: connector, items, unmapped, problems, permissions };
}

/**
 * Other tools' exclusion files (R38.3), in gitignore syntax, read in every workspace folder by
 * the policy's Exclusion service as a hard deny, like `.mermaideignore`. `.aiexclude` is Gemini
 * Code Assist's (Android Studio's) file, `.geminiignore` Gemini CLI's.
 */
export const CONNECTOR_EXCLUSION_FILES: Readonly<Partial<Record<ConnectorId, readonly string[]>>> = { cursor: [".cursorignore"], gemini: [".aiexclude", ".geminiignore"] };

/** The connector exclusion files in force: every connector's, unless connectors.yaml turns it off. */
export function connectorExclusionFiles(settings: Pick<ConnectorSettings, "modes">): { readonly name: string; readonly connector: ConnectorId }[] {
  return CONNECTOR_IDS.flatMap((connector) => (settings.modes[connector] === "off" ? [] : (CONNECTOR_EXCLUSION_FILES[connector] ?? []).map((name) => ({ name, connector }))));
}

export interface ConnectorSettings {
  /** Connector priority inside a scope, highest first. */
  readonly priority: readonly ConnectorId[];
  /** Modes set in connectors.yaml. A connector without one is read in place when its folder exists. */
  readonly modes: Readonly<Partial<Record<ConnectorId, ConnectorMode>>>;
}

const MODES: readonly ConnectorMode[] = ["off", "read", "import", "sync"];

function readSettings(data: unknown): { priority?: ConnectorId[]; modes: Partial<Record<ConnectorId, ConnectorMode>> } {
  const modes: Partial<Record<ConnectorId, ConnectorMode>> = {};
  if (typeof data !== "object" || data === null) return { modes };
  const priority = "priority" in data && Array.isArray(data.priority) ? data.priority.filter((id): id is ConnectorId => typeof id === "string" && isConnectorId(id)) : undefined;
  if ("connectors" in data && typeof data.connectors === "object" && data.connectors !== null) {
    for (const [id, entry] of Object.entries(data.connectors)) {
      const mode: unknown = typeof entry === "object" && entry !== null && "mode" in entry ? entry.mode : undefined;
      const known = MODES.find((candidate) => candidate === mode);
      if (isConnectorId(id) && known) modes[id] = known;
    }
  }
  return { ...(priority ? { priority } : {}), modes };
}

/**
 * The effective connector settings: the workspace's connectors.yaml over the user's, per
 * connector (R32.3: modes are per workspace; the user's file sets defaults). A priority list
 * names the connectors that come first; the rest follow in the default order.
 */
export function connectorSettings(input: { readonly workspace?: unknown; readonly user?: unknown }): ConnectorSettings {
  const workspace = readSettings(input.workspace);
  const user = readSettings(input.user);
  const listed = workspace.priority ?? user.priority ?? [];
  return { priority: [...listed, ...CONNECTOR_IDS.filter((id) => !listed.includes(id))], modes: { ...user.modes, ...workspace.modes } };
}

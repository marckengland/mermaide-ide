// The config item model (design: "Config system and connectors", R32). Every piece of config the
// Core loads, from `.mermaide/` or through a connector, becomes a `ConfigItem` with its
// provenance. Steering (4.3), hooks (4.5), MCP (4.7), skills (10.1), agents (10.3), and commands
// (10.4) consume these items; the compiler only loads, validates, and resolves them.

/**
 * Connector ids, in the design's default priority order (connectors.yaml `priority` changes it).
 * `agents-md` is the AGENTS.md chain (R4.4): its items are `instructions`, which no other
 * connector's items share a key with, so its place in the order doesn't change resolution.
 */
export const CONNECTOR_IDS = ["kiro", "claude", "cursor", "codex", "gemini", "opencode", "windsurf", "cline", "copilot", "agents-skills", "spec-kit", "agents-md"] as const;
export type ConnectorId = (typeof CONNECTOR_IDS)[number];
export const isConnectorId = (value: string): value is ConnectorId => (CONNECTOR_IDS as readonly string[]).includes(value);

export const CONFIG_KINDS = ["steering", "spec", "hook", "agent", "skill", "pearl", "mcp", "permission", "command", "instructions", "routing", "research"] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

export type ConfigScope = "workspace" | "user";
/** Where an item came from: Mermaide's own folder, or another tool's through its connector. */
export type ConfigOrigin = "mermaide" | ConnectorId;

export interface ConfigSource {
  readonly connector: ConfigOrigin;
  /** The absolute path of the file (or, for a spec, its folder). */
  readonly path: string;
  /** 1-based line inside the file, when the item is one entry of a larger file (an MCP server). */
  readonly line?: number;
}

/**
 * One loaded piece of config. `data` is the normalized Mermaide shape for the kind:
 * - steering, agent, skill, command, pearl: the validated front-matter (the body stays in the file)
 * - hook: the hook file (`{ version: "v1", hooks: [...] }`)
 * - mcp: one server's entry from `mcpServers`
 * - permission: the permissions.yaml document
 * - spec: `{ name, files, spec? }` (the folder's documents, and spec.json when there is one)
 * - instructions: connector-defined (CLAUDE.md and the like), `{}` when the body is all there is
 */
export interface ConfigItem {
  /** Host-derived bundle ownership. Resource authority is revoked with its entire reviewed tree. */
  readonly pearl?: { readonly root?: string; readonly dataRoot?: string; readonly manifest: string; readonly env: Readonly<Record<string, string>>; readonly literalConfig: boolean };
  readonly kind: ConfigKind;
  /** The stable key, `<kind>:<name>`, for example `steering:tech` or `mcp:github`. */
  readonly id: string;
  readonly scope: ConfigScope;
  readonly source: ConfigSource;
  readonly data: unknown;
  /** The winning item's source (`<connector>:<path>`) when another item with this key won (R32.4). */
  readonly overriddenBy?: string;
}

/** Something a connector found but can't map to Mermaide config (R32.6). It's listed, never dropped silently. */
export interface Unmapped {
  readonly connector: ConnectorId;
  readonly path: string;
  readonly reason: string;
}

/** A file that didn't load or validate, with where in it (a JSON pointer, `""` for the whole file). */
export interface ConfigProblem {
  readonly file: string;
  readonly path: string;
  readonly message: string;
  readonly line?: number;
  readonly scope: ConfigScope;
  readonly connector: ConfigOrigin;
}

export type ConnectorMode = "off" | "read" | "import" | "sync";

/** One permissions file, parsed or broken. The policy engine compiles these into its layers. */
export type PermissionFile = { readonly scope: ConfigScope; readonly origin: ConfigOrigin; readonly file: string } & ({ readonly config: unknown } | { readonly error: string });

export interface ConnectorLoad {
  readonly items: readonly ConfigItem[];
  readonly unmapped: readonly Unmapped[];
  readonly problems?: readonly ConfigProblem[];
  /** Permission files that are there but don't parse: they become broken layers, so nothing runs without asking until they're fixed. */
  readonly brokenPermissions?: readonly { readonly file: string; readonly error: string }[];
}

export interface Disposable {
  dispose(): void;
}

/**
 * Another tool's tool names mapped to Mermaide's (design: `aliases?: ToolAliasMap`). A hook
 * matcher written with the tool's names (`execute_bash`) keeps matching Mermaide's (`shell`). An
 * empty list means Mermaide has no such tool; the connector reports hooks that name one.
 */
export type ToolAliasMap = Readonly<Record<string, readonly string[]>>;

/**
 * One file Import once or Two-way sync copies between the tool's folder and `.mermaide/`
 * (design: "Modes"). Files in the same format both sides are mirrored byte for byte; files in a
 * different format (a Kiro IDE `.kiro.hook`, a Kiro CLI agent JSON) are converted and only
 * imported, never synced back.
 */
export interface MirrorFile {
  /** Absolute path in the tool's folder. */
  readonly tool: string;
  /** Path inside the `.mermaide` folder, forward slashes (`steering/tech.md`). */
  readonly mermaide: string;
  /** Mirrored both ways under Two-way sync. When false, it's converted by Import once only. */
  readonly sync: boolean;
  /** The Mermaide-format content, for a file that isn't synced as is. */
  readonly convert?: (content: Buffer) => Buffer;
}

export interface MirrorPlan {
  /** The tool's files that have a place in `.mermaide/`. */
  readonly files: readonly MirrorFile[];
  /** The `.mermaide` folders and files (relative) whose new files Two-way sync copies to the tool. */
  readonly mermaidePaths: readonly string[];
  /** Where a `.mermaide` file (relative) goes in the tool's folder, when the synced layout has a place for it. */
  toolPathFor(mermaideRelative: string): string | undefined;
}

/**
 * Reads another tool's config folder (design: "The connector interface"). `root` is the
 * workspace folder for workspace scope and the home folder for user scope. Export (R32.7) is
 * task 10.5.
 */
export interface ConnectorExport {
  /** Planned workspace-relative files. Preparing an export never writes them. */
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly unmapped: readonly Unmapped[];
}

export interface Connector {
  readonly id: ConnectorId;
  /** The modes it supports. Without `mirror`, only off and read in place. */
  readonly modes: readonly ConnectorMode[];
  /** Whether the tool's folder or files are there. */
  detect(root: string, scope?: ConfigScope): Promise<boolean>;
  /** Its items, in Mermaide's shape, with provenance, plus what it can't map. */
  load(root: string, scope: ConfigScope): Promise<ConnectorLoad>;
  /** The folders to watch for changes (existing ones only); the config service watches them while the connector is on. */
  watchPaths?(root: string): readonly string[];
  /** Whether a change relative to a watched directory can affect this connector's inputs. */
  watchesChange?(dir: string, relative: string): boolean;
  /** Its files that Import once and Two-way sync copy. */
  mirror?(root: string): MirrorPlan;
  aliases?: ToolAliasMap;
  /** A read-only export plan; the reviewed config transaction applies its files. */
  exportItems?(items: readonly ConfigItem[], root: string): Promise<ConnectorExport>;
}

export const itemId = (kind: ConfigKind, name: string): string => `${kind}:${name}`;
export const sourceKey = (source: ConfigSource): string => `${source.connector}:${source.path}`;

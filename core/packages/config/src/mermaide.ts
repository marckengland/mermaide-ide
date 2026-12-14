// Loads one `.mermaide/` folder (workspace or user scope) into config items (design: "`.mermaide/`
// layout"). Every file with a schema is validated; a file that doesn't parse or validate is a
// problem with its file and path, and its items aren't loaded. Permission files are the
// exception: a broken one is passed on as broken, so the policy asks for everything until it's
// fixed (R10, design: "Permission policy").
import { discoverPearls } from "./pearl-discovery.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { FORMAT_VERSIONS, newerVersionMessage, saveMigration, upgradeConfig, type ConfigMigration } from "./migrations/index.ts";
import { itemId, type ConfigItem, type ConfigKind, type ConfigProblem, type ConfigScope, type PermissionFile } from "./model.ts";
import { checkData, checkText, fileKind, parseConfig, type Checked, type FileKind, type SchemaName } from "./validate.ts";

/** Files bigger than this aren't config; they're reported instead of read. */
export const MAX_CONFIG_FILE_BYTES = 1024 * 1024;

export interface LoadedFile {
  readonly path: string;
  readonly schema: SchemaName;
  readonly valid: boolean;
  /** From a newer Mermaide: read as far as this build understands it, and never written (R52.1). */
  readonly readOnly?: true;
}

export interface RootLoad {
  readonly scope: ConfigScope;
  readonly root: string;
  readonly present: boolean;
  readonly items: readonly ConfigItem[];
  readonly problems: readonly ConfigProblem[];
  readonly permissions: readonly PermissionFile[];
  /** Every config file found, valid or not. */
  readonly files: readonly LoadedFile[];
  /** connectors.yaml, when it's there and valid. */
  readonly connectors?: unknown;
  /** Files migrated to this build's version by this load (R52.1). */
  readonly migrations: readonly ConfigMigration[];
}

type Read =
  | {
      readonly ok: true;
      readonly checked: Checked;
      readonly text: string;
      /** Set on the read that migrated the file; later reads of the migrated file don't repeat it. */
      readonly migration?: ConfigMigration;
      /** A problem that doesn't stop the file loading: it's from a newer Mermaide, or its migration couldn't be saved. */
      readonly notice?: string;
      readonly readOnly?: true;
    }
  | { readonly ok: false; readonly message: string };

/** The JSON pointer of a format's version field, for problems about it. */
const versionPointer = (schema: SchemaName): string => {
  const field = FORMAT_VERSIONS[schema].field;
  return field === undefined ? "" : `/${field}`;
};

/**
 * Parsed files keyed by path, size, and modification time, so a recompile only re-reads what
 * changed. Reloading on request stays cheap without a watcher.
 *
 * Versions (R52.1): a file of an older version is read migrated. With `migrate`, the compiler's
 * own `.mermaide` folders, the migration is also saved (`<file>.bak-v<N>` first); without it
 * (another tool's folder read in place), nothing is written. A file of a newer version is read as
 * far as this build's schema understands it, with a notice that it's read-only.
 */
export class FileCache {
  readonly #entries = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly read: Read }>();
  readonly #migrate: boolean;

  constructor(options: { readonly migrate?: boolean } = {}) {
    this.#migrate = options.migrate ?? false;
  }

  /** Parse, version-check, and validate one file's text; saves a migration when this cache migrates. */
  #check(file: string, text: string, kind: FileKind): { readonly read: Read; readonly saved: boolean } {
    // Only JSON files keep their text: it locates MCP servers' lines. Markdown bodies stay on disk.
    const keep = (value: string) => (kind.source === "json" ? value : "");
    let data: unknown;
    try {
      data = parseConfig(text, kind);
    } catch {
      return { read: { ok: true, checked: checkText(text, kind), text: keep(text) }, saved: false };
    }
    const upgrade = upgradeConfig({ schema: kind.schema, text, data, name: path.basename(file).replace(/\.[^.]+$/, "") });
    switch (upgrade.status) {
      case "current":
      case "unknown":
        return { read: { ok: true, checked: checkData(kind.schema, data), text: keep(text) }, saved: false };
      case "newer":
        return { read: { ok: true, checked: checkData(kind.schema, upgrade.data), text: keep(text), notice: newerVersionMessage(kind.schema, upgrade.version), readOnly: true }, saved: false };
      case "failed":
        return { read: { ok: true, checked: { ok: false, issues: [{ path: versionPointer(kind.schema), message: `${upgrade.message}, so it isn't loaded. Fix it by hand; it's left as it is.` }] }, text: keep(text) }, saved: false };
      case "migrated": {
        const checked = checkData(kind.schema, upgrade.data);
        if (!this.#migrate) return { read: { ok: true, checked, text: keep(upgrade.text) }, saved: false };
        const saved = saveMigration({ file, schema: kind.schema, upgrade });
        return saved.ok
          ? { read: { ok: true, checked, text: keep(upgrade.text), migration: saved.migration }, saved: true }
          : { read: { ok: true, checked, text: keep(upgrade.text), migration: saved.migration, notice: `${saved.message}. It's read migrated for now and left as it was.` }, saved: false };
      }
      default: {
        const exhaustive: never = upgrade;
        return exhaustive;
      }
    }
  }

  read(file: string, relative: string): Read | undefined {
    const kind = fileKind(relative);
    if (!kind) return undefined;
    let stat;
    try {
      stat = statSync(file);
    } catch {
      this.#entries.delete(file);
      return undefined;
    }
    if (!stat.isFile()) return undefined;
    const cached = this.#entries.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.read;
    if (stat.size > MAX_CONFIG_FILE_BYTES) return this.#remember(file, stat, { ok: false, message: `is over ${MAX_CONFIG_FILE_BYTES / 1024 / 1024} MiB, so it isn't loaded` });
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      return this.#remember(file, stat, { ok: false, message: `can't be read: ${error instanceof Error ? error.message : String(error)}` });
    }
    const { read, saved } = this.#check(file, text, kind);
    if (!saved || !read.ok) return this.#remember(file, stat, read);
    // Cached against the migrated file, without the migration, so the next compile doesn't report it again.
    const { migration: _reported, ...later } = read;
    try {
      this.#remember(file, statSync(file), later);
    } catch {
      this.#entries.delete(file);
    }
    return read;
  }

  #remember(file: string, stat: { readonly mtimeMs: number; readonly size: number }, read: Read): Read {
    this.#entries.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, read });
    return read;
  }
}

/** A folder's entries, sorted; none when it's missing or unreadable. */
function list(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** The 1-based line of `"name":` in a JSON text, when it's there. */
function keyLine(text: string, name: string): number | undefined {
  const match = new RegExp(`"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`).exec(text);
  return match ? text.slice(0, match.index).split("\n").length : undefined;
}

/** A spec folder's documents (design: `.mermaide/specs/<spec-name>/`). */
const SPEC_DOCUMENTS = ["requirements.md", "bugfix.md", "design.md", "tasks.md"] as const;

/** The file kinds that become one item each, by folder: `<dir>/<name><ext>` or `<dir>/<name>/<file>`. */
const ITEM_FILES: readonly { readonly kind: ConfigKind; readonly dir: string; readonly ext?: string; readonly file?: string }[] = [
  { kind: "steering", dir: "steering", ext: ".md" },
  { kind: "hook", dir: "hooks", ext: ".json" },
  { kind: "agent", dir: "agents", ext: ".md" },
  { kind: "command", dir: "commands", ext: ".md" },
  { kind: "skill", dir: "skills", file: "SKILL.md" },
];

/** Files that are validated but aren't items: the catalog and connectors read them (models.yaml, connectors.yaml), and later tasks (project.json, lock.json). */
const SETTINGS_FILES = ["models.yaml", "connectors.yaml", "project.json", "lock.json"] as const;

/** Load one `.mermaide/` folder. `root` is the folder itself (`<workspace>/.mermaide` or `~/.mermaide`). */
export function loadMermaideRoot(input: { readonly root: string; readonly scope: ConfigScope; readonly cache: FileCache; readonly workspace?: string; readonly readAccess?: (file: string) => { readonly allowed: boolean } }): RootLoad {
  const { root, scope, cache } = input;
  const items: ConfigItem[] = [];
  const problems: ConfigProblem[] = [];
  const permissions: PermissionFile[] = [];
  const files: LoadedFile[] = [];
  const migrations: ConfigMigration[] = [];
  let connectors: unknown;
  if (!isDirectory(root)) return { scope, root, present: false, items, problems, permissions, files, migrations };

  const problem = (file: string, issue: { readonly path: string; readonly message: string; readonly line?: number }): ConfigProblem => ({ file, path: issue.path, message: issue.message, ...(issue.line === undefined ? {} : { line: issue.line }), scope, connector: "mermaide" });
  /** Read and check one file; its data when it's valid. Problems and the file list are recorded here. */
  const load = (relative: string): { readonly data: unknown; readonly text: string } | { readonly invalid: string } | undefined => {
    const file = path.join(root, ...relative.split("/"));
    const read = cache.read(file, relative);
    const kind = fileKind(relative);
    if (!read || !kind) return undefined;
    if (!read.ok) {
      problems.push(problem(file, { path: "", message: read.message }));
      files.push({ path: file, schema: kind.schema, valid: false });
      return { invalid: read.message };
    }
    files.push({ path: file, schema: kind.schema, valid: read.checked.ok, ...(read.readOnly ? { readOnly: true as const } : {}) });
    if (read.migration) migrations.push(read.migration);
    if (read.notice !== undefined) problems.push(problem(file, { path: versionPointer(kind.schema), message: read.notice }));
    if (read.checked.ok) return { data: read.checked.data, text: read.text };
    for (const issue of read.checked.issues) problems.push(problem(file, issue));
    return { invalid: read.checked.issues.map((issue) => `${issue.path || "file"}: ${issue.message}`).join("; ") };
  };

  for (const entry of ITEM_FILES) {
    for (const name of list(path.join(root, entry.dir))) {
      const relative = entry.file ? `${entry.dir}/${name}/${entry.file}` : name.endsWith(entry.ext ?? "") ? `${entry.dir}/${name}` : undefined;
      if (relative === undefined) continue;
      const loaded = load(relative);
      if (!loaded || "invalid" in loaded) continue;
      const itemName = entry.file ? name : name.slice(0, -(entry.ext ?? "").length);
      items.push({ kind: entry.kind, id: itemId(entry.kind, itemName), scope, source: { connector: "mermaide", path: path.join(root, ...relative.split("/")) }, data: loaded.data });
    }
  }

  const pearls = discoverPearls({ root, scope, ...(input.workspace ? { workspace: input.workspace } : {}), ...(input.readAccess ? { readAccess: input.readAccess } : {}) });
  items.push(...pearls.items); problems.push(...pearls.problems); files.push(...pearls.files);

  for (const name of list(path.join(root, "specs"))) {
    const dir = path.join(root, "specs", name);
    if (!isDirectory(dir)) continue;
    const present = list(dir);
    const documents = SPEC_DOCUMENTS.filter((document) => present.includes(document));
    const spec = load(`specs/${name}/spec.json`);
    if (documents.length === 0 && spec === undefined) continue;
    items.push({ kind: "spec", id: itemId("spec", name), scope, source: { connector: "mermaide", path: dir }, data: { name, files: documents, ...(spec && "data" in spec ? { spec: spec.data } : {}) } });
  }

  const mcp = load("settings/mcp.json");
  if (mcp && "data" in mcp) {
    const file = path.join(root, "settings", "mcp.json");
    const servers = (mcp.data as { readonly mcpServers: Readonly<Record<string, unknown>> }).mcpServers;
    for (const name of Object.keys(servers).sort()) {
      const line = keyLine(mcp.text, name);
      items.push({ kind: "mcp", id: itemId("mcp", name), scope, source: { connector: "mermaide", path: file, ...(line === undefined ? {} : { line }) }, data: servers[name] });
    }
  }

  const research = load("settings/research.yaml");
  if (research && "data" in research) items.push({ kind: "research", id: itemId("research", "settings"), scope, source: { connector: "mermaide", path: path.join(root, "settings", "research.yaml") }, data: research.data });

  const permissionsFile = path.join(root, "permissions.yaml");
  const policy = load("permissions.yaml");
  if (policy && "data" in policy) {
    permissions.push({ scope, origin: "mermaide", file: permissionsFile, config: policy.data });
    items.push({ kind: "permission", id: itemId("permission", `${scope}:mermaide`), scope, source: { connector: "mermaide", path: permissionsFile }, data: policy.data });
  } else if (policy) permissions.push({ scope, origin: "mermaide", file: permissionsFile, error: policy.invalid });

  for (const relative of SETTINGS_FILES) {
    const loaded = load(relative);
    if (relative === "connectors.yaml" && loaded && "data" in loaded) connectors = loaded.data;
    if (relative === "models.yaml" && scope === "workspace" && loaded && "data" in loaded) {
      const settings = loaded.data as { roles?: unknown; roleGlobs?: unknown; routing?: unknown };
      items.push({ kind: "routing", id: itemId("routing", "models"), scope, source: { connector: "mermaide", path: path.join(root, relative) }, data: { ...(settings.roles === undefined ? {} : { roles: settings.roles }), ...(settings.roleGlobs === undefined ? {} : { roleGlobs: settings.roleGlobs }), ...(settings.routing === undefined ? {} : { routing: settings.routing }) } });
    }
  }
  return { scope, root, present: true, items, problems, permissions, files, migrations, ...(connectors === undefined ? {} : { connectors }) };
}

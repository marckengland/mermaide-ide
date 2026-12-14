// The config service: finds the four sources (workspace `.mermaide/`, workspace connectors, user
// `~/.mermaide/`, user connectors), loads them, and compiles them. It recompiles on request
// (`compile()`), which the config routes call; unchanged files come from a cache keyed by
// modification time and size. With a watcher (`startWatching`), it also recompiles when a
// `.mermaide` folder or an active connector's folders change, so permission edits reach the
// policy on save.
//
// Connector modes (R32.3, design: "Modes"): off skips a connector; read loads it in place; Import
// once copies both scopes into their `.mermaide` folders and turns the connector off; Two-way
// sync runs a sync pass for the workspace folder before each compile (the user's folder, which
// every workspace shares, stays read in place), and the synced files load from `.mermaide`.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { canonicalPath, type LayerInput } from "@mermaide/policy";
import { parseDocument } from "yaml";
import { compileConfig, type CompiledConfig, type SourceLoad } from "./compile.ts";
import { acceptConnectorLoad, connectorExclusionFiles, connectorSettings } from "./connectors.ts";
import { BaseStore, writeAtomic } from "./lock.ts";
import { FileCache, loadMermaideRoot, type LoadedFile } from "./mermaide.ts";
import { prepareConfigWrite, type ConfigMigration } from "./migrations/index.ts";
import { conflictView, importFiles, resolveConflict, syncedToolFiles, syncFiles, type ConflictChoice, type ConflictView, type ImportResult, type SyncConflict } from "./modes.ts";
import type { ConfigItem, ConfigScope, Connector, ConnectorId, ConnectorMode, Disposable } from "./model.ts";
import { schemaIssues } from "./validate.ts";

export interface ConfigServiceOptions {
  /** Host-owned, installed package sources. They still pass the ordinary safety gate. */
  readonly additionalSources?: () => readonly SourceLoad[];
  /** Bound bundle discovery before inspecting resource bytes. */
  readonly readAccess?: (file: string) => { readonly allowed: boolean };
  /** The workspace folder; its config is `<workspace>/.mermaide`. */
  readonly workspace: string;
  /** The user's config folder, `~/.mermaide` (MERMAIDE_CONFIG_DIR). */
  readonly userConfigDir: string;
  /** Where user-level connectors look (`~/.kiro`, `~/.claude`, …). */
  readonly home: string;
  readonly connectors?: readonly Connector[];
  readonly safety?: {
    filterSources(sources: readonly SourceLoad[], options?: { readonly deferUnapproved?: boolean }): readonly SourceLoad[] | Promise<readonly SourceLoad[]>;
    canMutate(): boolean;
  };
  /** Where Two-way sync keeps the content of each side at the last sync, by hash (not config: `<dataDir>/connectors/base`). Without it, conflicts have no base. */
  readonly syncBaseDir?: string;
  /** Watches a folder, calling back on changes, skipping `ignore` (globs relative to it). The Core passes @mermaide/tools' FileWatcher. */
  readonly watch?: (dir: string, onChange: (events?: readonly { readonly path: string }[]) => void, options: { readonly ignore: readonly string[] }) => Disposable;
  /** How long changes settle before a recompile. */
  readonly watchDebounceMs?: number;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
}

export interface MermaideRoot {
  readonly scope: ConfigScope;
  readonly path: string;
  readonly present: boolean;
}

export interface ConnectorState {
  readonly id: ConnectorId;
  readonly scope: ConfigScope;
  readonly root: string;
  readonly detected: boolean;
  /** The mode set in connectors.yaml, or the default (read when detected, otherwise off). */
  readonly mode: ConnectorMode;
  /** What happens in this scope: off, read, or sync (import runs once and turns the connector off). */
  readonly active: ConnectorMode;
  /** Whether its items were loaded: it's detected and not off. */
  readonly loaded: boolean;
}

export interface ConfigSnapshot extends CompiledConfig {
  readonly roots: readonly MermaideRoot[];
  readonly connectors: readonly ConnectorState[];
  readonly priority: readonly ConnectorId[];
  /** Every `.mermaide` config file found, valid or not. */
  readonly files: readonly LoadedFile[];
  /** Two-way sync conflicts from the last sync pass. */
  readonly conflicts: readonly SyncConflict[];
  /** Files this compile migrated to the current schema version, with their backups (R52.1). */
  readonly migrations: readonly ConfigMigration[];
  /** Connector exclusion files in force (R38.3): every connector's unless connectors.yaml turns it off. */
  readonly exclusionFiles: readonly { readonly name: string; readonly connector: ConnectorId }[];
  readonly compiledAt: string;
}

export class ConfigRequestError extends Error {
  readonly kind: "not_found" | "invalid_input" | "conflict";
  constructor(kind: "not_found" | "invalid_input" | "conflict", message: string) {
    super(message);
    this.kind = kind;
  }
}

/** Canonical (`canonicalPath`), the form every containment check compares. */
const resolved = (dir: string): string => canonicalPath(dir);

export class ConfigService {
  readonly workspace: string;
  readonly roots: Readonly<Record<ConfigScope, string>>;
  readonly #options: ConfigServiceOptions;
  // The compiler's own `.mermaide` folders: older files are migrated on disk as they load (R52.1).
  readonly #cache = new FileCache({ migrate: true });
  readonly #base: BaseStore;
  #running: Promise<ConfigSnapshot> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #last: ConfigSnapshot | undefined;
  #permissionsKey: string | undefined;
  readonly #listeners = new Set<(layers: readonly LayerInput[]) => void>();
  readonly #compiledListeners = new Set<(snapshot: ConfigSnapshot) => void>();
  #watching = false;
  readonly #watchers = new Map<string, { subscription: Disposable; connector: Connector | undefined }>();
  #debounce: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ConfigServiceOptions) {
    this.#options = options;
    this.workspace = resolved(options.workspace);
    this.roots = { workspace: path.join(this.workspace, ".mermaide"), user: resolved(options.userConfigDir) };
    this.#base = new BaseStore(options.syncBaseDir);
  }

  /** The last compiled config, if any. */
  get last(): ConfigSnapshot | undefined {
    return this.#last;
  }

  get connectors(): readonly Connector[] {
    return this.#options.connectors ?? [];
  }

  /** Called after every compile with the new snapshot (the MCP manager reconnects servers whose entries changed). */
  onCompiled(listener: (snapshot: ConfigSnapshot) => void): () => void {
    this.#compiledListeners.add(listener);
    return () => this.#compiledListeners.delete(listener);
  }

  /** Called with the new permission layers whenever a recompile changes them (after the first compile). */
  onPermissionsChanged(listener: (layers: readonly LayerInput[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Before serving requests, scan sources that could activate. Full compiles include review-only sources. */
  compileForStartup(): Promise<ConfigSnapshot> {
    return this.#exclusive(() => this.#compile(true));
  }

  /** Load and compile everything again. Concurrent calls share one compile. */
  compile(): Promise<ConfigSnapshot> {
    this.#running ??= this.#exclusive(() => this.#compile()).finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  /** Run one change at a time: compiles, mode changes, imports, and conflict resolutions never overlap. */
  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run, run);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  #connector(id: string): Connector {
    const connector = this.connectors.find((candidate) => candidate.id === id);
    if (!connector) throw new ConfigRequestError("not_found", `No connector named ${id}`);
    return connector;
  }

  #connectorRoots(): { readonly scope: ConfigScope; readonly root: string }[] {
    const home = resolved(this.#options.home);
    return [{ scope: "workspace", root: this.workspace }, ...(home === this.workspace ? [] : [{ scope: "user" as const, root: home }])];
  }

  /**
   * Set a connector's mode in the workspace's connectors.yaml (created when missing; comments
   * and other settings are kept). Import once runs the import right away and leaves it off.
   */
  async setMode(id: string, mode: ConnectorMode): Promise<{ readonly snapshot: ConfigSnapshot; readonly imported?: ImportResult }> {
    const connector = this.#connector(id);
    if (!connector.modes.includes(mode)) throw new ConfigRequestError("invalid_input", `The ${id} connector supports ${connector.modes.join(", ")}, not ${mode}`);
    return this.#exclusive(async () => {
      if (mode === "import") {
        const imported = await this.#import(connector);
        return { snapshot: await this.#compile(), imported };
      }
      this.#writeMode(connector.id, mode);
      return { snapshot: await this.#compile() };
    });
  }

  /** Import once: copy the connector's files in both scopes into their `.mermaide` folders, then turn it off. */
  async importConnector(id: string): Promise<{ readonly snapshot: ConfigSnapshot; readonly imported: ImportResult }> {
    const connector = this.#connector(id);
    if (!connector.mirror || !connector.modes.includes("import")) throw new ConfigRequestError("invalid_input", `The ${id} connector can't be imported`);
    return this.#exclusive(async () => {
      const imported = await this.#import(connector);
      return { snapshot: await this.#compile(), imported };
    });
  }

  async #import(connector: Connector): Promise<ImportResult> {
    if (this.#options.safety && !this.#options.safety.canMutate()) throw new ConfigRequestError("conflict", "Workspace configuration must be trusted before importing connector files.");
    const result: { copied: ImportResult["copied"][number][]; unchanged: ImportResult["unchanged"][number][]; skipped: ImportResult["skipped"][number][] } = { copied: [], unchanged: [], skipped: [] };
    for (const { scope, root } of this.#connectorRoots()) {
      if (!connector.mirror || !(await connector.detect(root, scope).catch(() => false))) continue;
      const one = importFiles({ connector: connector.id, scope, root, mermaideRoot: this.roots[scope], plan: connector.mirror(root) });
      result.copied.push(...one.copied);
      result.unchanged.push(...one.unchanged);
      result.skipped.push(...one.skipped);
    }
    this.#writeMode(connector.id, "off");
    this.#options.log?.("imported a connector into .mermaide", { connector: connector.id, copied: result.copied.length, unchanged: result.unchanged.length, skipped: result.skipped.length });
    return { connector: connector.id, ...result };
  }

  /** Write one connector's mode into the workspace's connectors.yaml, checked against the schema. */
  #writeMode(id: ConnectorId, mode: ConnectorMode): void {
    if (this.#options.safety && !this.#options.safety.canMutate() && mode !== "off" && mode !== "read") throw new ConfigRequestError("conflict", "Workspace configuration must be trusted before enabling automatic connector writes.");
    const file = path.join(this.roots.workspace, "connectors.yaml");
    // A connectors.yaml from a newer Mermaide is never rewritten; an older one is migrated (with its backup) first.
    const writable = prepareConfigWrite({ file, schema: "connectors" });
    if (!writable.ok) throw new ConfigRequestError("conflict", writable.message);
    if (writable.migration) this.#options.log?.("migrated a config file to the current schema version", { file, from: writable.migration.from, to: writable.migration.to, backup: writable.migration.backup, changes: writable.migration.changes });
    const document = parseDocument(existsSync(file) ? readFileSync(file, "utf8") : "version: 1\n");
    if (document.errors.length > 0) throw new ConfigRequestError("conflict", `${file} doesn't parse, so it isn't changed: ${document.errors[0]?.message ?? ""}`);
    if (!document.has("version")) document.set("version", 1);
    document.setIn(["connectors", id, "mode"], mode);
    const issues = schemaIssues("connectors", document.toJS());
    if (issues.length > 0) throw new ConfigRequestError("conflict", `${file} wouldn't match its schema: ${issues.map((issue) => `${issue.path || "file"} ${issue.message}`).join("; ")}`);
    writeAtomic(file, document.toString());
  }

  /** The current conflicts with their three-way diffs. Runs a sync pass first. */
  async conflicts(): Promise<readonly ConflictView[]> {
    const snapshot = await this.compile();
    return snapshot.conflicts.map((conflict) => conflictView(conflict, this.#base));
  }

  /** Resolve a Two-way sync conflict by its id: the chosen content goes to both sides. */
  resolve(id: string, choice: ConflictChoice): Promise<ConfigSnapshot> {
    if (this.#options.safety && !this.#options.safety.canMutate()) return Promise.reject(new ConfigRequestError("conflict", "Workspace configuration must be trusted before resolving connector writes."));
    return this.#exclusive(async () => {
      const before = await this.#compile();
      const conflict = before.conflicts.find((candidate) => candidate.id === id);
      if (!conflict) throw new ConfigRequestError("not_found", `No sync conflict ${id}; it may have been resolved already`);
      if (conflict.readOnly) throw new ConfigRequestError("conflict", conflict.readOnly);
      resolveConflict({ conflict, choice, root: this.workspace, mermaideRoot: this.roots.workspace, base: this.#base });
      this.#options.log?.("resolved a sync conflict", { id, take: choice.take });
      return this.#compile();
    });
  }

  /** Recompile when a `.mermaide` folder or an active connector's folders change. Needs the `watch` option. */
  startWatching(): void {
    if (!this.#options.watch || this.#watching) return;
    this.#watching = true;
    if (this.#last) this.#rewatch(this.#last);
    else void this.compile().catch(() => undefined);
  }

  close(): void {
    this.#watching = false;
    if (this.#debounce) clearTimeout(this.#debounce);
    for (const watcher of this.#watchers.values()) watcher.subscription.dispose();
    this.#watchers.clear();
  }

  #rewatch(snapshot: ConfigSnapshot): void {
    const watch = this.#options.watch;
    if (!watch || !this.#watching) return;
    const wanted = new Map<string, Connector | undefined>(snapshot.roots.filter(root => root.present).map(root => [root.path, undefined]));
    // `~/.mermaide/data` (sessions, telemetry, logs) changes all the time and isn't config.
    const mermaideRoots = new Set(wanted.keys());
    for (const state of snapshot.connectors) {
      if (!state.loaded) continue;
      const connector = this.connectors.find((candidate) => candidate.id === state.id);
      for (const dir of connector?.watchPaths?.(state.root) ?? []) {
        // Shared directories must retain all subscribers' changes.
        wanted.set(dir, wanted.has(dir) ? undefined : connector);
      }
    }
    for (const [dir, watcher] of this.#watchers) {
      if (wanted.has(dir) && wanted.get(dir) === watcher.connector) continue;
      watcher.subscription.dispose();
      this.#watchers.delete(dir);
    }
    for (const [dir, connector] of wanted) {
      if (this.#watchers.has(dir)) continue;
      try {
        const subscription = watch(dir, events => {
          if (!events?.length || events.some(event => connector?.watchesChange?.(dir, event.path) !== false)) this.#changed();
        }, { ignore: mermaideRoots.has(dir) ? ["data"] : [] });
        this.#watchers.set(dir, { subscription, connector });
      } catch (error) {
        this.#options.log?.("a config folder can't be watched; it's read again on the next config request", { dir, err: error });
      }
    }
  }

  #changed(): void {
    if (this.#debounce) clearTimeout(this.#debounce);
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined;
      void this.compile().catch((error: unknown) => this.#options.log?.("the config didn't recompile after a change", { err: error }));
    }, this.#options.watchDebounceMs ?? 150);
    this.#debounce.unref?.();
  }

  async #compile(deferUnapproved = false): Promise<ConfigSnapshot> {
    // The user's folder is the workspace's own `.mermaide` when the workspace is the home folder: it's loaded once, as the workspace's.
    const sameFolder = this.roots.user === this.roots.workspace;
    const loadRoots = () => {
      // Safety approvals bind bytes: fresh reads avoid same-mtime cache bypasses, and first
      // review never rewrites old config through an automatic migration.
      const cache = this.#options.safety ? new FileCache({ migrate: false }) : this.#cache;
      return {
        workspace: loadMermaideRoot({ root: this.roots.workspace, scope: "workspace", workspace: this.workspace, cache, ...(this.#options.readAccess ? { readAccess: this.#options.readAccess } : {}) }),
        user: sameFolder ? undefined : loadMermaideRoot({ root: this.roots.user, scope: "user", workspace: this.workspace, cache, ...(this.#options.readAccess ? { readAccess: this.#options.readAccess } : {}) }),
      };
    };
    let { workspace, user } = loadRoots();
    // A second load (after imports or syncs) finds the files the first one migrated already current.
    const migrations: ConfigMigration[] = [...workspace.migrations, ...(user?.migrations ?? [])];
    let settings = connectorSettings({ workspace: workspace.connectors, user: user?.connectors });
    // Import once set in connectors.yaml by hand runs here, then the connector is off.
    const pendingImports = this.connectors.filter((connector) => settings.modes[connector.id] === "import" && connector.mirror && connector.modes.includes("import"));
    for (const connector of pendingImports.filter(() => !this.#options.safety || this.#options.safety.canMutate())) {
      try {
        await this.#import(connector);
      } catch (error) {
        this.#options.log?.("a connector import failed", { connector: connector.id, err: error });
      }
    }
    // Sync passes write into `.mermaide`, so the roots are loaded again after them.
    const syncProblems: SourceLoad[] = [];
    const conflicts: SyncConflict[] = [];
    const synced = new Map<ConnectorId, ReadonlySet<string>>();
    for (const connector of this.connectors) {
      if (this.#options.safety && !this.#options.safety.canMutate()) continue;
      if (settings.modes[connector.id] !== "sync" || !connector.mirror || !connector.modes.includes("sync")) continue;
      if (!(await connector.detect(this.workspace, "workspace").catch(() => false))) continue;
      try {
        const plan = connector.mirror(this.workspace);
        const outcome = syncFiles({ connector: connector.id, root: this.workspace, mermaideRoot: this.roots.workspace, plan, base: this.#base });
        conflicts.push(...outcome.conflicts);
        const problems = outcome.conflicts.filter((conflict) => conflict.readOnly).map((conflict) => ({ file: conflict.readOnlyFile ?? conflict.mermaidePath, path: "", message: conflict.readOnly!, scope: "workspace" as const, connector: connector.id }));
        if (problems.length > 0) syncProblems.push({ scope: "workspace", origin: connector.id, items: [], unmapped: [], permissions: [], problems });
        synced.set(connector.id, syncedToolFiles(connector.mirror(this.workspace)));
        if (outcome.toMermaide.length + outcome.toTool.length + outcome.deleted.length > 0) this.#options.log?.("two-way sync copied changes", { connector: connector.id, toMermaide: outcome.toMermaide.length, toTool: outcome.toTool.length, deleted: outcome.deleted.length, conflicts: outcome.conflicts.length });
      } catch (error) {
        const message = `two-way sync for ${connector.id} failed: ${error instanceof Error ? error.message : String(error)}`;
        syncProblems.push({ scope: "workspace", origin: connector.id, items: [], unmapped: [], permissions: [], problems: [{ file: this.roots.workspace, path: "", message, scope: "workspace", connector: connector.id }] });
      }
    }
    if (pendingImports.length > 0 || synced.size > 0) {
      ({ workspace, user } = loadRoots());
      migrations.push(...workspace.migrations, ...(user?.migrations ?? []));
      settings = connectorSettings({ workspace: workspace.connectors, user: user?.connectors });
    }
    const sources: SourceLoad[] = [
      { ...workspace, origin: "mermaide", unmapped: [] },
      ...(user ? [{ ...user, origin: "mermaide" as const, unmapped: [] }] : []),
      ...syncProblems,
      ...(this.#options.additionalSources?.() ?? []),
    ];
    const states: ConnectorState[] = [];
    for (const connector of this.connectors) {
      for (const { scope, root } of this.#connectorRoots()) {
        const setMode = settings.modes[connector.id];
        let detected = false;
        try {
          detected = await connector.detect(root, scope);
        } catch (error) {
          this.#options.log?.("a connector couldn't check for its files", { connector: connector.id, scope, root, err: error });
        }
        const mode: ConnectorMode = setMode ?? (detected ? "read" : "off");
        const active: ConnectorMode = !detected || mode === "off" ? "off" : mode === "sync" && scope === "workspace" && synced.has(connector.id) ? "sync" : "read";
        const loaded = active !== "off";
        states.push({ id: connector.id, scope, root, detected, mode, active, loaded });
        if (!loaded) continue;
        try {
          const load = await connector.load(root, scope);
          const mirrored = active === "sync" ? synced.get(connector.id) : undefined;
          sources.push(acceptConnectorLoad({ connector: connector.id, scope, load: mirrored ? { ...load, items: load.items.filter((item) => !isMirrored(item, mirrored)) } : load }));
        } catch (error) {
          const message = `the ${connector.id} connector failed to load: ${error instanceof Error ? error.message : String(error)}`;
          sources.push({ scope, origin: connector.id, items: [], unmapped: [], permissions: [], problems: [{ file: root, path: "", message, scope, connector: connector.id }] });
        }
      }
    }
    const admitted = this.#options.safety ? await this.#options.safety.filterSources(sources, { deferUnapproved }) : sources;
    const compiled = compileConfig({ sources: admitted, priority: settings.priority });
    const snapshot: ConfigSnapshot = {
      ...compiled,
      roots: [{ scope: "workspace", path: workspace.root, present: workspace.present }, ...(user ? [{ scope: "user" as const, path: user.root, present: user.present }] : [])],
      connectors: states,
      priority: settings.priority,
      files: [...workspace.files, ...(user?.files ?? [])],
      migrations,
      conflicts: conflicts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      exclusionFiles: connectorExclusionFiles(settings),
      compiledAt: new Date().toISOString(),
    };
    this.#report(snapshot);
    this.#last = snapshot;
    this.#rewatch(snapshot);
    return snapshot;
  }

  /** Log problems that are new since the last compile, and tell listeners when the permission layers changed. */
  #report(snapshot: ConfigSnapshot): void {
    // A migration that couldn't be saved is found again by every compile; it's logged once.
    const migratedBefore = new Set((this.#last?.migrations ?? []).map((migration) => JSON.stringify(migration)));
    for (const migration of snapshot.migrations) {
      if (migratedBefore.has(JSON.stringify(migration))) continue;
      this.#options.log?.(migration.written ? "migrated a config file to the current schema version" : "a config file was migrated in memory only", { file: migration.file, from: migration.from, to: migration.to, backup: migration.backup, changes: migration.changes });
    }
    const before = new Set((this.#last?.problems ?? []).map((problem) => JSON.stringify(problem)));
    for (const problem of snapshot.problems) {
      if (!before.has(JSON.stringify(problem))) this.#options.log?.("a config file has a problem", { file: problem.file, path: problem.path, line: problem.line, connector: problem.connector, message: problem.message });
    }
    const key = JSON.stringify(snapshot.permissionLayers);
    const changed = this.#permissionsKey !== undefined && key !== this.#permissionsKey;
    this.#permissionsKey = key;
    if (changed) for (const listener of this.#listeners) listener(snapshot.permissionLayers);
    for (const listener of this.#compiledListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.#options.log?.("a config listener failed", { err: error });
      }
    }
  }
}

/** Whether a connector item is one of the files Two-way sync mirrors (a spec or skill folder with mirrored files counts). */
function isMirrored(item: ConfigItem, mirrored: ReadonlySet<string>): boolean {
  if (mirrored.has(item.source.path)) return true;
  if (item.kind !== "spec") return false;
  const prefix = item.source.path + path.sep;
  for (const file of mirrored) if (file.startsWith(prefix)) return true;
  return false;
}

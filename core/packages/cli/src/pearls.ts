import { mkdirSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { parsePearlBundle, pearlNamespaceConflict, splitFrontMatter, type ConfigItem, type ConfigService, type PearlBundle, type SafetyGate } from "@mermaide/config";
import { pearlSuggestions, type ContributedSection, type PearlCapability, type PearlsHost, type PearlUse, type ToolContext } from "@mermaide/engine";
import type { McpManager } from "@mermaide/mcp";
import { canonicalPath, type LayerInput } from "@mermaide/policy";

type Manager = Pick<McpManager, "apply" | "tools" | "status" | "permissionLayers" | "close" | "onChange">;
export interface PearlManagerContext {
  readonly entry: PearlCapability; readonly item: ConfigItem; readonly bundle: PearlBundle; readonly root: string; readonly dataRoot: string;
  /** Fresh whole-tree and mode admission; call again after any asynchronous launch work. */
  current(): boolean;
}
export interface PearlRuntimeOptions {
  readonly workspace: string; readonly config: Pick<ConfigService, "last">; readonly gate: SafetyGate;
  readonly createManager: (input: PearlManagerContext) => Manager;
  readonly readAccess: (file: string) => { readonly allowed: boolean };
  readonly redact: (text: string) => string;
  readonly resolveSteering?: (text: string, file: string, context: ToolContext) => string;
  readonly changed?: () => void;
}
interface Loaded extends PearlManagerContext {}
interface Binding { readonly entry: PearlCapability; readonly manager: Manager; pending: Promise<void>; readonly stop: () => void }
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Private session bindings. Only metadata and the generic pearls interface reach the base catalog. */
export class PearlRuntime implements PearlsHost {
  readonly #options: PearlRuntimeOptions;
  readonly #bindings = new Map<string, Binding>();
  #closed = false;
  constructor(options: PearlRuntimeOptions) { this.#options = options; }
  #load(): Loaded[] {
    const gate = this.#options.gate;
    return (this.#options.config.last?.effective ?? []).filter(item => item.kind === "pearl").flatMap(item => {
      try {
        const snapshot = gate.approvedSnapshot(item); if (!snapshot || !this.#options.readAccess(item.source.path).allowed) return [];
        if (gate.installations().some(installed => installed.kind === "pearl" && installed.targetRoot === snapshot.root && installed.activation.mode === "disabled")) return [];
        const name = item.id.slice("pearl:".length); if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) return [];
        const capability = `pearl.${name}`;
        const dataRoot = path.join(path.dirname(path.dirname(snapshot.root)), "data/pearls", name);
        const files = Object.fromEntries(Object.entries(snapshot.files).map(([file, version]) => {
          if (!this.#options.readAccess(path.join(snapshot.root, file)).allowed) throw new Error("Excluded Pearl resource.");
          const bytes = gate.base.get(version.sha256); if (!bytes) throw new Error("Approved Pearl content is unavailable."); return [file, bytes];
        }));
        const bundle = parsePearlBundle(files, { root: snapshot.root, dataRoot, workspace: this.#options.workspace });
        const revision = createHash("sha256").update(JSON.stringify({ scope: item.scope, root: snapshot.root, files: Object.entries(snapshot.files).sort(([a], [b]) => a.localeCompare(b)) })).digest("hex");
        const entry: PearlCapability = { name, description: this.#options.redact(bundle.description), revision, capability: `pearl.${name}`, keywords: bundle.keywords.map(word => this.#options.redact(word)), servers: bundle.servers.map(server => server.name), steering: bundle.steering.map(resource => ({ name: resource.name, path: path.join(snapshot.root, resource.path) })), skills: bundle.skills.map(resource => ({ name: resource.name, path: path.join(snapshot.root, resource.path) })) };
        return [{ item, root: snapshot.root, dataRoot, bundle, entry, current: () => this.list().some(current => current.name === name && current.revision === revision) && this.#namespaceConflict(entry) === undefined }];
      } catch { return []; }
    });
  }
  list(): PearlCapability[] { return this.#closed ? [] : this.#load().map(loaded => loaded.entry); }
  #current(entry: PearlCapability): Loaded {
    const loaded = !this.#closed && this.#load().find(loaded => loaded.entry.name === entry.name && loaded.entry.revision === entry.revision);
    if (!loaded) throw new Error("The Pearl changed, has a capability namespace collision, is excluded, or awaits review."); return loaded;
  }
  #namespaceConflict(entry: PearlCapability): string | undefined {
    const loaded = this.#load();
    const namespaces = loaded.map(current => ({ name: current.entry.name, servers: current.bundle.servers.filter(server => server.config.disabled !== true).map(server => server.name) }));
    const selected = namespaces.find(namespace => namespace.name === entry.name);
    return selected ? pearlNamespaceConflict(selected, namespaces, (this.#options.config.last?.mcpServers ?? []).map(server => server.name)) : "The Pearl source is unavailable.";
  }
  #assertMcp(entry: PearlCapability): void { const reason = this.#namespaceConflict(entry); if (reason) throw new Error(reason); }
  #servers(loaded: Loaded) { return loaded.bundle.servers.map(server => ({ name: `${loaded.entry.capability}.${server.name}`, scope: loaded.item.scope, source: loaded.item.source, overridden: [], ...(server.cwd ? { cwd: server.cwd } : {}), literalConfig: server.literalConfig, config: { ...server.config, ...(typeof server.config.command === "string" ? { sandbox: true } : {}) } })); }
  async activate(entry: PearlCapability, context: ToolContext): Promise<unknown> {
    const loaded = this.#current(entry);
    if (context.signal.aborted) throw new Error("Pearl activation was cancelled.");
    this.#assertMcp(entry);
    const key = `${context.sessionId}\0${entry.name}`;
    let binding = this.#bindings.get(key);
    if (binding && binding.entry.revision !== entry.revision) { this.#bindings.delete(key); binding.stop(); await binding.manager.close(); binding = undefined; }
    if (!binding) {
      if (this.#bindings.size >= 32) throw new Error("The active Pearl session limit is reached. End an unused session first.");
      if (canonicalPath(loaded.dataRoot) !== loaded.dataRoot) throw new Error("Pearl data cannot escape through directory links.");
      mkdirSync(loaded.dataRoot, { recursive: true, mode: 0o700 });
      if (!lstatSync(loaded.dataRoot).isDirectory() || lstatSync(loaded.dataRoot).isSymbolicLink()) throw new Error("Pearl data must be an owned directory.");
      const manager = this.#options.createManager(loaded), stop = manager.onChange(() => this.#options.changed?.());
      const pending = Promise.resolve().then(() => { this.#current(entry); this.#assertMcp(entry); return manager.apply(this.#servers(loaded)); });
      binding = { entry, manager, pending, stop }; this.#bindings.set(key, binding);
    } else {
      const manager = binding.manager;
      binding.pending = binding.pending.then(() => {
        this.#current(entry); this.#assertMcp(entry);
        if (manager.status().some(server => server.state.kind === "failed")) return manager.apply(this.#servers(loaded), { retryFailed: true });
      });
    }
    const owned = binding;
    const abort = () => { if (this.#bindings.get(key) === owned) { this.#bindings.delete(key); owned.stop(); void owned.manager.close(); this.#options.changed?.(); } };
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      await owned.pending; this.#current(entry); this.#assertMcp(entry);
      if (context.signal.aborted || this.#bindings.get(key) !== owned) throw new Error("Pearl activation was cancelled or superseded.");
      const names = new Map(loaded.bundle.servers.map(server => [`${entry.capability}.${server.name}`, server.name]));
      return { name: entry.name, revision: entry.revision, servers: owned.manager.status().map(server => ({ name: names.get(server.name), state: server.state.kind, ...(server.state.kind === "failed" ? { error: this.#options.redact(server.state.error) } : {}) })), tools: owned.manager.tools().map(tool => ({ server: names.get(tool.mcpServer ?? ""), name: tool.name.slice(`mcp:${tool.mcpServer}.`.length), description: this.#options.redact(tool.description), inputSchema: tool.inputSchema })) };
    } catch (error) { abort(); throw error; }
    finally { context.signal.removeEventListener("abort", abort); }
  }
  async use(entry: PearlCapability, input: PearlUse, context: ToolContext) {
    this.#current(entry); this.#assertMcp(entry);
    const binding = this.#bindings.get(`${context.sessionId}\0${entry.name}`);
    if (!binding || binding.entry.revision !== entry.revision) throw new Error("Activate this Pearl in the current session before using its tools.");
    await binding.pending; this.#current(entry); this.#assertMcp(entry);
    const server = `${entry.capability}.${input.server}`;
    const tool = binding.manager.tools().find(tool => tool.mcpServer === server && tool.name === `mcp:${server}.${input.tool}`);
    if (!tool || context.signal.aborted) throw new Error("This Pearl tool is unavailable or the call was cancelled.");
    return tool.run(input.arguments, context);
  }
  async read(entry: PearlCapability, kind: "steering" | "skill", name: string, context: ToolContext) {
    const loaded = this.#current(entry), resources = (kind === "steering" ? loaded.bundle.steering : loaded.bundle.skills).filter(resource => resource.name === name);
    if (resources.length !== 1 || context.signal.aborted) throw new Error("This Pearl resource is unavailable or ambiguous.");
    const resource = resources[0]!, file = path.join(loaded.root, resource.path);
    if (!this.#options.readAccess(file).allowed) throw new Error("The Pearl resource is excluded by read policy.");
    const bytes = this.#options.gate.approvedFile(loaded.item, resource.path); if (!bytes) throw new Error("The approved Pearl resource is unavailable.");
    const body = resource.body ?? splitFrontMatter(bytes.toString("utf8")).body;
    const text = kind === "steering" && this.#options.resolveSteering ? this.#options.resolveSteering(body, file, context) : body;
    return { output: `<${kind} name="${escape(name)}" pearl="${escape(entry.name)}">\n${this.#options.redact(text)}\n</${kind}>`, sourcePath: file };
  }
  suggestions(input: { readonly prompt: string; readonly tools: ReadonlySet<string> }): { sections: ContributedSection[] } {
    const entries = input.tools.has("pearls") ? pearlSuggestions(this.list(), input.prompt) : [];
    return { sections: entries.length ? [{ id: "pearl-index", slot: "pearl-index", label: "Relevant Pearls", stable: false, text: `<pearl_index>\nRelevant reviewed bundles are available through pearls. List them for their current revisions; activation is explicit and does not grant permissions.\n${entries.map(entry => `- ${escape(entry.name)}: ${escape(entry.description)}`).join("\n")}\n</pearl_index>` }] : [] };
  }
  permissionLayers(): readonly LayerInput[] { return [...this.#bindings.values()].filter(binding => this.#namespaceConflict(binding.entry) === undefined).flatMap(binding => binding.manager.permissionLayers()); }
  async reconcile(): Promise<void> {
    const entries = new Map(this.list().filter(entry => this.#namespaceConflict(entry) === undefined).map(entry => [entry.name, entry.revision]));
    for (const [key, binding] of this.#bindings) if (entries.get(binding.entry.name) !== binding.entry.revision) { this.#bindings.delete(key); binding.stop(); await binding.manager.close(); }
    this.#options.changed?.();
  }
  async closeSession(sessionId: string): Promise<void> {
    for (const [key, binding] of this.#bindings) if (key.startsWith(`${sessionId}\0`)) { this.#bindings.delete(key); binding.stop(); await binding.manager.close(); }
    this.#options.changed?.();
  }
  async close(): Promise<void> { this.#closed = true; for (const binding of this.#bindings.values()) { binding.stop(); await binding.manager.close(); } this.#bindings.clear(); this.#options.changed?.(); }
}

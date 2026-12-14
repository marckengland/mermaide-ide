import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ConfigItem, type ConfigService, type SafetyGate, type SourceLoad } from "@mermaide/config";
import { privateDirectory } from "../plugins/package.ts";
import { type PluginRuntime } from "../plugins/runtime.ts";
import { readRegistryFile } from "../registry/files.ts";
import { sha256 } from "../packages/signatures.ts";
import type { VerifiedPackage } from "../packages/format.ts";
import { packageContributions, type ManagedContributions } from "./contributions.ts";
import type { MarketplaceRuntime } from "./service.ts";

interface Active { directory: string; items: ConfigItem[]; contributions: ManagedContributions; check(): void; plugin: string | undefined }
export interface MarketplaceActivationOptions { readonly root: string; readonly workspace: string; readonly dataRoot: string; readonly config: ConfigService; readonly gate: SafetyGate; readonly plugins?: PluginRuntime; readonly marketplace?: { registry: string; key: string }; readonly admitted?: (id: string) => boolean; }
/** Installs keep original signed files separate from host-derived registration metadata. */
export class MarketplaceActivation implements MarketplaceRuntime {
  readonly #active = new Map<string, Active>();
  readonly #managedPlugins = new Set<string>();
  readonly #errors = new Map<string, string>();
  readonly options: MarketplaceActivationOptions;
  constructor(options: MarketplaceActivationOptions) { this.options = options; privateDirectory(options.root); }
  status(id: string) { return { active: this.#active.has(id), reason: this.#errors.get(id) ?? null }; }
  admitsPlugin(id: string): boolean { const key = "package:" + id; return !this.#managedPlugins.has(id) || this.#active.has(key) && this.options.admitted?.(key) !== false; }
  sources(): SourceLoad[] {
    const result: SourceLoad[] = [];
    for (const [id, active] of this.#active) {
      try { if (this.options.admitted?.(id) === false) throw Error("Package admission withdrawn."); active.check(); result.push({ scope: "user", origin: "mermaide", items: active.items, permissions: [], unmapped: [], problems: [] }); }
      catch { this.#active.delete(id); this.#errors.set(id, "Managed package files changed or are unavailable."); if (active.plugin) void this.options.plugins?.unload(active.plugin).catch(() => { this.#errors.set(id, "The changed package could not finish stopping."); }); this.options.gate.withdraw(active.items); }
    }
    return result;
  }
  templates() { this.sources(); return [...this.#active.values()].flatMap(value => value.contributions.templates); }
  themes() { this.sources(); return [...this.#active.entries()].flatMap(([id, value]) => value.contributions.themes.map(theme => ({ id, ...theme }))); }
  async enable(id: string, pkg: VerifiedPackage, bytes: Buffer): Promise<void> {
    if (!this.options.gate.canMutate()) throw Error("Workspace trust is required for package activation.");
    await this.disable(id);
    const directory = mkdtempSync(join(this.options.root, "installed-"));
    const contributions = packageContributions(pkg, directory, this.options.workspace, join(this.options.dataRoot, sha256(id).slice(0, 24)));
    const files = new Map(pkg.files.map(file => ["original/" + file.path, file.bytes]));
    for (const [name, bytes] of contributions.generated) files.set(name, bytes);
    let plugin: string | undefined;
    try {
      for (const [name, bytes] of files) { const file = join(directory, name); mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, bytes, { flag: "wx", mode: 0o400 }); }
      const check = () => {
        const found: string[] = [];
        const walk = (relative: string) => { const path = join(directory, relative); if (lstatSync(path).isSymbolicLink()) throw Error("Managed package links are refused."); for (const item of readdirSync(path, { withFileTypes: true })) { const child = relative ? relative + "/" + item.name : item.name; if (item.isDirectory()) walk(child); else if (item.isFile() && files.has(child) && sha256(readRegistryFile(directory, child, 32 * 1024 * 1024)) === sha256(files.get(child)!)) found.push(child); else throw Error("Managed package content changed."); } };
        walk(""); if (found.length !== files.size) throw Error("Managed package files are missing.");
      };
      check();
      for (const item of contributions.items.filter(item => !item.pearl)) {
        const snapshot = this.options.gate.snapshot(item), bytes = Object.fromEntries(Object.entries(snapshot.files).map(([name, file]) => { const data = this.options.gate.base.get(file.sha256); if (!data) throw Error("Package snapshot is unavailable."); return [name, data]; }));
        const scan = await this.options.gate.scan(bytes);
        if (!scan.complete || scan.findings.some(item => item.severity === "block")) throw Error("Managed package configuration failed local inspection.");
        this.options.gate.adopt(item, snapshot, scan, "Approved Marketplace package " + id + " at " + pkg.contentDigest);
      }
      if (["plugin", "connector", "model-provider"].includes(pkg.manifest.type)) {
        if (!this.options.plugins || !this.options.marketplace) throw Error("The plugin runtime or its independent trust root is unavailable.");
        // Recheck both signatures at the runtime boundary; the verified index supplied the namespace key.
        plugin = `${pkg.manifest.publisher}/${pkg.manifest.name}`; this.#managedPlugins.add(plugin);
        const approved = this.options.plugins.review(bytes, { publisher: { namespace: pkg.manifest.publisher, key: pkg.publisherKey }, marketplace: this.options.marketplace });
        await this.options.plugins.load(approved.id, approved.digest);
      }
      if (!this.options.gate.canMutate() || this.options.admitted?.(id) === false) throw Error("Package admission changed during activation.");
      this.#active.set(id, { directory, items: contributions.items, contributions, check, plugin }); this.#errors.delete(id);
      await this.options.config.compile();
    } catch (error) { this.#active.delete(id); try { this.options.gate.withdraw(contributions.items); } finally { if (plugin) await this.options.plugins?.unload(plugin); rmSync(directory, { recursive: true, force: true }); } throw error; }
  }
  async disable(id: string): Promise<void> {
    const active = this.#active.get(id); if (!active) return;
    this.#active.delete(id);
    const stopped = active.plugin ? this.options.plugins?.unload(active.plugin) : undefined;
    try { this.options.gate.withdraw(active.items); } finally { await stopped; }
    await this.options.config.compile();
    try { active.check(); rmSync(active.directory, { recursive: true, force: true }); } catch { /* Modified cached files remain inert and are preserved for investigation. */ }
  }
}

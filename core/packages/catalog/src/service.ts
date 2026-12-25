import type { KeyObject } from "node:crypto";
import type { Egress } from "@mermaide/egress";
import { Catalog, diffPrices, readLayer, type PriceChange } from "./catalog.ts";
import { FEED_INTERVAL_MS, readCachedFeed, refreshFeed, type FeedResult } from "./feed.ts";
import { mergeRoleSettings, RoleSettings, readPresets, writeUserRoles, type Preset, type Roles } from "./roles.ts";
import { routingConfiguration, writeUserRouting } from "./routing-settings.ts";
import { verifyExistingWindowsPrivateFile } from "../../storage/src/windows-privacy.ts";

export interface CatalogServiceOptions {
  /** catalog.json bundled with this build. */
  readonly bundledPath: string | undefined;
  /** `~/.mermaide/models.yaml`. */
  readonly userPath: string;
  /** presets.json bundled with this build (built from catalog/presets). */
  readonly presetsPath?: string | undefined;
  readonly feed: { readonly url: string; readonly trustedKeys: readonly KeyObject[]; readonly cacheDir: string };
  readonly egress: Egress;
  /** Called with the price differences each time a new feed is applied (the price-watch job). */
  readonly onPriceChanges?: (changes: readonly PriceChange[]) => void;
  readonly onError?: (message: string) => void;
  readonly clock?: () => number;
  /** Return only the currently reviewed workspace routing fields, never provider overrides. */
  readonly workspaceSettings?: () => unknown;
}

export type RefreshOutcome = FeedResult & { readonly changes: readonly PriceChange[] };

/** Owns the Catalog for one Core: loads its layers, refreshes the feed daily, and reloads the user file. */
export class CatalogService {
  readonly catalog: Catalog;
  readonly #options: CatalogServiceOptions;
  #timer: NodeJS.Timeout | undefined;
  readonly #settingsProblems = new Set<string>();

  constructor(options: CatalogServiceOptions) {
    this.#options = options;
    const bundled = options.bundledPath ? readLayer(options.bundledPath) : undefined;
    const feed = readCachedFeed(options.feed);
    let user;
    try {
      if (process.platform === "win32") verifyExistingWindowsPrivateFile(options.userPath);
      user = readLayer(options.userPath, { onNotice: (message) => options.onError?.(message) });
    } catch (error) {
      // A broken user file shouldn't stop the Core; the bundled and feed prices still apply.
      options.onError?.(`Ignoring ${options.userPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.catalog = new Catalog({ ...(bundled ? { bundled } : {}), ...(feed ? { feed } : {}), ...(user ? { user } : {}) });
    this.#reportProblems();
    try {
      this.presets = readPresets(options.presetsPath);
    } catch (error) {
      options.onError?.(`Ignoring the role presets: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The shipped role presets (design: "Presets"). */
  readonly presets: readonly Preset[] = [];

  /** Effective user chains with currently reviewed workspace overrides. */
  roles(): Roles {
    return this.roleSettings().roles;
  }

  roleSettings(): RoleSettings { return this.roleConfiguration().settings; }

  roleConfiguration(): { readonly settings: RoleSettings; readonly userRoles: Roles; readonly sources: Record<string, "user" | "workspace"> } {
    let workspace: unknown;
    try { workspace = this.#options.workspaceSettings?.(); }
    catch { this.#options.onError?.("Workspace role settings are unavailable; using user settings."); }
    const values = [this.catalog.layer("user"), workspace].map((value, index) => {
      const source = index === 0 ? "user" : "workspace", valid = RoleSettings.safeParse(value ?? {});
      if (valid.success) { this.#settingsProblems.delete(source); return value; }
      if (!this.#settingsProblems.has(source)) this.#options.onError?.("Ignoring invalid " + source + " role settings.");
      this.#settingsProblems.add(source); return undefined;
    });
    const settings = mergeRoleSettings(values[0], values[1]), userRoles = RoleSettings.parse(values[0] ?? {}).roles, workspaceRoles = RoleSettings.parse(values[1] ?? {}).roles;
    return { settings, userRoles, sources: Object.fromEntries(Object.keys(settings.roles).map((role) => [role, Object.hasOwn(workspaceRoles, role) ? "workspace" : "user"])) };
  }

  /**
   * Replace the user's roles in models.yaml (everything else in the file is kept) and reload
   * it. Every model must be in the catalog, so a typo can't leave a role that never resolves.
   */
  setRoles(roles: Roles): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    const unknown = Object.entries(roles).flatMap(([role, chain]) => chain.filter((id) => !this.catalog.model(id)).map((id) => `${role}: ${id}`));
    if (unknown.length > 0) return { ok: false, message: `These models aren't in the catalog: ${unknown.join(", ")}` };
    try {
      writeUserRoles(this.#options.userPath, roles);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    return this.reloadUser();
  }

  routingConfig(): ReturnType<typeof routingConfiguration> { return routingConfiguration(this.#options.userPath, this.#options.workspaceSettings?.()); }
  setRouting(settings: unknown, revision: string | null): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    try { writeUserRouting(this.#options.userPath, settings, revision); return this.reloadUser(); }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : "Routing settings could not be saved." }; }
  }

  /** Report merged models whose cliffs would lower a rate (the higher rate is used). */
  #reportProblems(): void {
    for (const problem of this.catalog.problems()) this.#options.onError?.(`Catalog: ${problem}`);
  }

  /** Re-read `~/.mermaide/models.yaml` (after the user edits it). */
  reloadUser(): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    try {
      if (process.platform === "win32") verifyExistingWindowsPrivateFile(this.#options.userPath);
      this.catalog.replace("user", readLayer(this.#options.userPath, { onNotice: (message) => this.#options.onError?.(message) }));
      this.#reportProblems();
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async refresh(force = false): Promise<RefreshOutcome> {
    const result = await refreshFeed({ ...this.#options.feed, egress: this.#options.egress, force, ...(this.#options.clock ? { clock: this.#options.clock } : {}) });
    if (result.status !== "updated") {
      if (result.status === "failed") this.#options.onError?.(`Catalog feed: ${result.reason}`);
      return { ...result, changes: [] };
    }
    const before = this.catalog.layer("feed") ?? this.catalog.layer("bundled");
    const changes = diffPrices(before, result.layer);
    this.catalog.replace("feed", result.layer);
    this.#reportProblems();
    if (changes.length > 0) this.#options.onPriceChanges?.(changes);
    return { ...result, changes };
  }

  /** Refresh now if due, then check once a day. The timer never keeps the process alive. */
  start(): void {
    void this.refresh();
    this.#timer = setInterval(() => void this.refresh(), FEED_INTERVAL_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
  }
}

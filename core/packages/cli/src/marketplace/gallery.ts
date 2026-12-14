import { z } from "zod";
import semver from "semver";
import { MarketplaceId, MarketplaceItem, MarketplaceQuery, type MarketplaceItem as Item } from "@mermaide/protocol";
import { marketplaceBytes, type MarketplaceNetwork } from "./registry.ts";
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/), version = z.string().max(128).refine(value => semver.valid(value) !== null);
const Entry = z.object({ namespace: name, name, version, description: z.string().max(10000).optional(), verified: z.boolean().optional(), downloadCount: z.number().int().nonnegative().optional(), license: z.string().max(1000).optional() }).passthrough();
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Gallery metadata has no Mermaide signature or capability authority. */
export class MarketplaceGallery {
  readonly network: MarketplaceNetwork;
  readonly signal: AbortSignal;
  readonly editorVersion: string;
  constructor(network: MarketplaceNetwork, signal: AbortSignal, editorVersion: string) { this.network = network; this.signal = signal; this.editorVersion = editorVersion; }
  async #json(path: string): Promise<unknown> { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await marketplaceBytes(this.network, "https://open-vsx.org/api/" + path, 1048576, this.signal))); }
  #item(value: unknown): Item {
    const entry = Entry.parse(value);
    return MarketplaceItem.parse({ id: `editor:${entry.namespace}.${entry.name}`, source: "editor", kind: "extension", publisher: entry.namespace, name: entry.name, version: entry.version, description: entry.description ?? "", verified: entry.verified === true, verifiedDomain: null, installCount: entry.downloadCount ?? null, scan: "unavailable", license: entry.license ?? null, changelog: null, capabilities: null, compatible: false, versions: [entry.version], installed: null });
  }
  async search(input: MarketplaceQuery) {
    const query = MarketplaceQuery.parse(input);
    if (!["all", "extension", "installed"].includes(query.kind)) return { items: [], nextOffset: null };
    const response = z.object({ extensions: z.array(Entry).max(25), offset: z.number().int().nonnegative(), totalSize: z.number().int().nonnegative() }).passthrough().parse(await this.#json("-/search?" + new URLSearchParams({ query: query.query, size: "25", offset: String(query.offset) })));
    return { items: response.extensions.map(value => this.#item(value)), nextOffset: response.totalSize > query.offset + 25 ? query.offset + 25 : null };
  }
  async inspect(id: string, selected: string): Promise<Item> {
    MarketplaceId.parse(id); version.parse(selected); if (!id.startsWith("editor:")) throw Error("An editor identity is required.");
    const [namespace, extension] = id.slice(7).split(".");
    const publisher = await this.#json(namespace!);
    if (!object(publisher) || publisher.name !== namespace || publisher.verified !== true) throw Error("The editor namespace is not verified.");
    const raw = await this.#json(`${namespace}/${extension}/${selected}`), entry = Entry.parse(raw);
    if (entry.namespace !== namespace || entry.name !== extension || entry.version !== selected) throw Error("The gallery returned a different editor identity or version.");
    for (const [key, value] of Object.entries(entry)) {
      if (["dependencies", "bundledextensions", "extensiondependencies", "extensionpack"].includes(key.toLowerCase()) && (!Array.isArray(value) || value.length)) throw Error("Editor dependencies require separate review.");
      if (["hasdependencies", "hasextensiondependencies", "hasextensionpack", "hasbundledextensions"].includes(key.toLowerCase()) && value !== false) throw Error("Editor dependency metadata is ambiguous.");
    }
    const variants = entry.allTargetPlatformVersions;
    if (entry.targetPlatform !== "universal" || !object(entry.downloads) || Object.keys(entry.downloads).length !== 1 || typeof entry.downloads.universal !== "string" || !entry.downloads.universal || variants !== undefined && (!Array.isArray(variants) || !variants.length || variants.some(group => !object(group) || typeof group.version !== "string" || !Array.isArray(group.targetPlatforms) || !group.targetPlatforms.length || group.targetPlatforms.some(target => !object(target) || target.targetPlatform !== "universal")))) throw Error("Editor platform variants require separate review.");
    const range = object(entry.engines) && entry.engines.vscode;
    if (typeof range !== "string" || !semver.validRange(range) || !semver.valid(this.editorVersion) || !semver.satisfies(this.editorVersion, range)) throw Error("The editor extension is incompatible with this IDE.");
    const item = this.#item(entry); item.compatible = true;
    const changelog = object(entry.files) && entry.files.changelog;
    const prefix = `https://open-vsx.org/api/${namespace}/${extension}/${selected}/file/`;
    if (typeof changelog === "string" && changelog.startsWith(prefix)) {
      const url = new URL(changelog);
      if (!url.search && !url.hash && !url.username && !url.password && url.pathname.startsWith(new URL(prefix).pathname)) {
        try { item.changelog = new TextDecoder("utf-8", { fatal: true }).decode(await marketplaceBytes(this.network, url.href, 100000, this.signal)); } catch { /* Missing changelog stays explicitly unavailable. */ }
      }
    }
    this.signal.throwIfAborted(); if (this.network.localOnly) throw Error("Gallery access is disabled in local-only mode.");
    return item;
  }
}

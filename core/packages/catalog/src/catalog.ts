import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { cliffProblems, effectivePrice, type EffectivePrice } from "./pricing.ts";
import { CatalogLayer, type CatalogModel, type ProviderInfo } from "./schema.ts";
import { asCurrentVersion, newerVersionMessage, versionStatus } from "../../../../schemas/versions.mjs";

export type LayerName = "bundled" | "feed" | "user";

export interface ResolvedModel extends CatalogModel {
  readonly id: string;
  readonly provider: string;
  /** The highest layer that defined or changed this model. */
  readonly layer: LayerName;
}

export interface PriceChange {
  readonly model: string;
  readonly before: CatalogModel["price"];
  readonly after: CatalogModel["price"];
}

/**
 * Read a JSON or YAML layer file. Missing file → undefined; an invalid one throws with the reason.
 * Versions (R52.1): a file without one (a legacy models.yaml; the config compiler migrates it on
 * disk) is read as version 1. A file from a newer Mermaide is read as far as this build's schema
 * understands it, and `onNotice` hears that it's read-only.
 */
export function readLayer(path: string, options: { readonly onNotice?: (message: string) => void } = {}): CatalogLayer | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  let data: unknown = path.endsWith(".json") ? JSON.parse(text) : (parseYaml(text) ?? { version: 1 });
  const version = versionStatus("models", data);
  if (version.status === "older") data = asCurrentVersion("models", data);
  if (version.status === "newer") {
    data = asCurrentVersion("models", data);
    options.onNotice?.(`${path} ${newerVersionMessage("models", version.version)}`);
  }
  const parsed = CatalogLayer.safeParse(data);
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/** Later layers override earlier ones field by field; nested price, capabilities, and training merge too. */
function mergeModel(base: CatalogModel | undefined, overlay: CatalogModel): CatalogModel {
  if (!base) return overlay;
  return {
    ...base,
    ...overlay,
    ...(base.price || overlay.price ? { price: { ...base.price, ...overlay.price } as NonNullable<CatalogModel["price"]> } : {}),
    ...(base.capabilities || overlay.capabilities ? { capabilities: { ...base.capabilities, ...overlay.capabilities } } : {}),
  };
}

/**
 * The price set a call is priced with, as canonical JSON: base price, cliffs, and schedule.
 * Stored under `priceSnapshotId` so a call's cost can be recomputed exactly later; parse it
 * back with `PricingSnapshot`.
 */
export function snapshotPricing(model: Pick<CatalogModel, "price" | "cliffs" | "schedule">): string {
  return canonicalJson({ price: model.price ?? null, cliffs: model.cliffs ?? [], schedule: model.schedule ?? [] });
}

/** A stable id for a price set, stored with every priced call so its cost can be recomputed exactly. */
export function priceSnapshotId(modelId: string, model: CatalogModel): string {
  const canonical = canonicalJson({ model: modelId, price: model.price ?? null, cliffs: model.cliffs ?? [], schedule: model.schedule ?? [] });
  return `ps_${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
}

/** JSON with object keys sorted at every level, so equal values always serialize the same way. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Prices that differ between two layers (the price-watch job reports these). */
export function diffPrices(before: CatalogLayer | undefined, after: CatalogLayer): PriceChange[] {
  const changes: PriceChange[] = [];
  for (const [id, model] of Object.entries(after.models ?? {})) {
    const old = before?.models?.[id]?.price;
    if (JSON.stringify(old ?? null) !== JSON.stringify(model.price ?? null)) changes.push({ model: id, before: old, after: model.price });
  }
  return changes;
}

/**
 * The effective model catalog: the copy bundled with this release, then the signed feed, then
 * the user's `~/.mermaide/models.yaml` (design: "Catalog").
 */
export class Catalog {
  #layers: { readonly name: LayerName; readonly layer: CatalogLayer }[] = [];
  #models = new Map<string, ResolvedModel>();
  #providers = new Map<string, ProviderInfo>();
  #problems: readonly string[] = [];

  constructor(layers: { readonly bundled?: CatalogLayer; readonly feed?: CatalogLayer; readonly user?: CatalogLayer }) {
    this.#set(layers);
  }

  get layers(): readonly LayerName[] {
    return this.#layers.map((entry) => entry.name);
  }

  /** Replace one layer (for example after a feed refresh) and rebuild. */
  replace(name: LayerName, layer: CatalogLayer | undefined): void {
    const current = Object.fromEntries(this.#layers.map((entry) => [entry.name, entry.layer]));
    this.#set({ ...current, [name]: layer });
  }

  layer(name: LayerName): CatalogLayer | undefined {
    return this.#layers.find((entry) => entry.name === name)?.layer;
  }

  model(id: string): ResolvedModel | undefined {
    return this.#models.get(id);
  }

  models(): ResolvedModel[] {
    return [...this.#models.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  provider(id: string): ProviderInfo | undefined {
    return this.#providers.get(id);
  }

  providers(): { readonly id: string; readonly info: ProviderInfo }[] {
    return [...this.#providers.entries()].map(([id, info]) => ({ id, info })).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Rates for one request, or undefined for an unknown or unpriced model. */
  price(id: string, request: { readonly inputTokens: number; readonly at: Date }): (EffectivePrice & { readonly snapshotId: string; readonly snapshotPricing: string }) | undefined {
    const model = this.#models.get(id);
    if (!model) return undefined;
    const price = effectivePrice(model, request);
    return price ? { ...price, snapshotId: priceSnapshotId(id, model), snapshotPricing: snapshotPricing(model) } : undefined;
  }

  #set(layers: { readonly bundled?: CatalogLayer | undefined; readonly feed?: CatalogLayer | undefined; readonly user?: CatalogLayer | undefined }): void {
    const ordered: { readonly name: LayerName; readonly layer: CatalogLayer }[] = [];
    for (const name of ["bundled", "feed", "user"] as const) {
      const layer = layers[name];
      if (layer) ordered.push({ name, layer });
    }
    const models = new Map<string, ResolvedModel>();
    const providers = new Map<string, ProviderInfo>();
    for (const { name, layer } of ordered) {
      for (const [id, info] of Object.entries(layer.providers ?? {})) providers.set(id, { ...providers.get(id), ...info });
      for (const [id, model] of Object.entries(layer.models ?? {})) {
        const merged = mergeModel(models.get(id), model);
        models.set(id, { ...merged, id, provider: id.slice(0, id.indexOf("/")), layer: name });
      }
    }
    this.#layers = ordered;
    this.#models = models;
    this.#providers = providers;
    this.#problems = [...models.values()].flatMap((model) => cliffProblems(model).map((problem) => `${model.id} (${model.layer} layer): ${problem}; the higher rate is used`));
  }

  /** Models whose merged cliffs would lower a rate, for example after a price override in models.yaml. */
  problems(): readonly string[] {
    return this.#problems;
  }
}

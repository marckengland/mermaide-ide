import { localIdentity, type Catalog, type ProviderInfo } from "@mermaide/catalog";

export interface LocalFetchOptions { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly redirect: "manual"; readonly signal: AbortSignal; readonly purpose: `model:${string}` }
export type LocalFetch = (url: string | URL, options: LocalFetchOptions) => Promise<Response>;
export interface InstalledLocalModel { readonly name: string; readonly digest: string; readonly quantization: string; readonly weightBytes: number; readonly remote: boolean; readonly loaded?: { readonly id: string; readonly contextLength: number; readonly configuration: string } }
export interface LoadedLocalModel { readonly name: string; readonly digest: string; readonly sizeBytes: number; readonly vramBytes: number; readonly contextLength: number; readonly expiresAt: string }
export interface LocalRuntimeSnapshot { readonly id: string; readonly baseId: string; readonly name: "ollama" | "lmstudio"; readonly version: string | null; readonly models: readonly InstalledLocalModel[]; readonly running: readonly LoadedLocalModel[]; readonly configuration: string; readonly problem: "unreachable" | "unverified_runtime" | null }

interface LocalRuntimeOptions { readonly catalog: Catalog; readonly refresh?: () => void; readonly fetch: LocalFetch; readonly secret: (provider: string, info: ProviderInfo) => Promise<string | undefined> }
export class LocalRuntime {
  private readonly options: LocalRuntimeOptions;
  constructor(options: LocalRuntimeOptions) { this.options = options;}
  provider(id: string): { info: ProviderInfo; origin: string; sdk: "ollama" | "lmstudio"; identity: string } {
    this.options.refresh?.();
    const info = this.options.catalog.provider(id);
    if (!info || (info.sdk !== "ollama" && info.sdk !== "lmstudio")) throw new Error("Select a supported local catalog provider.");
    const address = new URL(info.api ?? (info.sdk === "ollama" ? "http://127.0.0.1:11434/v1" : "http://127.0.0.1:1234/v1"));
    if (!["http:", "https:"].includes(address.protocol) || !["127.0.0.1", "[::1]"].includes(address.hostname) || address.username || address.password || address.search || address.hash || !["/", "/v1", "/v1/"].includes(address.pathname)) throw new Error("Local measurement requires a literal loopback provider endpoint without credentials, redirects or proxy paths.");
    return { info, origin: address.origin, sdk: info.sdk, identity: localIdentity(info) };
  }
  async request(provider: string, configuration: string, path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    const current = this.provider(provider);
    if (current.identity !== configuration) throw new Error("Local provider configuration changed.");
    signal.throwIfAborted();
    const key = await this.options.secret(provider, current.info);
    signal.throwIfAborted();
    if (this.provider(provider).identity !== configuration) throw new Error("Local provider configuration changed.");
    const response = await this.options.fetch(current.origin + path, { method: body === undefined ? "GET" : "POST", headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(key ? { authorization: `Bearer ${key}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), purpose: `model:${provider}`, redirect: "manual", signal });
    if (!response.ok) { await response.body?.cancel(); throw new Error("Local runtime request failed."); }
    const reader = response.body?.getReader(); if (!reader) throw new Error("Missing local runtime response.");
    const abortRead = () => { void reader.cancel(signal.reason).catch(() => {}); };
    signal.addEventListener("abort", abortRead, { once: true }); if (signal.aborted) abortRead();
    const chunks: Uint8Array[] = []; let size = 0, complete = false;
    try {
      while (true) { signal.throwIfAborted(); const part = await reader.read(); if (part.done) { complete = true; break; } size += part.value.length; if (size > 2 * 1024 ** 2) throw new Error("Local runtime response exceeds the limit."); chunks.push(part.value); }
      signal.throwIfAborted();
      if (this.provider(provider).identity !== configuration) throw new Error("Local provider configuration changed.");
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { signal.removeEventListener("abort", abortRead); if (!complete) await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async inspect(provider: string, signal = AbortSignal.timeout(15000)): Promise<LocalRuntimeSnapshot> {
    const selected = this.provider(provider), request = (path: string, body?: unknown) => this.request(provider, selected.identity, path, body, signal);
    try {
      if (selected.sdk === "lmstudio") {
        const inventory = object(await request("/api/v1/models"));
        if (!Array.isArray(inventory.models) || inventory.models.length > 1000) throw new Error("Invalid local model inventory.");
        const models: InstalledLocalModel[] = [];
        for (const raw of inventory.models) {
          const value = object(raw), name = string(value.key), quantization = string(object(value.quantization).name), weightBytes = Number(value.size_bytes);
          if (value.type !== "llm" || !["gguf", "mlx"].includes(String(value.format)) || !name || !quantization || !Number.isSafeInteger(weightBytes) || weightBytes <= 0 || models.length >= 1000) continue;
          const instances = Array.isArray(value.loaded_instances) ? value.loaded_instances : [];
          const instance = instances.length === 1 ? object(instances[0]) : {}, config = object(instance.config), id = string(instance.id), contextLength = Number(config.context_length);
          models.push({ name, digest: localIdentity({ name, quantization, weightBytes, format: value.format, variant: value.selected_variant }), quantization, weightBytes, remote: Boolean(value.remote || value.remote_host || value.device_id), ...(id && Number.isSafeInteger(contextLength) && contextLength >= 256 ? { loaded: { id, contextLength, configuration: localIdentity(config) } } : {}) });
        }
        const baseId = localIdentity({ configuration: selected.identity, protocol: "lmstudio-v1", models });
        return { id: baseId, baseId, configuration: selected.identity, name: "lmstudio", version: null, models, running: [], problem: "unverified_runtime" };
      }
      const versionData = object(await request("/api/version")), version = string(versionData.version); if (!version) throw new Error("Runtime version unavailable.");
      const tags = object(await request("/api/tags")); if (!Array.isArray(tags.models) || tags.models.length > 1000) throw new Error("Invalid installed-model inventory.");
      const candidates = new Set(this.options.catalog.models().filter(model => model.provider === provider && model.localModel).map(model => model.id.slice(provider.length + 1)));
      const models: InstalledLocalModel[] = [], identities: unknown[] = [];
      for (const raw of tags.models) {
        const tag = object(raw), name = string(tag.name), digest = string(tag.digest), size = Number(tag.size);
        if (!name || !candidates.has(name) || !digest || !Number.isSafeInteger(size) || size <= 0 || models.length >= 32) continue;
        const show = object(await request("/api/show", { model: name })), quantization = string(object(show.details).quantization_level); if (!quantization) continue;
        models.push({ name, digest, quantization, weightBytes: size, remote: Boolean(show.remote_host || show.remote_model || tag.remote_host || tag.remote_model || name.endsWith(":cloud")) }); identities.push({ tag, show });
      }
      const loaded = object(await request("/api/ps")); if (!Array.isArray(loaded.models) || loaded.models.length > 1000) throw new Error("Invalid running-model inventory.");
      const running: LoadedLocalModel[] = [];
      for (const raw of loaded.models) {
        const value = object(raw), name = string(value.name) ?? string(value.model), digest = string(value.digest), expiresAt = string(value.expires_at), sizeBytes = Number(value.size), vramBytes = Number(value.size_vram), contextLength = Number(value.context_length);
        if (!name || !digest || !expiresAt || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now() || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || !Number.isSafeInteger(vramBytes) || vramBytes < 0 || vramBytes > sizeBytes || !Number.isSafeInteger(contextLength) || contextLength < 256) continue;
        running.push({ name, digest, sizeBytes, vramBytes, contextLength, expiresAt });
      }
      const baseId = localIdentity({ configuration: selected.identity, version, identities });
      return { id: localIdentity({ protocol: "mermaide-local-calibration-v1", baseId, running }), baseId, configuration: selected.identity, name: "ollama", version, models, running, problem: null };
    } catch {
      signal.throwIfAborted(); if (this.provider(provider).identity !== selected.identity) throw new Error("Local provider configuration changed.");
      const id = localIdentity({ configuration: selected.identity, unavailable: true });
      return { id, baseId: id, configuration: selected.identity, name: selected.sdk, version: null, models: [], running: [], problem: "unreachable" };
    }
  }
}
function object(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function string(value: unknown): string | undefined { return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined; }

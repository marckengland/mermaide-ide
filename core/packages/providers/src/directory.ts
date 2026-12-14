import type { Catalog, ProviderInfo } from "@mermaide/catalog";
import type { Egress } from "@mermaide/egress";
import type { Keychain, KeychainError } from "@mermaide/keychain";
import { err, ModelRef, ok, type Result } from "@mermaide/protocol";
import { azureBaseUrl, azureUrl, bedrockCredentials } from "./cloud.ts";
import { classifyProviderError } from "./errors.ts";

/**
 * Where a provider's credential comes from:
 * - `keychain`: `provider:<id>` in the OS keychain (what Settings writes),
 * - `env`: one of the provider's environment variables,
 * - `not_needed`: a local server (Ollama, LM Studio),
 * - `missing`: none of these; its models are skipped in role chains.
 */
export type CredentialSource = "keychain" | "env" | "not_needed" | "missing";

export interface ProviderEntry {
  readonly id: string;
  readonly name: string;
  readonly sdk: NonNullable<ProviderInfo["sdk"]>;
  readonly local: boolean;
  readonly docs: string | null;
  /** The keychain entry Settings stores the key under. */
  readonly secretName: string;
  readonly env: string[];
  readonly credential: CredentialSource;
  readonly models: number;
}

/** The outcome of checking a key by listing the provider's models (it costs nothing). */
export type ProviderCheck =
  | { readonly status: "ok"; readonly models: number; readonly sample: string[]; readonly catalogMatches: string[] }
  | { readonly status: "failed"; readonly reason: "no_key" | "unauthorized" | "unreachable" | "bad_response" | "unsupported"; readonly message: string };

export type DirectoryError = { readonly kind: "unknown_provider"; readonly message: string } | { readonly kind: "keychain"; readonly error: KeychainError };

/** Each SDK's model list: URL, auth headers, and where the ids are in the response. */
function listRequest(sdk: Exclude<ProviderEntry["sdk"], "amazon-bedrock">, base: string, key: string | undefined): { readonly url: string; readonly headers: Record<string, string>; readonly ids: (body: unknown) => string[] | undefined } {
  const prop = (value: unknown, name: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined);
  /** The string `field` of every item in `body[list]`, or undefined when that isn't a list. */
  const pick = (body: unknown, list: string, field: string): string[] | undefined => {
    const items = prop(body, list);
    if (!Array.isArray(items)) return undefined;
    return items.flatMap((item) => {
      const value = prop(item, field);
      return typeof value === "string" ? [value] : [];
    });
  };
  const root = base.replace(/\/$/, "");
  switch (sdk) {
    case "anthropic":
      return { url: `${root}/models?limit=1000`, headers: { ...(key ? { "x-api-key": key } : {}), "anthropic-version": "2023-06-01" }, ids: (body) => pick(body, "data", "id") };
    case "google":
      return { url: `${root}/models?pageSize=1000`, headers: key ? { "x-goog-api-key": key } : {}, ids: (body) => pick(body, "models", "name") };
    case "azure":
      return { url: azureUrl(root, "/models"), headers: key ? { "api-key": key } : {}, ids: (body) => pick(body, "data", "id") };
    case "openai":
    case "openai-compatible":
    case "openrouter":
    case "mistral":
    case "xai":
    case "deepseek":
    case "ollama":
    case "lmstudio":
      return { url: `${root}/models`, headers: key ? { authorization: `Bearer ${key}` } : {}, ids: (body) => pick(body, "data", "id") };
    default: {
      const _exhaustive: never = sdk;
      return _exhaustive;
    }
  }
}

/** Base URLs of the providers whose SDKs have a built-in default. */
const SDK_BASE_URLS: Readonly<Record<string, string>> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

async function diagnosticJson(response: Response, signal: AbortSignal | undefined, maxBytes: number): Promise<unknown> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 2 * 1024 * 1024) { await response.body?.cancel(); throw new Error("Invalid diagnostic response limit."); }
  if (!response.body) throw new Error("Missing model list.");
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted(); const item = await reader.read(); signal?.throwIfAborted();
      if (item.done) break; size += item.value.byteLength;
      if (size > maxBytes) throw new Error("Model list exceeds the diagnostic limit.");
      chunks.push(item.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { signal?.removeEventListener("abort", abort); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/**
 * The providers in the catalog, with where each one's credential comes from, and a key check
 * that lists the provider's models through Egress (design: "Onboarding and settings").
 */
export class ProviderDirectory {
  readonly #catalog: Catalog;
  readonly #keychain: Keychain;
  readonly #egress: Egress;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: { readonly catalog: Catalog; readonly keychain: Keychain; readonly egress: Egress; readonly env?: NodeJS.ProcessEnv }) {
    this.#catalog = options.catalog;
    this.#keychain = options.keychain;
    this.#egress = options.egress;
    this.#env = options.env ?? process.env;
  }

  async list(): Promise<Result<ProviderEntry[], DirectoryError>> {
    const names = await this.#keychain.names();
    if (!names.ok) return err({ kind: "keychain", error: names.error });
    const stored = new Set(names.value);
    const counts = new Map<string, number>();
    for (const model of this.#catalog.models()) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
    const entries = this.#catalog.providers().map(({ id, info }) => {
      const sdk = info.sdk ?? "openai-compatible";
      const local = info.local === true || sdk === "ollama" || sdk === "lmstudio";
      const env = [...(info.env ?? [])];
      const inEnv = sdk === "amazon-bedrock" ? envHasBedrock(this.#env) : env.some((name) => Boolean(this.#env[name]));
      const credential: CredentialSource = stored.has(`provider:${id}`) ? "keychain" : inEnv ? "env" : local ? "not_needed" : "missing";
      return { id, name: info.name ?? id, sdk, local, docs: info.docs ?? null, secretName: `provider:${id}`, env, credential, models: counts.get(id) ?? 0 };
    });
    return ok(entries.sort((a, b) => a.name.localeCompare(b.name)));
  }

  /** Check the stored key (or environment key) by listing the provider's models. */
  async check(providerId: string, diagnostic?: { readonly signal?: AbortSignal; readonly maxBytes: number }): Promise<Result<ProviderCheck, DirectoryError>> {
    const info = this.#catalog.provider(providerId);
    if (!info) return err({ kind: "unknown_provider", message: `${providerId} isn't a provider in the model catalog` });
    const sdk = info.sdk ?? "openai-compatible";
    const local = info.local === true || sdk === "ollama" || sdk === "lmstudio";
    // Listing Bedrock's models needs a SigV4-signed call to a second AWS service; the first model call checks the credentials instead.
    if (sdk === "amazon-bedrock") return ok({ status: "failed", reason: "unsupported", message: `${info.name ?? providerId} credentials can't be checked here yet; they're checked on the first model call.` });
    const stored = await this.#keychain.get(`provider:${providerId}`);
    if (!stored.ok) return err({ kind: "keychain", error: stored.error });
    const key = stored.value ?? (info.env ?? []).map((name) => this.#env[name]).find((value): value is string => Boolean(value));
    if (!key && !local) return ok({ status: "failed", reason: "no_key", message: `No key for ${info.name ?? providerId} yet.` });
    const base = sdk === "azure" ? azureBaseUrl(info.api, this.#env) : info.api ?? SDK_BASE_URLS[sdk] ?? SDK_BASE_URLS[providerId];
    if (!base) return ok({ status: "failed", reason: "bad_response", message: `The catalog has no API address for ${info.name ?? providerId}.` });
    const request = listRequest(sdk, base, key);
    let response: Response;
    try {
      diagnostic?.signal?.throwIfAborted();
      response = await this.#egress.fetch(request.url, { method: "GET", headers: request.headers, purpose: `model:${providerId}`, ...(diagnostic ? { redirect: "error", ...(diagnostic.signal ? { signal: diagnostic.signal } : {}) } : {}) });
    } catch (error) {
      return ok({ status: "failed", reason: "unreachable", message: classifyProviderError(error).message });
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return ok({ status: "failed", reason: "unauthorized", message: `${info.name ?? providerId} rejected the key (HTTP ${response.status}).` });
    }
    if (!response.ok) {
      await response.body?.cancel();
      return ok({ status: "failed", reason: "unreachable", message: `${info.name ?? providerId} answered HTTP ${response.status}.` });
    }
    let body: unknown;
    try {
      body = diagnostic ? await diagnosticJson(response, diagnostic.signal, diagnostic.maxBytes) : await response.json();
    } catch {
      return ok({ status: "failed", reason: "bad_response", message: `${info.name ?? providerId} didn't return a model list.` });
    }
    const ids = request.ids(body);
    if (!ids) return ok({ status: "failed", reason: "bad_response", message: `${info.name ?? providerId} didn't return a model list.` });
    const catalogMatches = new Set<string>();
    for (const id of ids) {
      const modelId = `${providerId}/${sdk === "google" ? id.replace(/^models\//, "") : id}`;
      if (!ModelRef.safeParse(modelId).success) continue;
      const model = this.#catalog.model(modelId);
      if (model && model.status !== "deprecated" && model.capabilities?.tools !== false) catalogMatches.add(modelId);
    }
    return ok({ status: "ok", models: ids.length, sample: ids.slice(0, 5), catalogMatches: [...catalogMatches].slice(0, 100) });
  }
}

/** Whether the environment holds usable Bedrock credentials (see cloud.ts). */
function envHasBedrock(env: NodeJS.ProcessEnv): boolean {
  const resolved = bedrockCredentials(undefined, env);
  return resolved.ok && resolved.auth !== undefined;
}

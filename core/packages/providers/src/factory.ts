import { createHash } from "node:crypto";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { Catalog, CatalogModel, ProviderInfo } from "@mermaide/catalog";
import type { Egress } from "@mermaide/egress";
import type { ModelRequest } from "@mermaide/engine";
import type { Keychain } from "@mermaide/keychain";
import { err, ok, type Result, type AccountIdentity } from "@mermaide/protocol";
import { CacheTtlPolicy } from "./cache-ttl.ts";
import { ProviderModelClient, type FinishInfo } from "./client.ts";
import { azureBaseUrl, bedrockBaseUrl, bedrockCredentials, type BedrockAuth } from "./cloud.ts";
import { applyHostRules, HOST_RULES, type HostRule } from "./host-rules.ts";
import type { PromptCache } from "./messages.ts";
import type { ProviderSdk } from "./quirks.ts";
import type { ToolInterpreter } from "./tool-shim.ts";
import { toUsageRecord, type UsageRecord } from "./usage.ts";

export type ProviderSetupError =
  | { readonly kind: "unknown_model"; readonly message: string }
  | { readonly kind: "no_credentials"; readonly message: string }
  | { readonly kind: "not_configured"; readonly message: string }
  | { readonly kind: "keychain"; readonly message: string }
  | { readonly kind: "unsupported"; readonly message: string };

/** Endpoints for providers the catalog lists without one. */
const DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

export interface UsageAdmission {
  readonly maxOutputTokens?: number;
  dispatched(): void;
  finish(record: UsageRecord, callId: string | null): void;
  close(): void;
}

export interface ProviderFactoryOptions {
  readonly catalog: Catalog;
  readonly plugins?: { has(providerId:string):boolean; identity?(providerId:string):string|undefined; model(providerId:string,modelId:string,request:ModelRequest,signal:AbortSignal):LanguageModelV4 };
  readonly keychain: Keychain;
  readonly egress: Egress;
  readonly env?: NodeJS.ProcessEnv;
  /** Every finished model call's usage, normalized (task 2.5). */
  readonly onUsage?: (record: UsageRecord) => unknown;
  readonly onHeaders?: (value: AccountIdentity & { model: string; observedAt: string; headers: Readonly<Record<string, string>> }) => unknown;
  readonly admit?: (input: { readonly model: string; readonly request: ModelRequest; readonly signal: AbortSignal }) => Promise<UsageAdmission | undefined>;
  readonly clock?: () => number;
  /** The tool shim's third stage (R12.9), for models with `toolShim`. None by default. */
  readonly toolInterpreter?: ToolInterpreter;
  /** Per-host request fixes for OpenAI-compatible endpoints (host-rules.ts); `HOST_RULES` by default. */
  readonly hostRules?: readonly HostRule[];
}

/** How one provider authenticates, resolved before any request. */
type Auth =
  | { readonly kind: "key"; readonly apiKey: string | undefined }
  | { readonly kind: "bedrock"; readonly auth: BedrockAuth }
  | { readonly kind: "azure"; readonly apiKey: string; readonly baseURL: string };

/**
 * Builds a ModelClient for a catalog model: finds its provider, reads the key from the OS
 * keychain (`provider:<id>`) or the provider's environment variables, and routes every
 * request through Egress, which logs it and applies the proxy and local-only rules.
 */
export class ProviderFactory {
  readonly #options: ProviderFactoryOptions;
  /** Anthropic cache TTL per session, shared by every client this factory makes. */
  readonly #ttl: CacheTtlPolicy;
  readonly #identities = new Map<string, { configuration: string; value: AccountIdentity }>();

  constructor(options: ProviderFactoryOptions) {
    this.#options = options;
    this.#ttl = new CacheTtlPolicy({ ...(options.clock ? { clock: options.clock } : {}) });
  }

  async client(modelId: string): Promise<Result<ProviderModelClient, ProviderSetupError>> {
    const model = this.#options.catalog.model(modelId);
    const providerId = modelId.slice(0, modelId.indexOf("/"));
    const provider = this.#options.catalog.provider(providerId);
    if (!model || !provider) return err({ kind: "unknown_model", message: `${modelId} isn't in the model catalog` });
    const sdk = provider.sdk ?? "openai-compatible";
    const upstreamId = modelId.slice(providerId.length + 1);
    const plugin = this.#options.plugins?.has(providerId) === true;
    if(providerId.startsWith("plugin_")&&!plugin)return err({kind:"unsupported",message:"The reviewed plugin provider is unavailable."});
    const auth = plugin ? ok({kind:"key" as const,apiKey:undefined}) : await this.#auth(providerId, provider, sdk);
    if (!auth.ok) { this.#identities.delete(modelId); return auth; }
    // Resolve only the selected SDK. Construct the model at dispatch so each
    // request still uses the current session's guarded egress and admission.
    let adapter: Adapter | undefined;
    if (!plugin) {
      try {
        adapter = await loadAdapter(sdk, auth.value, providerId, upstreamId, provider, this.#options.hostRules ?? HOST_RULES);
      } catch {
        this.#identities.delete(modelId);
        return err({ kind: "not_configured", message: "The provider adapter could not be loaded." });
      }
    }
    const pluginIdentity=this.#options.plugins?.identity?.(providerId);
    const providerIdentity = accountHash({ providerId, provider, auth: auth.value,...(pluginIdentity?{pluginIdentity}:{}) });
    const identity = { providerIdentity, modelIdentity: accountHash({ providerIdentity, modelId, model }) };
    this.#identities.set(modelId, { configuration: accountHash({ provider, model,...(pluginIdentity?{pluginIdentity}:{}) }), value: identity });
    const egress = this.#options.egress;
    const build = ({ sessionId, request, signal }: { readonly sessionId: string; readonly request:ModelRequest; readonly signal:AbortSignal }): LanguageModelV4 => {
      if (plugin) return this.#options.plugins!.model(providerId, upstreamId, request, signal);
      if (!adapter) throw new Error("The provider adapter is unavailable.");
      return adapter(egressFetch(egress, `model:${providerId}`, sessionId));
    };
    const cache = this.#cachePolicy(sdk, providerId, upstreamId);
    return ok(
      new ProviderModelClient({
        model: build,
        onHeaders: headers => this.#options.onHeaders?.({ model: modelId, ...identity, observedAt: new Date((this.#options.clock ?? Date.now)()).toISOString(), headers }),
        target: { sdk, providerId, modelId: upstreamId },
        ...(cache ? { cache } : {}),
        // Open models served over OpenAI-compatible APIs may inline their reasoning in <think> tags.
        thinkTags: sdk === "openai-compatible" || sdk === "ollama" || sdk === "lmstudio",
        toolShim: usesToolShim(model),
        ...(this.#options.toolInterpreter ? { toolInterpreter: this.#options.toolInterpreter } : {}),
        ...(model.maxOutput ? { maxOutputTokens: model.maxOutput } : {}),
        ...(model.capabilities?.reasoning ? { reasoningLevels: model.capabilities.reasoning } : {}),
        ...(model.capabilities?.vision === false ? { withoutImages: true } : {}),
        sdk,
        ...(this.#options.admit ? { prepare: async (request: ModelRequest, signal: AbortSignal) => {
          const admission = await this.#options.admit!({ model: modelId, request, signal });
          if (!admission) return undefined;
          return {
            ...(admission.maxOutputTokens === undefined ? {} : { maxOutputTokens: admission.maxOutputTokens }),
            dispatched: () => admission.dispatched(),
            finish: (finish: FinishInfo, receipt: unknown) => admission.finish(toUsageRecord({ model: modelId, request, finish, at: new Date((this.#options.clock ?? Date.now)()) }), typeof receipt === "string" ? receipt : null),
            close: () => admission.close(),
          };
        } } : {}),
        onFinish: (finish: FinishInfo, request) => this.#options.onUsage?.(toUsageRecord({ model: modelId, request, finish, at: new Date((this.#options.clock ?? Date.now)()) })),
      }),
    );
  }

  /** Only identities resolved for the current catalog configuration are eligible. */
  identity(modelId: string): AccountIdentity | undefined {
    const stored = this.#identities.get(modelId), provider = this.#options.catalog.provider(modelId.split("/")[0]!), model = this.#options.catalog.model(modelId);
    return stored && stored.configuration === accountHash({ provider, model,...(this.#options.plugins?.identity?.(modelId.split("/")[0]!)?{pluginIdentity:this.#options.plugins.identity(modelId.split("/")[0]!)}:{}) }) ? { ...stored.value } : undefined;
  }

  /** Internal transport inputs, never part of a public API response. */
  async account(providerId: string, credentialRef?: string): Promise<{ identity: string; baseURL: string; apiKey: string }> {
    const provider = this.#options.catalog.provider(providerId);
    if (!provider) throw new Error("Provider is not configured.");
    if (provider.sdk === "amazon-bedrock" || provider.sdk === "azure") throw new Error("This provider does not support billing-key authentication.");
    let apiKey: string | undefined;
    if (credentialRef) {
      if (!/^billing:[a-zA-Z0-9._-]{1,100}$/.test(credentialRef)) throw new Error("Invalid billing credential reference.");
      const stored = await this.#options.keychain.get(credentialRef);
      if (!stored.ok || !stored.value) throw new Error("The named billing credential is unavailable.");
      apiKey = stored.value;
    } else {
      const resolved = await this.#auth(providerId, provider, provider.sdk ?? "openai-compatible");
      if (!resolved.ok || resolved.value.kind !== "key") throw new Error("Provider credentials are unavailable or unsupported.");
      apiKey = resolved.value.apiKey;
    }
    if (!apiKey) throw new Error("A provider credential is required.");
    const baseURL = provider.api ?? DEFAULT_BASE_URLS[provider.sdk ?? ""] ?? DEFAULT_BASE_URLS[providerId];
    if (!baseURL) throw new Error("A provider API endpoint must be configured.");
    return { identity: accountHash({ providerId, provider, credentialRef, apiKey }), baseURL, apiKey };
  }

  /**
   * Anthropic breakpoints for Anthropic and Anthropic-compatible endpoints; the 1-hour TTL only
   * on Anthropic's own API, since compatible endpoints may reject the `ttl` field. Cache points
   * for Claude on Bedrock.
   */
  #cachePolicy(sdk: ProviderSdk, providerId: string, upstreamId: string): ((request: { readonly sessionId: string }) => PromptCache) | undefined {
    if (sdk === "anthropic") {
      if (providerId !== "anthropic") return () => ({ kind: "anthropic", ttl: "5m" });
      return (request) => ({ kind: "anthropic", ttl: this.#ttl.begin(request.sessionId) });
    }
    if (sdk === "amazon-bedrock" && upstreamId.includes("anthropic.")) return () => ({ kind: "bedrock" });
    return undefined;
  }

  async #auth(providerId: string, provider: ProviderInfo, sdk: ProviderSdk): Promise<Result<Auth, ProviderSetupError>> {
    const env = this.#options.env ?? process.env;
    const name = provider.name ?? providerId;
    if (sdk === "amazon-bedrock") {
      const stored = await this.#options.keychain.get(`provider:${providerId}`);
      if (!stored.ok && (stored.error.kind === "locked" || stored.error.kind === "unavailable")) return err({ kind: "keychain", message: stored.error.message });
      const resolved = bedrockCredentials(stored.ok ? stored.value : undefined, env);
      if (!resolved.ok) return err({ kind: "no_credentials", message: resolved.message });
      if (!resolved.auth) {
        return err({ kind: "no_credentials", message: `No AWS Bedrock credentials. Add them in Settings (stored as provider:${providerId}, JSON with region and apiKey, or region, accessKeyId, and secretAccessKey), or set AWS_REGION with AWS_BEARER_TOKEN_BEDROCK or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.` });
      }
      return ok({ kind: "bedrock", auth: resolved.auth });
    }
    const key = await this.#credential(providerId, provider);
    if (!key.ok) return key;
    if (sdk === "azure") {
      if (!key.value) return err({ kind: "no_credentials", message: `No API key for ${name}. Add one in Settings (stored as provider:${providerId}) or set AZURE_API_KEY.` });
      const baseURL = azureBaseUrl(provider.api, env);
      if (!baseURL) return err({ kind: "not_configured", message: `No Azure OpenAI resource. Set providers.${providerId}.api in ~/.mermaide/models.yaml (for example https://<resource>.openai.azure.com/openai) or AZURE_RESOURCE_NAME.` });
      return ok({ kind: "azure", apiKey: key.value, baseURL });
    }
    const local = provider.local === true || sdk === "ollama" || sdk === "lmstudio";
    if (key.value === undefined && !local) {
      const names = [`provider:${providerId}`, ...(provider.env ?? [])].join(" or ");
      return err({ kind: "no_credentials", message: `No API key for ${name}. Add one in Settings (stored as ${names}).` });
    }
    return ok({ kind: "key", apiKey: key.value });
  }

  async #credential(providerId: string, provider: Pick<ProviderInfo, "env">): Promise<Result<string | undefined, ProviderSetupError>> {
    const stored = await this.#options.keychain.get(`provider:${providerId}`);
    if (!stored.ok) {
      // Locked or missing keychain: say so, rather than silently reading a stale env key.
      if (stored.error.kind === "locked" || stored.error.kind === "unavailable") return err({ kind: "keychain", message: stored.error.message });
    } else if (stored.value) return ok(stored.value);
    const env = this.#options.env ?? process.env;
    for (const name of provider.env ?? []) if (env[name]) return ok(env[name]);
    return ok(undefined);
  }
}

/** The shim runs for models flagged `toolShim`, and for models the catalog says can't call tools. */
export function usesToolShim(model: CatalogModel): boolean {
  return model.capabilities?.toolShim ?? model.capabilities?.tools === false;
}

type Adapter = (fetch: typeof globalThis.fetch) => LanguageModelV4;

async function loadAdapter(sdk: ProviderSdk, credential: Auth, providerId: string, upstreamId: string, provider: ProviderInfo, hostRules: readonly HostRule[]): Promise<Adapter> {
  if (credential.kind === "bedrock") {
    const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock");
    const bedrock = credential.auth;
    // Explicit values only. An empty apiKey disables the SDK's ambient AWS token fallback.
    const settings = bedrock.kind === "api_key" ? { apiKey: bedrock.apiKey } : { apiKey: "", accessKeyId: bedrock.accessKeyId, secretAccessKey: bedrock.secretAccessKey, ...(bedrock.sessionToken ? { sessionToken: bedrock.sessionToken } : {}) };
    return fetch => createAmazonBedrock({ region: bedrock.region, baseURL: bedrockBaseUrl(bedrock, provider.api), ...settings, fetch })(upstreamId);
  }
  if (credential.kind === "azure") {
    const { createAzure } = await import("@ai-sdk/azure");
    return fetch => createAzure({ baseURL: credential.baseURL, apiKey: credential.apiKey, fetch }).responses(upstreamId);
  }
  const { apiKey } = credential;
  const key = apiKey ? { apiKey } : {};
  const api = provider.api ? { baseURL: provider.api } : {};
  switch (sdk) {
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      return fetch => createAnthropic({ ...key, ...api, fetch })(upstreamId);
    }
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      return fetch => createOpenAI({ ...key, ...api, fetch }).responses(upstreamId);
    }
    case "google": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      return fetch => createGoogleGenerativeAI({ ...key, ...api, fetch })(upstreamId);
    }
    case "openai-compatible":
    case "openrouter":
    case "ollama":
    case "lmstudio":
    case "deepseek":
    case "xai":
    case "mistral": {
      const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
      return fetch => {
        const baseURL = provider.api ?? DEFAULT_BASE_URLS[sdk] ?? DEFAULT_BASE_URLS[providerId];
        if (!baseURL) throw new Error(`${providerId} has no API base URL in the catalog`);
        // Per-host strip lists run on the finished Chat Completions body.
        return createOpenAICompatible({ name: providerId, baseURL, ...key, includeUsage: true, fetch, transformRequestBody: (body) => applyHostRules(body, baseURL, hostRules) }).chatModel(upstreamId);
      };
    }
    case "amazon-bedrock":
    case "azure":
      throw new Error(`${sdk} doesn't authenticate with a single key`);
    default: {
      const _exhaustive: never = sdk;
      return _exhaustive;
    }
  }
}

/** The AI SDK's `fetch`, sent through Egress with a purpose and session for the audit log. */
export function egressFetch(egress: Egress, purpose: `model:${string}`, sessionId: string): typeof globalThis.fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    let body: string | Uint8Array | undefined;
    const raw = init?.body ?? (input instanceof Request ? await input.arrayBuffer() : undefined);
    if (typeof raw === "string") body = raw;
    else if (raw instanceof Uint8Array) body = raw;
    else if (raw instanceof ArrayBuffer) body = new Uint8Array(raw);
    else if (raw !== undefined && raw !== null) body = new Uint8Array(await new Response(raw).arrayBuffer());
    const { body: _ignored, ...rest } = init ?? {};
    return egress.fetch(url, { ...rest, ...(input instanceof Request && !init?.method ? { method: input.method } : {}), ...(body === undefined ? {} : { body }), purpose, sessionId });
  };
}

function accountHash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

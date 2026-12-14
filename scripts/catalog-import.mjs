#!/usr/bin/env node
// Maintainer tool (task 2.3): import model entries from models.dev into catalog/models/*.yaml for
// review. It only writes files in this checkout; a maintainer reviews the diff and opens a PR.
// It never publishes anything. models.dev data is MIT-licensed (Copyright (c) 2025 models.dev).
//
// Usage: node scripts/catalog-import.mjs [--providers anthropic,openai,...] [--source <api.json path or URL>]
//
// Entries a maintainer has edited keep their edits: an existing model's fields win over the
// import, except the price, context window, and output limit, which are refreshed (that's the
// point of an import). Models that disappear upstream are marked deprecated, not deleted.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalogDir = join(root, "catalog", "models");

/** models.dev provider id → our provider id and adapter. */
export const PROVIDERS = {
  anthropic: { id: "anthropic", sdk: "anthropic" },
  openai: { id: "openai", sdk: "openai" },
  google: { id: "google", sdk: "google" },
  deepseek: { id: "deepseek", sdk: "openai-compatible" },
  moonshotai: { id: "moonshot", sdk: "openai-compatible" },
  zai: { id: "zai", sdk: "openai-compatible" },
  // xAI and Mistral speak the OpenAI Chat Completions API; one adapter instead of two more SDKs.
  xai: { id: "xai", sdk: "openai-compatible", api: "https://api.x.ai/v1" },
  mistral: { id: "mistral", sdk: "openai-compatible", api: "https://api.mistral.ai/v1" },
  alibaba: { id: "alibaba", sdk: "openai-compatible" },
  // MiniMax's endpoint speaks the Anthropic Messages API.
  minimax: { id: "minimax", sdk: "anthropic" },
  openrouter: { id: "openrouter", sdk: "openrouter" },
  lmstudio: { id: "lmstudio", sdk: "lmstudio", local: true },
  // Bedrock's Converse API. Credentials are a region plus an access key pair or a Bedrock API key
  // (see providers/src/bedrock.ts); Claude models on Bedrock use Anthropic-style cache pricing.
  "amazon-bedrock": { id: "amazon-bedrock", sdk: "amazon-bedrock", anthropicStyleCache: (modelId) => modelId.includes("anthropic.") },
  // Azure OpenAI only: the model id is the deployment name, and the resource comes from the
  // user's models.yaml (`providers.azure.api`) or AZURE_RESOURCE_NAME. The key is AZURE_API_KEY.
  // Other vendors' models on Azure AI Foundry speak other APIs, so they're left out.
  azure: { id: "azure", sdk: "azure", env: ["AZURE_API_KEY"], include: (modelId) => /^(gpt-|o\d)/.test(modelId) },
};

const REASONING = new Set(["low", "medium", "high", "xhigh", "max"]);
const round = (value) => (typeof value === "number" ? Math.round(value * 1e6) / 1e6 : undefined);
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/** Chat models only: text out, and not an embedding, image, audio, or realtime model. */
export function isChatModel(id, model) {
  if (/embedding|^tts|whisper|realtime|image|audio|moderation|dall-e|transcribe|search-preview/i.test(id)) return false;
  const output = model.modalities?.output ?? ["text"];
  return output.includes("text") && output.length === 1;
}

/** One models.dev model → our catalog entry. */
export function convertModel(model, { source, anthropicStyleCache }) {
  const cost = model.cost ?? {};
  const price =
    typeof cost.input === "number" && typeof cost.output === "number"
      ? defined({
          input: round(cost.input),
          output: round(cost.output),
          cacheRead: round(cost.cache_read),
          // models.dev lists one cache-write price. For Anthropic-style caching that's the 5-minute TTL.
          cacheWrite5m: anthropicStyleCache ? round(cost.cache_write) : undefined,
          reasoning: cost.reasoning !== undefined && cost.reasoning !== cost.output ? round(cost.reasoning) : undefined,
        })
      : undefined;
  const cliffs = [];
  if (cost.context_over_200k && typeof cost.context_over_200k.input === "number") {
    cliffs.push(defined({ aboveInputTokens: 200_000, scope: "request", input: round(cost.context_over_200k.input), output: round(cost.context_over_200k.output), cacheRead: round(cost.context_over_200k.cache_read) }));
  }
  for (const tier of cost.tiers ?? []) {
    if (tier.tier?.type === "context" && typeof tier.tier.size === "number" && typeof tier.input === "number") {
      cliffs.push(defined({ aboveInputTokens: tier.tier.size, scope: "request", input: round(tier.input), output: round(tier.output), cacheRead: round(tier.cache_read) }));
    }
  }
  cliffs.sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
  const efforts = (model.reasoning_options ?? []).flatMap((option) => (option.type === "effort" ? option.values ?? [] : [])).filter((value) => REASONING.has(value));
  const vision = (model.modalities?.input ?? []).includes("image") || model.attachment === true;
  return defined({
    displayName: model.name,
    contextWindow: Number.isInteger(model.limit?.context) && model.limit.context > 0 ? model.limit.context : undefined,
    maxOutput: Number.isInteger(model.limit?.output) && model.limit.output > 0 ? model.limit.output : undefined,
    price,
    cliffs: cliffs.length > 0 ? cliffs : undefined,
    capabilities: defined({
      tools: typeof model.tool_call === "boolean" ? model.tool_call : "unknown",
      vision,
      reasoning: efforts.length > 0 ? [...new Set(efforts)] : undefined,
    }),
    status: model.status === "beta" ? "preview" : model.status === "deprecated" ? "deprecated" : "active",
    released: typeof model.release_date === "string" && /^\d{4}-\d{2}(-\d{2})?$/.test(model.release_date) ? model.release_date : undefined,
    // Unknown until a maintainer reads the model's terms (R53.7). Never guessed.
    training: { status: "unknown" },
    source,
  });
}

/** Merge a fresh import into an existing file's models. */
export function mergeImport(existing, imported) {
  const merged = {};
  for (const [id, fresh] of Object.entries(imported)) {
    const old = existing[id];
    merged[id] = old ? defined({ ...fresh, ...old, price: fresh.price ?? old.price, cliffs: fresh.cliffs ?? old.cliffs, contextWindow: fresh.contextWindow ?? old.contextWindow, maxOutput: fresh.maxOutput ?? old.maxOutput, source: fresh.source }) : fresh;
  }
  for (const [id, old] of Object.entries(existing)) if (!(id in merged)) merged[id] = { ...old, status: "deprecated" };
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
}

async function main() {
  const { values } = parseArgs({ options: { providers: { type: "string" }, source: { type: "string", default: "https://models.dev/api.json" } } });
  const text = /^https?:/.test(values.source) ? await (await fetch(values.source, { signal: AbortSignal.timeout(60_000) })).text() : readFileSync(values.source, "utf8");
  const data = JSON.parse(text);
  const today = new Date().toISOString().slice(0, 10);
  // Gateways such as OpenRouter resell hundreds of upstream models; import them only on request.
  const wanted = values.providers ? values.providers.split(",") : Object.keys(PROVIDERS).filter((id) => id !== "openrouter");
  mkdirSync(catalogDir, { recursive: true });
  for (const upstreamId of wanted) {
    const mapping = PROVIDERS[upstreamId];
    const upstream = data[upstreamId];
    if (!mapping || !upstream) throw new Error(`Unknown provider ${upstreamId}`);
    const models = {};
    for (const [modelId, model] of Object.entries(upstream.models ?? {})) {
      // `~` ids are moving aliases ("latest"), not models a price can be pinned to.
      if (!isChatModel(modelId, model) || model.status === "deprecated" || modelId.includes("~")) continue;
      if (mapping.include && !mapping.include(modelId)) continue;
      const anthropicStyleCache = mapping.sdk === "anthropic" || (mapping.anthropicStyleCache?.(modelId) ?? false);
      models[`${mapping.id}/${modelId}`] = convertModel(model, { source: `models.dev@${today}`, anthropicStyleCache });
    }
    const file = join(catalogDir, `${mapping.id}.yaml`);
    const existing = existsSync(file) ? parseYaml(readFileSync(file, "utf8")) ?? {} : {};
    const provider = defined({
      name: upstream.name,
      api: mapping.api ?? (typeof upstream.api === "string" ? upstream.api : undefined),
      sdk: mapping.sdk,
      env: mapping.env ?? (Array.isArray(upstream.env) && upstream.env.length > 0 ? upstream.env : undefined),
      local: mapping.local,
      docs: typeof upstream.doc === "string" ? upstream.doc : undefined,
    });
    const document = { version: 1, providers: { [mapping.id]: { ...provider, ...(existing.providers?.[mapping.id] ?? {}) } }, models: mergeImport(existing.models ?? {}, models) };
    const header = `# ${upstream.name} models. Imported from models.dev (MIT) by scripts/catalog-import.mjs; reviewed and committed by Mermaide maintainers.\n# Hand edits win over later imports, except price, contextWindow, and maxOutput.\n`;
    writeFileSync(file, header + stringifyYaml(document, { lineWidth: 0 }));
    console.log(`${file}: ${Object.keys(document.models).length} models`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

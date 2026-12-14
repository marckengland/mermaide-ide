import { z } from "zod";

/** Mirrors schemas/v1/models.schema.json `$defs.model`. The catalog is parsed at every boundary. */
const rate = z.number().min(0);
const tri = z.union([z.boolean(), z.literal("unknown")]);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const Price = z
  .object({
    input: rate,
    output: rate,
    cacheRead: rate.optional(),
    cacheWrite5m: rate.optional(),
    cacheWrite1h: rate.optional(),
    reasoning: rate.optional(),
    currency: z.literal("USD").optional(),
    per: z.literal("1M").optional(),
  })
  .strict();
export type Price = z.infer<typeof Price>;

export const ScheduleWindow = z
  .object({
    tz: z.string().min(1).refine(isTimeZone, "an IANA time zone, for example Asia/Shanghai"),
    from: clock,
    to: clock,
    multiplier: z.number().positive(),
  })
  .strict();
export type ScheduleWindow = z.infer<typeof ScheduleWindow>;

export const Cliff = z
  .object({
    aboveInputTokens: z.number().int().positive(),
    scope: z.literal("request"),
    input: rate.optional(),
    output: rate.optional(),
    cacheRead: rate.optional(),
    inputMultiplier: rate.optional(),
    outputMultiplier: rate.optional(),
  })
  .strict();
export type Cliff = z.infer<typeof Cliff>;

/** A stored price set (see `snapshotPricing`): what a past call was priced with. */
export const PricingSnapshot = z
  .object({
    price: Price.nullable(),
    cliffs: z.array(Cliff),
    schedule: z.array(ScheduleWindow),
  })
  .strict();
export type PricingSnapshot = z.infer<typeof PricingSnapshot>;

export const Capabilities = z
  .object({
    tools: tri.optional(),
    parallelTools: tri.optional(),
    vision: tri.optional(),
    promptCaching: tri.optional(),
    reasoning: z.array(z.enum(["low", "medium", "high", "xhigh", "max"])).optional(),
    editFormat: z.enum(["tool", "search-replace", "udiff", "whole"]).optional(),
    toolShim: z.boolean().optional(),
  })
  .strict();

export const CatalogModel = z
  .object({
    displayName: z.string().optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutput: z.number().int().positive().optional(),
    price: Price.optional(),
    schedule: z.array(ScheduleWindow).optional(),
    cliffs: z.array(Cliff).optional(),
    capabilities: Capabilities.optional(),
    training: z.object({ status: z.enum(["allowed", "not_allowed", "unknown"]), termsUrl: z.string().url().optional() }).strict().optional(),
    localModel: z.object({ parametersBillions: z.number().positive().max(10000), quantizations: z.array(z.object({ name: z.string().min(1).max(80), weightBytes: z.number().int().positive().max(10 ** 15), kvBytesPerToken: z.number().int().positive().max(10 ** 9) }).strict()).min(1).max(32) }).strict().optional(),
    local: z.boolean().optional(),
    status: z.enum(["active", "preview", "deprecated"]).optional(),
    released: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/).optional(),
    source: z.string().min(1).optional(),
  })
  .strict();
export type CatalogModel = z.infer<typeof CatalogModel>;

export const ProviderInfo = z
  .object({
    name: z.string().min(1).optional(),
    api: z.string().url().optional(),
    sdk: z.enum(["anthropic", "openai", "google", "openai-compatible", "openrouter", "mistral", "xai", "deepseek", "ollama", "lmstudio", "amazon-bedrock", "azure"]).optional(),
    env: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).optional(),
    local: z.boolean().optional(),
    docs: z.string().url().optional(),
  })
  .strict();
export type ProviderInfo = z.infer<typeof ProviderInfo>;

export const ModelId = z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "provider/model");

/** A catalog layer: the published catalog.json, or a user's models.yaml (which may also hold roles). */
export const CatalogLayer = z
  .object({
    version: z.literal(1),
    generatedAt: z.string().optional(),
    providers: z.record(z.string(), ProviderInfo).optional(),
    models: z.record(ModelId, CatalogModel).optional(),
  })
  .passthrough();
export type CatalogLayer = z.infer<typeof CatalogLayer>;

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

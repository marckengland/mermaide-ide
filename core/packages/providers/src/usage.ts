import type { ModelRequest } from "@mermaide/engine";
import type { FinishInfo } from "./client.ts";

/**
 * One model call's token usage (R15.1), in the same terms for every provider:
 * - `input` is input not attributed to reported cache counters. With complete cache detail it
 *   is uncached input; without that detail it can include an unknown cached portion. The raw
 *   provider total is preserved by input + reported cacheRead + reported cacheWrite.
 * - `output` includes reasoning tokens; `reasoning` is the part of it spent reasoning.
 * A cache count the provider did not report is null, never zero. `incomplete` describes missing
 * input/output totals; pricing also checks missing separately billable cache categories.
 */
export interface UsageRecord {
  readonly at: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly step: number;
  readonly model: string;
  readonly provider: string;
  readonly input: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  /** Anthropic reports cache writes by TTL; other providers leave these null. */
  readonly cacheWrite5m: number | null;
  readonly cacheWrite1h: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly finishReason: string;
  readonly incomplete: boolean;
  /** From sending the request to the end of the response. */
  readonly latencyMs: number | null;
  /** What the provider said the call cost (OpenRouter's `usage.cost`), kept to cross-check ours. */
  readonly providerCostUsd: number | null;
  /** The provider's own usage object, kept for audits and later re-normalization. */
  readonly raw: unknown;
}

/** A token count as the provider reported it; anything but a nonnegative integer counts as not reported. */
const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** Anthropic's `cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens }`, when present. */
function cacheWriteByTtl(raw: unknown): { readonly fiveMinute: number | null; readonly oneHour: number | null } {
  if (typeof raw !== "object" || raw === null || !("cache_creation" in raw)) return { fiveMinute: null, oneHour: null };
  const creation = raw.cache_creation;
  if (typeof creation !== "object" || creation === null) return { fiveMinute: null, oneHour: null };
  return {
    fiveMinute: count("ephemeral_5m_input_tokens" in creation ? creation.ephemeral_5m_input_tokens : undefined),
    oneHour: count("ephemeral_1h_input_tokens" in creation ? creation.ephemeral_1h_input_tokens : undefined),
  };
}

/**
 * Read cache counters from known wire formats before SDK defaults can turn missing detail into
 * zero. Undefined means this raw shape is unknown, so its normalized counters remain authoritative.
 */
function reportedCacheTokens(raw: unknown): { readonly read: number | null; readonly write: number | null } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const field = (object: unknown, key: string): unknown => typeof object === "object" && object !== null && key in object ? (object as Record<string, unknown>)[key] : undefined;
  if ("prompt_tokens" in raw) return { read: count(field(field(raw, "prompt_tokens_details"), "cached_tokens")), write: null };
  if ("input_tokens" in raw) {
    const details = field(raw, "input_tokens_details");
    return {
      read: count("cache_read_input_tokens" in raw ? raw.cache_read_input_tokens : field(details, "cached_tokens")),
      write: count("cache_creation_input_tokens" in raw ? raw.cache_creation_input_tokens : field(details, "cache_write_tokens")),
    };
  }
  if ("promptTokenCount" in raw) return { read: count(field(raw, "cachedContentTokenCount")), write: null };
  if ("inputTokens" in raw) return { read: count(field(raw, "cacheReadInputTokens")), write: count(field(raw, "cacheWriteInputTokens")) };
  return undefined;
}

/** OpenRouter adds `cost` (USD) to the usage object. */
function reportedCost(raw: unknown): number | null {
  if (typeof raw !== "object" || raw === null || !("cost" in raw)) return null;
  return typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost >= 0 ? raw.cost : null;
}

export function toUsageRecord(options: { readonly model: string; readonly request: Pick<ModelRequest, "sessionId" | "turnId" | "step">; readonly finish: FinishInfo; readonly at: Date }): UsageRecord {
  const { usage } = options.finish;
  // SDKs default missing optional cache detail to zero. Keep the raw response's unknown counts;
  // pricing decides whether a category is billable, absent from the price, or free locally.
  const reported = reportedCacheTokens(usage.raw);
  const cacheRead = reported === undefined ? count(usage.inputTokens.cacheRead) : reported.read;
  const cacheWrite = reported === undefined ? count(usage.inputTokens.cacheWrite) : reported.write;
  const total = count(usage.inputTokens.total);
  const noCache = count(usage.inputTokens.noCache);
  // Some SDK paths only report the total; subtract the cache parts to get uncached input.
  const input = noCache ?? (total === null ? null : Math.max(0, total - (cacheRead ?? 0) - (cacheWrite ?? 0)));
  const output = count(usage.outputTokens.total) ?? (() => {
    const text = count(usage.outputTokens.text);
    const reasoning = count(usage.outputTokens.reasoning);
    return text === null ? null : text + (reasoning ?? 0);
  })();
  const ttl = cacheWriteByTtl(usage.raw);
  return {
    at: options.at.toISOString(),
    sessionId: options.request.sessionId,
    turnId: options.request.turnId,
    step: options.request.step,
    model: options.model,
    provider: options.model.slice(0, options.model.indexOf("/")),
    input,
    cacheRead,
    cacheWrite,
    cacheWrite5m: ttl.fiveMinute,
    cacheWrite1h: ttl.oneHour,
    output,
    reasoning: count(usage.outputTokens.reasoning),
    finishReason: options.finish.finishReason.raw ?? options.finish.finishReason.unified,
    incomplete: input === null || output === null,
    latencyMs: Number.isFinite(options.finish.latencyMs) && options.finish.latencyMs >= 0 ? Math.round(options.finish.latencyMs) : null,
    providerCostUsd: reportedCost(usage.raw),
    raw: usage.raw ?? null,
  };
}

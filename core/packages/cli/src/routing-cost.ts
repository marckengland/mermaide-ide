import { createHash } from "node:crypto";
import { effectivePrice, type CatalogModel } from "@mermaide/catalog";
import { estimateTokens, type AutoRoutingEstimate, type ModelRequest } from "@mermaide/engine";
import type { UsageRecord } from "@mermaide/providers";

interface PrefixSegment { readonly hash: string; readonly tokens: number }
export interface RoutingCacheEvidence {
  readonly sessionId: string; readonly model: string; readonly at: number; readonly lifetimeMs: number;
  readonly readableTokens: number; readonly segments: readonly PrefixSegment[];
}
const nonnegative = (value: number | null | undefined) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
function segments(request: ModelRequest): PrefixSegment[] {
  const parts = [JSON.stringify({ system: request.system ?? "", tools: request.tools }), JSON.stringify(request.systemTurn ?? ""), ...request.messages.map(message => JSON.stringify(message))];
  return parts.map(text => ({ hash: createHash("sha256").update(text).digest("hex"), tokens: estimateTokens(text) }));
}
export function rememberRoutingCache(request: ModelRequest, usage: Pick<UsageRecord, "model" | "cacheRead" | "cacheWrite" | "cacheWrite1h">, at: number): RoutingCacheEvidence {
  return { sessionId: request.sessionId, model: usage.model, at, lifetimeMs: usage.cacheRead === 0 && usage.cacheWrite !== null && usage.cacheWrite === usage.cacheWrite1h && nonnegative(usage.cacheWrite1h) > 0 ? 3_600_000 : 300_000, readableTokens: nonnegative(usage.cacheRead) + Math.max(nonnegative(usage.cacheWrite), nonnegative(usage.cacheWrite1h)), segments: segments(request) };
}
export function cacheReadEstimate(request: ModelRequest, model: string, evidence: RoutingCacheEvidence | undefined, at: number): number {
  if (!evidence || evidence.model !== model || evidence.sessionId !== request.sessionId || at < evidence.at || at - evidence.at >= evidence.lifetimeMs) return 0;
  let prefix = 0;
  for (const [index, segment] of segments(request).entries()) {
    if (segment.hash !== evidence.segments[index]?.hash) break;
    prefix += Math.min(segment.tokens, evidence.segments[index]!.tokens);
  }
  return Math.min(prefix, evidence.readableTokens);
}

export interface RoutingCostEstimate extends AutoRoutingEstimate {
  readonly expectedOutputTokens: number; readonly cacheReadTokens: number; readonly contextFits: boolean;
}
/** Conservative estimate, not provider billing: unknown cache writes use the highest declared input rate. */
export function routingCostEstimate(input: { readonly model: CatalogModel; readonly inputTokens: number; readonly expectedOutputTokens: number; readonly cachedInputTokens: number; readonly at: Date; readonly success?: number }): RoutingCostEstimate {
  const expectedOutputTokens = Math.min(nonnegative(input.expectedOutputTokens), input.model.maxOutput ?? 4096);
  const cacheReadTokens = Math.min(nonnegative(input.cachedInputTokens), nonnegative(input.inputTokens));
  const price = effectivePrice(input.model, { inputTokens: input.inputTokens, at: input.at });
  const base = { expectedOutputTokens, cacheReadTokens, success: input.success ?? 1, cliff: price?.cliff !== undefined, contextFits: input.model.contextWindow === undefined || input.inputTokens + expectedOutputTokens <= input.model.contextWindow };
  if (!price || price.rates.reasoning !== undefined || !Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0 || !Number.isSafeInteger(input.expectedOutputTokens) || input.expectedOutputTokens < 0) return { ...base, cost: null, coldCost: null };
  const rates = price.rates, coldInputRate = Math.max(rates.input, rates.cacheWrite5m ?? rates.input, rates.cacheWrite1h ?? rates.input);
  const coldCost = (input.inputTokens * coldInputRate + expectedOutputTokens * rates.output) / 1_000_000;
  const cost = ((input.inputTokens - cacheReadTokens) * coldInputRate + cacheReadTokens * (rates.cacheRead ?? coldInputRate) + expectedOutputTokens * rates.output) / 1_000_000;
  return { ...base, cost: Number.isFinite(cost) ? cost : null, coldCost: Number.isFinite(coldCost) ? coldCost : null };
}

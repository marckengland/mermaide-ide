import { effectivePrice, type Catalog } from "@mermaide/catalog";
import { estimateRequestTokens, type ModelRequest } from "@mermaide/engine";

export interface BudgetQuote {
  readonly projectedUsd: number | null;
  readonly reservedUsd: number | null;
  readonly expectedOutputTokens: number;
  readonly maxOutputTokens: number;
  readonly reason: string | null;
}

/** Estimates are forecasts; the larger admission bound is never reported as actual usage. */
export function quoteBudgetCall(input: { readonly catalog: Catalog; readonly model: string; readonly request: ModelRequest; readonly outputs: readonly (number | null)[]; readonly at: Date }): BudgetQuote {
  const model = input.catalog.model(input.model);
  const provider = input.catalog.provider(input.model.split("/")[0]!);
  const requested = input.request.maxOutputTokens;
  if (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 1)) throw new Error("The requested output bound must be a positive integer");
  const maxOutputTokens = Math.min(model?.maxOutput ?? 4096, model?.contextWindow ?? 4096, requested ?? Infinity);
  const recent = input.outputs.slice(-50);
  const known = recent.filter((value): value is number => value !== null && Number.isSafeInteger(value) && value >= 0).sort((a, b) => a - b);
  const expectedOutputTokens = known.length === recent.length && known.length > 0 ? Math.min(maxOutputTokens, known[Math.ceil(known.length * 0.9) - 1]!) : maxOutputTokens;
  const base = { expectedOutputTokens, maxOutputTokens };
  if ((model?.local ?? provider?.local) && !model?.price) return { ...base, projectedUsd: 0, reservedUsd: 0, reason: null };
  if (!model?.price) return { ...base, projectedUsd: null, reservedUsd: null, reason: "The catalog has no prices for this model." };
  if (!model.contextWindow) return { ...base, projectedUsd: null, reservedUsd: null, reason: "The catalog has no input bound for this model." };
  const estimatedInput = Math.min(model.contextWindow, estimateRequestTokens(input.request));
  const current = effectivePrice(model, { inputTokens: estimatedInput, at: input.at })!.rates;
  const projectedUsd = (estimatedInput * current.input + expectedOutputTokens * Math.max(current.output, current.reasoning ?? current.output)) / 1_000_000;
  // A call can finish after a discount ends. Bound it at the largest configured multiplier.
  const { schedule, ...withoutSchedule } = model;
  const multiplier = Math.max(1, ...(schedule ?? []).map(window => window.multiplier));
  const rates = effectivePrice(withoutSchedule, { inputTokens: model.contextWindow, at: input.at })!.rates;
  const inputRate = Math.max(rates.input, rates.cacheRead ?? rates.input, rates.cacheWrite5m ?? rates.input, rates.cacheWrite1h ?? rates.input);
  const outputRate = Math.max(rates.output, rates.reasoning ?? rates.output);
  const reservedUsd = (model.contextWindow * inputRate + maxOutputTokens * outputRate) * multiplier / 1_000_000;
  return { ...base, projectedUsd, reservedUsd, reason: null };
}

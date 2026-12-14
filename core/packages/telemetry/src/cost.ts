import { effectivePrice, PricingSnapshot, type CatalogModel, type Rates } from "@mermaide/catalog";

/**
 * One call's token counts, in the normalized meaning of `UsageRecord` (task 2.5): `input` is
 * input not attributed to reported cache counters (uncached when the split is known).
 * `output` includes `reasoning`. Null means the provider did not report it. A missing billable
 * cache count makes the cost incomplete; its numeric subtotal is not an exact uncached price.
 */
export interface TokenCounts {
  readonly input: number | null;
  readonly cacheRead: number | null;
  /** Every cache write, whatever its TTL. */
  readonly cacheWrite: number | null;
  /** The part of `cacheWrite` with each TTL, where the provider reports it (Anthropic). */
  readonly cacheWrite5m: number | null;
  readonly cacheWrite1h: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
}

/** The line items of a cost, in display order. Cache reads and writes are always their own items (R15.3). */
export const LINE_ITEM_KINDS = ["input", "cacheRead", "cacheWrite5m", "cacheWrite1h", "output", "reasoning"] as const;
export type LineItemKind = (typeof LINE_ITEM_KINDS)[number];

export interface LineItem {
  readonly kind: LineItemKind;
  /** The tokens billed at this rate; null when the provider didn't report them. */
  readonly tokens: number | null;
  /** USD per million tokens after the cliff and the time-of-day multiplier; null when the catalog has no rate. */
  readonly ratePerMillion: number | null;
  /** Null when a nonzero charge has a missing count/rate or an ambiguous token allocation. */
  readonly usd: number | null;
}

/**
 * - `catalog`: priced from the catalog's rates for this call.
 * - `local`: a local model (Ollama, LM Studio) with no price set; it costs nothing per token.
 * - `unpriced`: the catalog has no price for this model, so nothing can be computed.
 */
export type CostBasis = "catalog" | "local" | "unpriced";

export interface CostBreakdown {
  readonly basis: CostBasis;
  readonly items: readonly LineItem[];
  /**
   * The sum of the line items; null when the model is unpriced. When `complete` is false this
   * isn't exact and the UI marks it "incomplete" (nothing is estimated, R15.1).
   */
  readonly usd: number | null;
  readonly complete: boolean;
}

const PER_MILLION = 1_000_000;

export interface CacheWriteSplit {
  /** Tokens billed at the 5-minute rate: the reported 5-minute part plus any write without a TTL. */
  readonly fiveMinute: number | null;
  /** Tokens billed at the 1-hour rate; null when the provider gave no TTL breakdown. */
  readonly oneHour: number | null;
  /** The request's cache writes in total, from whichever of the total and the parts is larger. */
  readonly total: number | null;
  /** False when the parts and the total don't pin down the split, so the cost isn't exact. */
  readonly exact: boolean;
}

/**
 * Split cache writes by TTL. Without a breakdown, every write is billed at the 5-minute rate,
 * the default TTL wherever it's reported (Anthropic's `cache_creation_input_tokens`). With a
 * breakdown, a missing part is the total minus the other one. Writes the parts don't account
 * for are billed at the 5-minute rate and make the split inexact.
 */
export function splitCacheWrites(tokens: TokenCounts): CacheWriteSplit {
  const { cacheWrite: reported, cacheWrite5m: five, cacheWrite1h: one } = tokens;
  if (five === null && one === null) return { fiveMinute: reported, oneHour: null, total: reported, exact: true };
  const fiveMinute = five ?? (reported === null || one === null ? null : Math.max(0, reported - one));
  const oneHour = one ?? (reported === null || five === null ? null : Math.max(0, reported - five));
  const parts = (fiveMinute ?? 0) + (oneHour ?? 0);
  const total = Math.max(reported ?? 0, parts);
  const unaccounted = total - parts;
  // Exact only when both parts are known and agree with the reported total (if any).
  const exact = fiveMinute !== null && oneHour !== null && (reported === null || reported === parts);
  return { fiveMinute: fiveMinute === null && unaccounted === 0 ? null : (fiveMinute ?? 0) + unaccounted, oneHour, total, exact };
}

/**
 * The tokens a request sent as input, cached or not. Cliffs are chosen by this total. A cache
 * read the provider didn't report is inside `input` (see `toUsageRecord`), so it adds nothing.
 */
export function requestInputTokens(tokens: TokenCounts): number {
  return (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (splitCacheWrites(tokens).total ?? 0);
}

/**
 * The design's cost formula (R15.3) for rates already adjusted by the cliff and the time-of-day
 * multiplier:
 *
 *   input × input + cacheRead × cacheRead + cacheWrite5m × cacheWrite5m + cacheWrite1h × cacheWrite1h
 *   + output × output   (reasoning is billed as output unless the catalog gives it its own rate)
 *
 * Rates are USD per million tokens. The total is the sum of the line items.
 */
export function costFromRates(tokens: TokenCounts, rates: Rates | undefined, basis: CostBasis = rates ? "catalog" : "unpriced"): CostBreakdown {
  const writes = splitCacheWrites(tokens);
  const zero = basis === "local";
  // A local model's cost is exactly 0 whatever it reports; otherwise an inexact split is inexact.
  let complete = zero || (basis !== "unpriced" && writes.exact);

  // Reasoning is its own item when the catalog prices it separately. Without the provider's
  // reasoning count the split of output is unknown, and so is the cost.
  const separateReasoning = !zero && rates?.reasoning !== undefined;
  const unknownReadSplit = tokens.cacheRead === null && rates?.cacheRead !== undefined;
  const pricedWrites = rates?.cacheWrite5m !== undefined || rates?.cacheWrite1h !== undefined;
  const unknownWriteTotal = pricedWrites && tokens.cacheWrite === null && (tokens.cacheWrite5m === null || tokens.cacheWrite1h === null);
  // Unattributed input may include cheaper cache tokens. Its full input-price charge is not a lower bound.
  const inputTokens = !zero && (unknownReadSplit || unknownWriteTotal) ? null : tokens.input;
  // Keep diagnostic token allocations, but do not charge guessed TTL allocations as known cost.
  const unknownWriteSplit = !writes.exact || (writes.oneHour === null && rates?.cacheWrite1h !== undefined && writes.total !== 0);
  let outputTokens = tokens.output;
  let reasoningTokens: number | null = null;
  if (separateReasoning && tokens.output !== null) {
    if (tokens.reasoning === null) {
      if (tokens.output > 0) complete = false;
    } else {
      // A reasoning count above the output count is inconsistent; bill no more than was output.
      if (tokens.reasoning > tokens.output) complete = false;
      reasoningTokens = Math.min(tokens.reasoning, tokens.output);
      outputTokens = tokens.output - reasoningTokens;
    }
  }

  const item = (kind: LineItemKind, count: number | null, rate: number | undefined, required: boolean, chargeKnown = true): LineItem => {
    const ratePerMillion = zero ? 0 : (rate ?? null);
    // A local model costs nothing whatever it reports, and zero tokens cost nothing without a rate.
    const usd = zero || count === 0 ? 0 : !chargeKnown || count === null || ratePerMillion === null ? null : (count * ratePerMillion) / PER_MILLION;
    // A separately priced category needs a reported count. Unknown cache usage cannot be
    // priced exactly by treating its missing count as zero.
    if (usd === null && (required || count !== null)) complete = false;
    return { kind, tokens: count, ratePerMillion, usd };
  };
  const items: LineItem[] = [
    item("input", inputTokens, rates?.input, true),
    item("cacheRead", tokens.cacheRead, rates?.cacheRead, rates?.cacheRead !== undefined),
    item("cacheWrite5m", writes.fiveMinute, rates?.cacheWrite5m, rates?.cacheWrite5m !== undefined && writes.total !== 0, !unknownWriteSplit),
    item("cacheWrite1h", writes.oneHour, rates?.cacheWrite1h, rates?.cacheWrite1h !== undefined && writes.total !== 0, !unknownWriteSplit),
    item("output", outputTokens, rates?.output, true, !separateReasoning || tokens.reasoning !== null),
  ];
  if (separateReasoning && reasoningTokens !== null) items.push(item("reasoning", reasoningTokens, rates?.reasoning, true));
  let usd: number | null = null;
  if (basis !== "unpriced") for (const line of items) usd = (usd ?? 0) + (line.usd ?? 0);
  return { basis, items, usd, complete };
}

/**
 * The cost of one call to `model` at `at`: the base price, then the cliff for the request's
 * whole input (it reprices every token, not only those above it), then the time-of-day
 * multiplier. A local model without a price costs nothing.
 */
export function costFor(options: { readonly model: Pick<CatalogModel, "price" | "cliffs" | "schedule"> | undefined; readonly local: boolean; readonly tokens: TokenCounts; readonly at: Date }): CostBreakdown {
  const price = options.model ? effectivePrice(options.model, { inputTokens: requestInputTokens(options.tokens), at: options.at }) : undefined;
  if (price) return costFromRates(options.tokens, price.rates, "catalog");
  return costFromRates(options.tokens, undefined, options.local ? "local" : "unpriced");
}

/** Recompute a stored call's cost from the price snapshot it was priced with. */
export function costFromSnapshot(options: { readonly pricing: string; readonly local: boolean; readonly tokens: TokenCounts; readonly at: Date }): CostBreakdown {
  const snapshot = PricingSnapshot.parse(JSON.parse(options.pricing));
  const model = snapshot.price ? { price: snapshot.price, cliffs: snapshot.cliffs, schedule: snapshot.schedule } : undefined;
  return costFor({ model, local: options.local, tokens: options.tokens, at: options.at });
}

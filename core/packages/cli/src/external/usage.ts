import { z } from "zod";
import type { TokenCounts } from "@mermaide/telemetry";

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Tokens = z.object({ totalTokens: Count, inputTokens: Count, outputTokens: Count, thoughtTokens: Count.nullish(), cachedReadTokens: Count.nullish(), cachedWriteTokens: Count.nullish() });
const Cost = z.object({ amount: z.number().finite().nonnegative().max(1_000_000_000), currency: z.string().regex(/^[A-Z]{3}$/) });
type Counters = z.infer<typeof Tokens>;
export interface ExternalUsageReport {
  readonly tokens: TokenCounts;
  readonly providerCostUsd: number | null;
  readonly reported: boolean;
  readonly cumulativeCost?: { readonly amount: number; readonly currency: string };
  /** Whitelisted numeric counters and currency only, never protocol metadata. */
  readonly raw: unknown;
}

/** ACP counters and costs are cumulative within the remote session, including continuation prompts. */
export class ExternalUsage {
  #previous: Counters | undefined;
  #cost: z.infer<typeof Cost> | undefined;
  #pendingCost: z.infer<typeof Cost> | undefined;
  update(value: unknown): void {
    const parsed = z.object({ sessionUpdate: z.literal("usage_update"), cost: Cost }).safeParse(value);
    if (parsed.success) this.#pendingCost = parsed.data.cost;
  }
  finish(value: unknown): ExternalUsageReport {
    const parsed = Tokens.safeParse(value), current = parsed.success ? parsed.data : undefined, previous = this.#previous;
    const delta = (key: Exclude<keyof Counters, "totalTokens">): number | null => {
      const count = current?.[key]; if (count === undefined || count === null) return null;
      if (!previous) return count;
      const before = previous[key]; return before !== undefined && before !== null && count >= before ? count - before : null;
    };
    const input = delta("inputTokens"), cacheRead = delta("cachedReadTokens"), cacheWrite = delta("cachedWriteTokens");
    const tokens: TokenCounts = { input: input !== null && cacheRead !== null && cacheWrite !== null && input >= cacheRead + cacheWrite ? input - cacheRead - cacheWrite : null, output: delta("outputTokens"), reasoning: delta("thoughtTokens"), cacheRead, cacheWrite, cacheWrite5m: null, cacheWrite1h: null };
    const cost = this.#pendingCost, before = this.#cost;
    const providerCostUsd = cost?.currency === "USD" && (!before || before.currency === "USD" && cost.amount >= before.amount) ? cost.amount - (before?.amount ?? 0) : null;
    if (current) {
      const high = (key: keyof Counters) => {
        const now = current[key], before = previous?.[key];
        return typeof now === "number" && typeof before === "number" ? Math.max(now, before) : now ?? before ?? null;
      };
      this.#previous = { ...current, ...Object.fromEntries(Object.keys(current).map(key => [key, high(key as keyof Counters)])), ...(previous ? Object.fromEntries(Object.entries(previous).filter(([key]) => !(key in current))) : {}) };
    }
    if (cost && (!before || cost.currency === before.currency && cost.amount >= before.amount)) this.#cost = cost;
    this.#pendingCost = undefined;
    return { tokens, providerCostUsd, reported: current !== undefined || cost !== undefined, ...(cost ? { cumulativeCost: cost } : {}), raw: { ...(current ? { tokens: current } : {}), ...(cost ? { cost } : {}) } };
  }
}

export function externalUsageSummary(report: ExternalUsageReport): string {
  if (!report.reported) return "Usage not reported by agent; cost: not reported by agent.";
  if (report.providerCostUsd !== null) return `Usage reported by the agent; cost reported by the agent: $${report.providerCostUsd.toFixed(6)} USD.`;
  if (report.cumulativeCost) return `Usage reported by the agent; cumulative session cost reported by the agent: ${report.cumulativeCost.amount} ${report.cumulativeCost.currency}. This prompt's USD cost is unknown.`;
  return "Usage reported by the agent; cost: not reported by agent.";
}

import type { Catalog } from "@mermaide/catalog";
import { costFromRates, requestInputTokens, type TokenCounts } from "./cost.ts";
import type { LlmCall } from "./store.ts";

/** The parts of a provider `UsageRecord` (task 2.5) that telemetry records. */
export interface UsageInput extends TokenCounts {
  readonly at: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly step: number;
  readonly model: string;
  readonly provider: string;
  readonly finishReason: string;
  readonly incomplete: boolean;
  readonly latencyMs: number | null;
  readonly providerCostUsd: number | null;
  readonly raw: unknown;
}

/**
 * Price one finished call with the catalog in force now and build its telemetry row. The rates
 * are chosen for the call's finish time (the time-of-day window) and its whole input (the cliff).
 */
export function priceCall(options: {
  readonly catalog: Catalog;
  readonly usage: UsageInput;
  readonly workspaceHash: string | null;
  readonly role?: string | null;
  readonly source?: LlmCall["source"];
  readonly attribution?: Pick<LlmCall, "specId" | "taskId" | "agentRunId"> | undefined;
  readonly filesTouched?: readonly string[] | undefined;
}): LlmCall {
  const { catalog, usage } = options;
  const at = new Date(usage.at);
  const priced = catalog.price(usage.model, { inputTokens: requestInputTokens(usage), at });
  const local = catalog.model(usage.model)?.local ?? catalog.provider(usage.provider)?.local ?? false;
  const cost = priced ? costFromRates(usage, priced.rates, "catalog") : costFromRates(usage, undefined, local ? "local" : "unpriced");
  return {
    at,
    workspaceHash: options.workspaceHash,
    sessionId: usage.sessionId,
    turnId: usage.turnId,
    step: usage.step,
    agentRunId: options.attribution?.agentRunId ?? null,
    specId: options.attribution?.specId ?? null,
    taskId: options.attribution?.taskId ?? null,
    role: options.role ?? null,
    provider: usage.provider,
    model: usage.model,
    tokens: usage,
    usageComplete: !usage.incomplete,
    latencyMs: usage.latencyMs,
    cost,
    providerCostUsd: usage.providerCostUsd,
    priceSnapshot: priced ? { id: priced.snapshotId, pricing: priced.snapshotPricing } : null,
    source: options.source ?? "mermaide",
    finishReason: usage.finishReason,
    raw: usage.raw,
    filesTouched: options.filesTouched === undefined ? null : [...options.filesTouched],
  };
}

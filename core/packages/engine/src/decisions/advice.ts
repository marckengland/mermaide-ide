import type { DecisionContext, DecisionRequest, DecisionResult } from "./types.ts";

/** Consumer port: workspace ownership and live locality belong to the runtime binding. */
export type DecisionAdviceContext = Omit<DecisionContext, "workspaceHash" | "localOnly"> & { readonly localOnly?: boolean };
export type DecisionAdvisor = (request: DecisionRequest, context: DecisionAdviceContext) => Promise<DecisionResult>;

/**
 * Own post-turn/background advice without reviving or disposing the primary turn cache.
 * Close after applying the concrete effect; callers retain real session/turn/message IDs.
 * Each operation has one bounded cache lifetime and drains even an uncooperative advisor.
 */
export function createDecisionOperation(advisor: DecisionAdvisor, owner: AbortSignal): { readonly advise: DecisionAdvisor; close(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (owner.aborted) abort(); else owner.addEventListener("abort", abort, { once: true });
  return {
    advise: async (request, context) => {
      const signal = AbortSignal.any([controller.signal, context.signal]);
      const cancelled = (): DecisionResult => ({ id: null, point: request.point, mode: "on", prediction: null, effective: context.fallback, provenance: {}, reason: "cancelled", acted: false, latencyMs: 0, cached: false });
      if (signal.aborted) return cancelled();
      let onAbort!: () => void;
      try {
        return await Promise.race([
          advisor(request, { ...context, signal, cacheScope: controller.signal }),
          new Promise<DecisionResult>(resolve => { onAbort = () => resolve(cancelled()); signal.addEventListener("abort", onAbort, { once: true }); if (signal.aborted) onAbort(); }),
        ]);
      } finally { signal.removeEventListener("abort", onAbort); }
    },
    close: () => { owner.removeEventListener("abort", abort); abort(); },
  };
}

/** Sanitize intact strings and keys before a consumer serializes or excerpts structured state. */
export function redactDecisionSource(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(item => redactDecisionSource(item, redact));
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([key, item]) => [redact(key), redactDecisionSource(item, redact)] as const);
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("Redaction made object keys ambiguous");
    return Object.fromEntries(entries);
  }
  return value;
}

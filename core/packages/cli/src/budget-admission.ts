import { randomUUID } from "node:crypto";
import type { Catalog } from "@mermaide/catalog";
import { ProviderFailure, type ModelRequest } from "@mermaide/engine";
import type { UsageAdmission } from "@mermaide/providers";
import { priceCall, quoteBudgetCall, type BudgetAttempt, type BudgetStatus, type BudgetStore } from "@mermaide/telemetry";

export type BudgetDecision =
  | { readonly option: "stop" | "allow_once" | "cheaper" }
  | { readonly option: "raise"; readonly limitUsd: number };
export interface BudgetPause {
  readonly request: ModelRequest;
  readonly model: string;
  readonly limit: BudgetStatus;
  readonly limits: readonly BudgetStatus[];
  readonly projectedUsd: number | null;
  readonly reservedUsd: number | null;
  readonly reason: string | null;
}
export interface BudgetAdmissionOptions {
  readonly store: BudgetStore;
  /** Host-only limits for a non-interactive invocation, in addition to ordinary scopes. */
  readonly additionalLimits?: readonly string[];
  readonly catalog: () => Catalog;
  readonly context: (request: ModelRequest) => { readonly workspaceHash: string; readonly specId: string | null; readonly role: string; readonly parents?: readonly string[] };
  readonly pause: (context: BudgetPause, signal: AbortSignal) => Promise<BudgetDecision>;
  readonly warning?: (limit: BudgetStatus) => void;
  readonly cheaper?: (input: { readonly request: ModelRequest; readonly model: string }, signal: AbortSignal) => Promise<string | null>;
  readonly clock?: () => number;
}
const stopped = (message: string): ProviderFailure => new ProviderFailure({ class: "invalid_request", retryable: false, message: "Budget pause: " + message });
const signature = (catalog: Catalog, model: string) => JSON.stringify({ model: catalog.model(model), provider: catalog.provider(model.split("/")[0]!) });
const revisions = (limits: readonly BudgetStatus[]) => JSON.stringify(limits.map(limit => [limit.id, limit.revision, limit.period]));

/** One admission path for primary and auxiliary factory clients. No tool permission is granted here. */
export class BudgetAdmissionController {
  readonly options: BudgetAdmissionOptions;
  constructor(options: BudgetAdmissionOptions) { this.options = options; }

  async admit(input: { readonly model: string; readonly request: ModelRequest; readonly signal: AbortSignal }): Promise<UsageAdmission | undefined> {
    const { request, model, signal } = input;
    signal.throwIfAborted();
    const { parents, ...context } = this.options.context(request);
    const store = this.options.store;
    if (parents?.length) store.registerParents(context.workspaceHash, request.sessionId, parents);
    if (!store.applicable({ ...context, sessionId: request.sessionId }, this.options.additionalLimits).length) return undefined;
    const clock = this.options.clock ?? Date.now;
    const id = "budget_call_" + randomUUID();
    const makeAttempt = () => {
      const catalog = this.options.catalog();
      const quote = quoteBudgetCall({ catalog, model, request, outputs: store.recentRoleOutputs(context.role), at: new Date(clock()) });
      const attempt: BudgetAttempt = { id, ...context, sessionId: request.sessionId, model, atMs: clock(), projectedUsd: quote.projectedUsd, reservedUsd: quote.reservedUsd };
      return { attempt, quote, signature: signature(catalog, model) };
    };
    let next = makeAttempt();
    let approval: ReturnType<BudgetStore["approval"]> | undefined;
    for (;;) {
      signal.throwIfAborted();
      const result = store.reserve(next.attempt, approval, this.options.additionalLimits);
      for (const limit of result.warnings) this.options.warning?.(limit);
      if (result.admitted) {
        if (!result.tracked) return undefined;
        const admitted = next;
        let closed = false, settled = false;
        return {
          maxOutputTokens: admitted.quote.maxOutputTokens,
          dispatched: () => {
            signal.throwIfAborted();
            if (closed || settled) throw stopped("this call's reservation is no longer active.");
            store.dispatched(id);
          },
          finish: (record, usageId) => {
            if (closed || settled) throw stopped("this call's reservation is no longer active.");
            const priced = priceCall({ catalog: this.options.catalog(), usage: record, workspaceHash: context.workspaceHash, role: context.role });
            store.settle(id, { usd: priced.cost.usd, complete: priced.cost.complete, usageId });
            settled = true;
          },
          close: () => {
            if (closed) return;
            closed = true;
            if (!settled) store.abandon(id);
          },
        };
      }
      const limit = result.limits.find(item => next.attempt.reservedUsd === null || item.unresolvedCalls > 0 || item.spentUsd + item.reservedUsd + next.attempt.reservedUsd > item.limitUsd) ?? result.limits[0];
      if (!limit) throw stopped("the applicable limits changed; retry the request.");
      const decision = await this.options.pause({ request, model, limit, limits: result.limits, projectedUsd: next.quote.projectedUsd, reservedUsd: next.quote.reservedUsd, reason: next.quote.reason }, signal);
      signal.throwIfAborted();
      if (decision.option === "stop") throw stopped("the request was stopped before sending.");
      if (decision.option === "cheaper") {
        if (!this.options.cheaper) throw stopped("choose a cheaper role at a clean task boundary before retrying.");
        const refusal = await this.options.cheaper({ request, model }, signal);
        throw stopped(refusal ?? "The cheap role is queued for the next ordinary turn. Retry the task to use it; Core restart clears this choice.");
      }
      const fresh = makeAttempt();
      const current = store.list().filter(item => item.enabled && store.applicable({ ...context, sessionId: request.sessionId }, this.options.additionalLimits).some(active => active.id === item.id));
      const unchanged = next.signature === fresh.signature && next.quote.projectedUsd === fresh.quote.projectedUsd && next.quote.reservedUsd === fresh.quote.reservedUsd && revisions(result.limits) === revisions(current);
      approval = undefined;
      if (unchanged) {
        if (decision.option === "allow_once") approval = store.approval(fresh.attempt, current);
        else if (decision.option === "raise") {
          try { store.configure({ ...limit, limitUsd: decision.limitUsd, expectedRevision: limit.revision }); }
          catch { throw stopped("the raised limit could not be saved; no request was sent. Reload the limits and retry."); }
        }
      }
      next = fresh;
    }
  }
}

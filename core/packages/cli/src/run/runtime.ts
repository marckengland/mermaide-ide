import { join } from "node:path";
import { openBudgetStore } from "@mermaide/telemetry";
import type { UsageAdmission } from "@mermaide/providers";
import { ensurePrivateDir } from "../runfile.ts";
import type { LayerInput } from "@mermaide/policy";
import type { BudgetStore } from "@mermaide/telemetry";
import type { RunConfig } from "./config.ts";

/** Retain denies and trust failures from every layer; the invocation is the last native user layer. */
export function invocationLayers(layers: readonly LayerInput[], config?: RunConfig): readonly LayerInput[] {
  if (!config) return layers;
  return [...layers, { source: "user", origin: "mermaide", file: "CLI invocation policy", config: { ...config.policy, reviewer: { enabled: false } } }];
}
/** A host-only additional limit. No session ancestry or existing limit is changed. */
export function invocationBudget(store: BudgetStore, workspaceHash: string, config: RunConfig): { readonly id: string; close(): void } {
  const limit = store.configure({ scope: "session", scopeRef: config.id, workspaceHash, limitUsd: config.budgetUsd, timezone: "UTC" });
  let closed = false;
  return { id: limit.id, close() { if (closed) return; store.configure({ ...limit, enabled: false, expectedRevision: limit.revision }); closed = true; } };
}

export function openInvocationBudget(dataDir: string, workspaceHash: string, config: RunConfig) {
  const directory = join(dataDir, "ci-runs", config.id);
  ensurePrivateDir(directory);
  const store = openBudgetStore(join(directory, "telemetry.db"));
  try {
    const limit = invocationBudget(store, workspaceHash, config);
    let closed = false;
    return { store, id: limit.id, status: () => store.list().find(item => item.id === limit.id), close() { if (closed) return; limit.close(); store.close(); closed = true; } };
  } catch (error) { store.close(); throw error; }
}

/** Seal synchronously before stopping producers; already-dispatched calls may still settle. */
export class InvocationAdmissions {
  #sealed = false;
  #active = 0;
  #waiters: (() => void)[] = [];
  failed = false;
  seal(): void { this.#sealed = true; }
  check(): void { if (this.#sealed) throw new Error("CI invocation admissions are sealed."); }
  idle(): Promise<void> { return this.#active === 0 ? Promise.resolve() : new Promise(resolve => { this.#waiters.push(resolve); }); }
  track(values: readonly (UsageAdmission | undefined)[]): UsageAdmission {
    const leases = values.filter((value): value is UsageAdmission => value !== undefined);
    const invoke = (run: (lease: UsageAdmission) => void) => {
      let error: unknown;
      for (const lease of leases) { try { run(lease); } catch (failure) { this.failed = true; error ??= failure; } }
      if (error) throw error;
    };
    if (this.#sealed) { invoke(lease => lease.close()); this.check(); }
    this.#active++;
    let closed = false;
    const limits = leases.flatMap(lease => lease.maxOutputTokens === undefined ? [] : [lease.maxOutputTokens]);
    return {
      ...(limits.length ? { maxOutputTokens: Math.min(...limits) } : {}),
      dispatched: () => { this.check(); invoke(lease => lease.dispatched()); },
      finish: (record, usageId) => { invoke(lease => lease.finish(record, usageId)); },
      close: () => { if (closed) return; closed = true; try { invoke(lease => lease.close()); } finally { if (--this.#active === 0) for (const resolve of this.#waiters.splice(0)) resolve(); } },
    };
  }
}

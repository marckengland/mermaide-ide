// Cost math shared by the Usage panel, the chat header's task cost, and receipt cards (R15.4).
// Every figure is a sum of what the Core priced from provider-reported usage: nothing here
// estimates, and a total with incomplete calls is a lower bound that the views mark with "≥".
import type { UsageRow } from "@mermaide/protocol";

/** What a cost figure or a receipt covers. Task and spec ids come from the spec runner. */
export type CostScope = { readonly kind: "session"; readonly id: string } | { readonly kind: "task"; readonly id: string; readonly spec?: string; readonly session?: string } | { readonly kind: "spec"; readonly id: string };

export const scopeKey = (scope: CostScope): string => scope.kind === "task" && (scope.spec !== undefined || scope.session !== undefined) ? JSON.stringify([scope.kind, scope.id, scope.spec, scope.session]) : `${scope.kind}:${scope.id}`;

/** The `GET /mermaide/v1/usage` filter for a scope. */
export function scopeQuery(scope: CostScope): Record<string, string> {
  switch (scope.kind) {
    case "session":
      return { session: scope.id };
    case "task":
      return { task: scope.id, ...(scope.spec === undefined ? {} : { spec: scope.spec }), ...(scope.session === undefined ? {} : { session: scope.session, scope: "workspace" }) };
    case "spec":
      return { spec: scope.id };
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

export interface Totals {
  readonly calls: number;
  readonly incompleteCalls: number;
  readonly unpricedCalls: number;
  readonly tokens: UsageRow["tokens"];
  readonly costUsd: UsageRow["costUsd"];
  readonly cacheHitRate: number | null;
}

/** The sum of every row. The hit rate is recomputed from the token sums, not averaged. */
export function totals(rows: readonly UsageRow[]): Totals {
  const sum = (pick: (row: UsageRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const tokens = {
    input: sum((row) => row.tokens.input),
    cacheRead: sum((row) => row.tokens.cacheRead),
    cacheWrite5m: sum((row) => row.tokens.cacheWrite5m),
    cacheWrite1h: sum((row) => row.tokens.cacheWrite1h),
    output: sum((row) => row.tokens.output),
    reasoning: sum((row) => row.tokens.reasoning),
  };
  const allInput = tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h;
  return {
    calls: sum((row) => row.calls),
    incompleteCalls: sum((row) => row.incompleteCalls),
    unpricedCalls: sum((row) => row.unpricedCalls),
    tokens,
    costUsd: {
      input: sum((row) => row.costUsd.input),
      cacheRead: sum((row) => row.costUsd.cacheRead),
      cacheWrite5m: sum((row) => row.costUsd.cacheWrite5m),
      cacheWrite1h: sum((row) => row.costUsd.cacheWrite1h),
      output: sum((row) => row.costUsd.output),
      reasoning: sum((row) => row.costUsd.reasoning),
      total: sum((row) => row.costUsd.total),
    },
    cacheHitRate: allInput === 0 ? null : tokens.cacheRead / allInput,
  };
}

/** A cost receipt for a task, spec, or session: its totals, line items, and the models it used. */
export interface Receipt {
  readonly scope: CostScope;
  readonly totals: Totals;
  /** Most expensive first. */
  readonly models: readonly { readonly model: string; readonly calls: number; readonly usd: number; readonly incomplete: boolean }[];
  readonly firstAt: string;
  readonly lastAt: string;
}

/** Build a receipt from the scope's usage grouped by model; null when it has no calls. */
export function buildReceipt(scope: CostScope, rowsByModel: readonly UsageRow[]): Receipt | null {
  const [first, ...rest] = rowsByModel;
  if (!first) return null;
  let firstAt = first.firstAt;
  let lastAt = first.lastAt;
  for (const row of rest) {
    if (row.firstAt < firstAt) firstAt = row.firstAt;
    if (row.lastAt > lastAt) lastAt = row.lastAt;
  }
  return {
    scope,
    totals: totals(rowsByModel),
    models: rowsByModel
      .map((row) => ({ model: row.key, calls: row.calls, usd: row.costUsd.total, incomplete: row.incompleteCalls > 0 }))
      .sort((a, b) => b.usd - a.usd || a.model.localeCompare(b.model)),
    firstAt,
    lastAt,
  };
}

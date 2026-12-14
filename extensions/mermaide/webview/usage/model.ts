// View-model helpers for the Usage panel (R15.4 to R15.8). Pure functions, tested without a DOM.
import type { CacheHealthReport, UsageGroup, UsageRow } from "@mermaide/protocol";
import { startOfLocalDay } from "../shared/format.ts";
export { totals, type Totals } from "../shared/cost.ts";
import { t } from "../shared/l10n.ts";

export type RangeId = "today" | "7d" | "30d" | "all";
export const RANGES: readonly RangeId[] = ["today", "7d", "30d", "all"];

export function rangeLabel(range: RangeId): string {
  switch (range) {
    case "today":
      return t("Today");
    case "7d":
      return t("Last 7 days");
    case "30d":
      return t("Last 30 days");
    case "all":
      return t("All time");
    default: {
      const _exhaustive: never = range;
      return _exhaustive;
    }
  }
}

/** The `from` of a range, or undefined for all time. */
export function rangeStart(range: RangeId, now: Date): string | undefined {
  switch (range) {
    case "today":
      return startOfLocalDay(now);
    case "7d":
      return startOfLocalDay(now, 6);
    case "30d":
      return startOfLocalDay(now, 29);
    case "all":
      return undefined;
    default: {
      const _exhaustive: never = range;
      return _exhaustive;
    }
  }
}

export const GROUPS: readonly UsageGroup[] = ["day", "session", "turn", "spec", "task", "model", "role"];

export function groupLabel(group: UsageGroup): string {
  switch (group) {
    case "turn":
      return t("Turn");
    case "session":
      return t("Session");
    case "spec":
      return t("Spec");
    case "task":
      return t("Task");
    case "model":
      return t("Model");
    case "role":
      return t("Role");
    case "day":
      return t("Day");
    default: {
      const _exhaustive: never = group;
      return _exhaustive;
    }
  }
}

export interface ModelComparison {
  readonly model: string;
  readonly calls: number;
  readonly costUsd: number;
  readonly costPerCall: number;
  /** USD per million tokens in and out: what a model costs on your work, whatever its list price. */
  readonly costPerMillionTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly incomplete: boolean;
}

/** Models side by side on the user's own calls, cheapest per call first. */
export function compareModels(rows: readonly UsageRow[]): ModelComparison[] {
  return rows
    .map((row) => {
      const tokenCount = row.tokens.input + row.tokens.cacheRead + row.tokens.cacheWrite5m + row.tokens.cacheWrite1h + row.tokens.output;
      return {
        model: row.key,
        calls: row.calls,
        costUsd: row.costUsd.total,
        costPerCall: row.costUsd.total / row.calls,
        costPerMillionTokens: tokenCount === 0 ? null : (row.costUsd.total / tokenCount) * 1_000_000,
        cacheHitRate: row.cacheHitRate,
        incomplete: row.incompleteCalls > 0,
      };
    })
    .sort((a, b) => a.costPerCall - b.costPerCall || a.model.localeCompare(b.model));
}

/** The cache warning's text: what the likely cause is and what to do about it (R15.6). */
export function cacheAdvice(health: CacheHealthReport): string | undefined {
  if (!health.warning) return health.cause === "not_reported" ? t("This provider doesn't report cache reads, so the hit rate is unknown.") : undefined;
  switch (health.cause) {
    case "ttl_expiry":
      return t("Likely cause: idle gaps longer than the cache lifetime ({0} of the last {1} calls came after one). Longer pauses between turns let the cache expire.", health.idleMisses, health.calls);
    case "model_switch":
      return t("Likely cause: model switches ({0} of the last {1} calls). Each model keeps its own cache, so switching starts cold.", health.switchMisses, health.calls);
    case "prefix_churn":
      return t("Likely cause: the start of the prompt changed between calls (for example steering, tools, or files added early in the context), so the cached prefix couldn't be reused.");
    case "not_reported":
    case null:
      return t("The cache hit rate is under 50%.");
    default: {
      const _exhaustive: never = health.cause;
      return _exhaustive;
    }
  }
}

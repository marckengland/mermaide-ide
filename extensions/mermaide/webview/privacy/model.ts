// The Privacy page's pure parts: filter choices, the query they make, labels, and the
// allowlist's input check. No React, so they're unit-tested directly.
import { LocalOnlyHost, type EgressLogOutcome } from "@mermaide/protocol";
import { t } from "../shared/l10n.ts";

export const RANGES = ["1h", "24h", "7d", "30d", "all"] as const;
export type RangeId = (typeof RANGES)[number];
/** Purpose families the Core logs (`model:<provider>`, `mcp:<server>`, `sandbox:<label>`, and the plain ones). */
export const PURPOSES = ["all", "model", "mcp", "sandbox", "web", "catalog", "registry", "update"] as const;
export type PurposeFilter = (typeof PURPOSES)[number];
export const OUTCOMES = ["all", "ok", "blocked", "error", "aborted"] as const;
export type OutcomeFilter = (typeof OUTCOMES)[number];

export interface ActivityFilters {
  readonly range: RangeId;
  readonly host: string;
  readonly purpose: PurposeFilter;
  readonly outcome: OutcomeFilter;
  readonly session: string;
}
export const DEFAULT_FILTERS: ActivityFilters = { range: "24h", host: "", purpose: "all", outcome: "all", session: "" };
/** Rows per page of the activity table. */
export const PAGE_SIZE = 100;

const HOUR = 3_600_000;
const RANGE_MS: Record<Exclude<RangeId, "all">, number> = { "1h": HOUR, "24h": 24 * HOUR, "7d": 7 * 24 * HOUR, "30d": 30 * 24 * HOUR };

/** The `getEgressLog` query for these filters: the newest page with its summary, or an older page after `cursor`. */
export function activityQuery(filters: ActivityFilters, now: Date, page: { readonly cursor?: number } = {}): Record<string, string | number> {
  const host = filters.host.trim();
  const session = filters.session.trim();
  return {
    limit: PAGE_SIZE,
    ...(filters.range === "all" ? {} : { from: new Date(now.getTime() - RANGE_MS[filters.range]).toISOString() }),
    ...(host ? { host } : {}),
    ...(session ? { session } : {}),
    ...(filters.purpose === "all" ? {} : { purpose: filters.purpose }),
    ...(filters.outcome === "all" ? {} : { outcome: filters.outcome }),
    ...(page.cursor === undefined ? { summary: "true" } : { cursor: page.cursor, summary: "false" }),
  };
}

export function rangeLabel(range: RangeId): string {
  switch (range) {
    case "1h":
      return t("Last hour");
    case "24h":
      return t("Last 24 hours");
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

export function purposeFilterLabel(purpose: PurposeFilter): string {
  switch (purpose) {
    case "all":
      return t("All purposes");
    case "model":
      return t("Model providers");
    case "mcp":
      return t("MCP servers");
    case "sandbox":
      return t("Sandboxed commands");
    case "web":
      return t("Web tools");
    case "catalog":
      return t("Model catalog");
    case "registry":
      return t("Registries");
    case "update":
      return t("Updates");
    default: {
      const _exhaustive: never = purpose;
      return _exhaustive;
    }
  }
}

/** A logged purpose in words: `model:anthropic` → "Model provider (anthropic)". */
export function purposeLabel(purpose: string): string {
  const colon = purpose.indexOf(":");
  const family = colon < 0 ? purpose : purpose.slice(0, colon);
  const name = colon < 0 ? "" : purpose.slice(colon + 1);
  switch (family) {
    case "model":
      return t("Model provider ({0})", name);
    case "mcp":
      return t("MCP server ({0})", name);
    case "sandbox":
      return t("Sandboxed command ({0})", name);
    case "web":
      return t("Web tools");
    case "catalog":
      return t("Model catalog");
    case "registry":
      return t("Registry");
    case "update":
      return t("Updates");
    default:
      return purpose;
  }
}

export function outcomeLabel(outcome: OutcomeFilter | EgressLogOutcome): string {
  switch (outcome) {
    case "all":
      return t("All outcomes");
    case "ok":
      return t("Sent");
    case "blocked":
      return t("Blocked");
    case "error":
      return t("Failed");
    case "aborted":
      return t("Cancelled");
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

/**
 * Hosts typed into the allowlist field (comma or space separated), checked the way the Core
 * checks them: names or addresses only. Lowercased; ones already listed are skipped.
 */
export function parseHosts(text: string, existing: readonly string[]): { readonly hosts: readonly string[]; readonly invalid: readonly string[] } {
  const hosts: string[] = [];
  const invalid: string[] = [];
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const parsed = LocalOnlyHost.safeParse(entry);
    if (!parsed.success) {
      invalid.push(entry);
      continue;
    }
    const host = parsed.data.replace(/^\[|\]$/g, "").toLowerCase();
    if (!existing.includes(host) && !hosts.includes(host)) hosts.push(host);
  }
  return { hosts, invalid };
}

// Task 2.7: the Usage panel's and receipts' cost math (webview/shared/cost.ts, webview/usage/model.ts).
import type { CacheHealthReport, UsageRow } from "@mermaide/protocol";
import { describe, expect, it } from "vitest";
import { buildReceipt, scopeQuery, totals } from "../../webview/shared/cost.ts";
import { startOfLocalDay } from "../../webview/shared/format.ts";
import { cacheAdvice, compareModels, rangeStart } from "../../webview/usage/model.ts";

const row = (key: string, overrides: { calls?: number; total?: number; input?: number; cacheRead?: number; output?: number; incomplete?: number; unpriced?: number; firstAt?: string; lastAt?: string } = {}): UsageRow => ({
  key,
  calls: overrides.calls ?? 1,
  incompleteCalls: overrides.incomplete ?? 0,
  unpricedCalls: overrides.unpriced ?? 0,
  tokens: { input: overrides.input ?? 1000, cacheRead: overrides.cacheRead ?? 0, cacheWrite5m: 0, cacheWrite1h: 0, output: overrides.output ?? 100, reasoning: 0 },
  costUsd: { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, reasoning: 0, total: overrides.total ?? 0 },
  providerCost: { calls: 0, providerUsd: 0, oursUsd: 0 },
  cacheHitRate: null,
  firstAt: overrides.firstAt ?? "2026-09-26T10:00:00.000Z",
  lastAt: overrides.lastAt ?? "2026-09-26T10:00:00.000Z",
});

describe("totals", () => {
  it("sums rows and recomputes the cache hit rate from token sums instead of averaging rates", () => {
    const sum = totals([row("a", { input: 1000, cacheRead: 3000, total: 1, incomplete: 1 }), row("b", { input: 4000, cacheRead: 0, total: 2, unpriced: 1 })]);
    expect(sum).toMatchObject({ calls: 2, incompleteCalls: 1, unpricedCalls: 1, costUsd: { total: 3 } });
    // 3000 / (1000 + 3000 + 4000), not the mean of 75% and 0%.
    expect(sum.cacheHitRate).toBeCloseTo(3000 / 8000, 12);
    expect(totals([]).cacheHitRate).toBeNull();
  });
});

describe("buildReceipt", () => {
  it("is null without calls, and otherwise spans every model's first and last call, most expensive model first", () => {
    const scope = { kind: "task", id: "2.7" } as const;
    expect(buildReceipt(scope, [])).toBeNull();
    const receipt = buildReceipt(scope, [
      row("acme/cheap", { total: 0.1, firstAt: "2026-09-26T10:05:00.000Z", lastAt: "2026-09-26T10:30:00.000Z" }),
      row("acme/big", { total: 2, calls: 3, incomplete: 1, firstAt: "2026-09-26T10:00:00.000Z", lastAt: "2026-09-26T10:20:00.000Z" }),
    ]);
    expect(receipt).toMatchObject({
      scope,
      firstAt: "2026-09-26T10:00:00.000Z",
      lastAt: "2026-09-26T10:30:00.000Z",
      totals: { calls: 4, incompleteCalls: 1, costUsd: { total: 2.1 } },
      models: [
        { model: "acme/big", calls: 3, usd: 2, incomplete: true },
        { model: "acme/cheap", calls: 1, usd: 0.1, incomplete: false },
      ],
    });
  });

  it("maps each scope to its usage filter", () => {
    expect(scopeQuery({ kind: "session", id: "ses_1" })).toEqual({ session: "ses_1" });
    expect(scopeQuery({ kind: "task", id: "2.7" })).toEqual({ task: "2.7" });
    expect(scopeQuery({ kind: "spec", id: "billing" })).toEqual({ spec: "billing" });
  });
});

describe("compareModels", () => {
  it("orders models by cost per call on the user's own calls and prices them per million tokens", () => {
    const models = compareModels([row("acme/big", { calls: 2, total: 1, input: 400_000, output: 100_000 }), row("acme/small", { calls: 4, total: 0.4, input: 100_000, output: 100_000, incomplete: 1 })]);
    expect(models.map((model) => model.model)).toEqual(["acme/small", "acme/big"]);
    expect(models[0]).toMatchObject({ costPerCall: 0.1, incomplete: true });
    expect(models[1]?.costPerCall).toBe(0.5);
    expect(models[1]?.costPerMillionTokens).toBeCloseTo(2, 12);
    expect(compareModels([row("acme/none", { input: 0, output: 0 })])[0]?.costPerMillionTokens).toBeNull();
  });
});

describe("cacheAdvice", () => {
  const health = (overrides: Partial<CacheHealthReport>): CacheHealthReport => ({ session: "ses_1", calls: 20, rate: 0.2, warning: true, cause: null, idleMisses: 0, switchMisses: 0, ...overrides });
  it("names the likely cause of a low hit rate", () => {
    expect(cacheAdvice(health({ cause: "ttl_expiry", idleMisses: 7 }))).toContain("idle gaps longer than the cache lifetime (7 of the last 20 calls");
    expect(cacheAdvice(health({ cause: "model_switch", switchMisses: 5 }))).toContain("model switches (5 of the last 20 calls)");
    expect(cacheAdvice(health({ cause: "prefix_churn" }))).toContain("the start of the prompt changed");
  });
  it("says nothing for a healthy cache, and says so when the provider doesn't report cache reads", () => {
    expect(cacheAdvice(health({ warning: false, rate: 0.9 }))).toBeUndefined();
    expect(cacheAdvice(health({ warning: false, rate: null, cause: "not_reported" }))).toContain("doesn't report cache reads");
  });
});

describe("rangeStart", () => {
  it("starts ranges at local midnight, counting today as one of the days", () => {
    const now = new Date(2026, 8, 27, 15, 30);
    expect(rangeStart("today", now)).toBe(new Date(2026, 8, 27).toISOString());
    expect(rangeStart("7d", now)).toBe(new Date(2026, 8, 21).toISOString());
    expect(rangeStart("30d", now)).toBe(startOfLocalDay(now, 29));
    expect(rangeStart("all", now)).toBeUndefined();
  });
});

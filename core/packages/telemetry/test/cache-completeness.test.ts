import { describe, expect, it } from "vitest";
import { costFromRates, type TokenCounts } from "../src/cost.ts";

const counts: TokenCounts = { input: 1000, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: 50, reasoning: null };
const rates = { input: 10, output: 20, cacheRead: 1, cacheWrite5m: undefined, cacheWrite1h: undefined, reasoning: undefined };

describe("unreported billable cache categories", () => {
  it("keeps an unreported separately priced cache read incomplete", () => {
    const cost = costFromRates(counts, rates);
    expect(cost.complete).toBe(false);
    expect(cost.items.find((item) => item.kind === "cacheRead")).toMatchObject({ tokens: null, usd: null });
  });

  it("keeps unreported cache writes incomplete when the catalog prices writes", () => {
    const cost = costFromRates({ ...counts, cacheRead: 0 }, { ...rates, cacheWrite5m: 12.5, cacheWrite1h: 20 });
    expect(cost.complete).toBe(false);
    expect(cost.items.filter((item) => item.kind.startsWith("cacheWrite"))).toEqual(expect.arrayContaining([expect.objectContaining({ tokens: null, usd: null })]));
  });

  it("does not require a TTL split when the reported total proves there were no writes", () => {
    const cost = costFromRates({ ...counts, cacheRead: 0, cacheWrite: 0 }, { ...rates, cacheWrite5m: 12.5, cacheWrite1h: 20 });
    expect(cost.complete).toBe(true);
    expect(cost.usd).toBeCloseTo(0.011, 12);
  });

  it("preserves explicit zero cache reads and categories without separate prices", () => {
    expect(costFromRates({ ...counts, cacheRead: 0 }, rates)).toMatchObject({ complete: true, usd: 0.011 });
    expect(costFromRates(counts, { ...rates, cacheRead: undefined })).toMatchObject({ complete: true, usd: 0.011 });
  });

  it("keeps unpriced local usage exactly free even when no count was reported", () => {
    expect(costFromRates({ ...counts, input: null, output: null }, undefined, "local")).toMatchObject({ complete: true, usd: 0 });
  });
});

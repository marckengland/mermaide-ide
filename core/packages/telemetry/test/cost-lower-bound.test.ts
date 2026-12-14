import { describe, expect, it } from "vitest";
import { costFromRates, requestInputTokens, type TokenCounts } from "../src/cost.ts";

const counts: TokenCounts = { input: 1000, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: 50, reasoning: null };
const rates = { input: 10, output: 20, cacheRead: undefined, cacheWrite5m: undefined, cacheWrite1h: undefined, reasoning: undefined };

describe("incomplete cost lower bounds", () => {
  it("does not charge an unknown read split as entirely uncached input", () => {
    const cost = costFromRates(counts, { ...rates, cacheRead: 1 });
    // All 1,000 prompt tokens could be cached: $0.001 input plus $0.001 output.
    expect(cost.usd).toBeLessThanOrEqual(0.002);
    expect(cost.usd).toBeCloseTo(0.001, 12);
    expect(cost.complete).toBe(false);
    expect(cost.items.find((item) => item.kind === "input")).toMatchObject({ tokens: null, usd: null });
    expect(requestInputTokens(counts)).toBe(1000);
  });

  it("does not charge an unknown write split as entirely uncached input", () => {
    const cost = costFromRates({ ...counts, cacheRead: 0 }, { ...rates, cacheWrite5m: 1, cacheWrite1h: 2 });
    expect(cost.usd).toBeCloseTo(0.001, 12);
    expect(cost.complete).toBe(false);
    expect(cost.items.find((item) => item.kind === "input")).toMatchObject({ tokens: null, usd: null });
  });

  it("does not price an unknown TTL allocation at the more expensive default TTL", () => {
    const cost = costFromRates({ ...counts, input: 500, cacheRead: 0, cacheWrite: 1000 }, { ...rates, cacheWrite5m: 10, cacheWrite1h: 1 });
    // All writes could use the cheaper 1-hour rate. Only $0.005 input and $0.001 output are known.
    expect(cost.usd).toBeCloseTo(0.006, 12);
    expect(cost.usd).toBeLessThanOrEqual(0.007);
    expect(cost.complete).toBe(false);
    expect(cost.items.find((item) => item.kind === "cacheWrite5m")?.usd).toBeNull();
  });

  it("omits charges from inconsistent TTL counts rather than billing guessed residual tokens", () => {
    const cost = costFromRates({ ...counts, input: 500, cacheRead: 0, cacheWrite: 1000, cacheWrite5m: 200, cacheWrite1h: 300 }, { ...rates, cacheWrite5m: 10, cacheWrite1h: 1 });
    expect(cost.usd).toBeCloseTo(0.006, 12);
    expect(cost.complete).toBe(false);
    expect(cost.items.filter((item) => item.kind.startsWith("cacheWrite")).every((item) => item.usd === null)).toBe(true);
  });

  it("omits output charges when an unreported reasoning split has a separate price", () => {
    const cost = costFromRates(counts, { ...rates, reasoning: 1 });
    // All 50 output tokens could be reasoning. Charging them at $20 would overstate the bound.
    expect(cost.usd).toBeCloseTo(0.01, 12);
    expect(cost.usd).toBeLessThanOrEqual(0.01005);
    expect(cost.complete).toBe(false);
    expect(cost.items.find((item) => item.kind === "output")?.usd).toBeNull();
  });
});

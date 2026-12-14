// Prompt-cache health (R15.6): the rate over the last 20 calls and the likely cause of misses.
import { describe, expect, it } from "vitest";
import { cacheHealth, csvCell, type CacheCall } from "../src/index.ts";

const MINUTE = 60_000;
const call = (minute: number, overrides: Partial<CacheCall> = {}): CacheCall => ({ tsMs: minute * MINUTE, model: "a/m", input: 1000, cacheRead: 9000, cacheWrite5m: 0, cacheWrite1h: 0, latencyMs: 1000, ...overrides });
/** A cache miss: the whole 10,000-token prompt was sent uncached. */
const cold = { input: 10_000, cacheRead: 0 };

describe("cacheHealth", () => {
  it("reports a healthy session without a warning", () => {
    expect(cacheHealth([call(0, { cacheRead: 0, cacheWrite5m: 9000 }), call(1), call(2)])).toMatchObject({ calls: 3, warning: false, cause: null });
  });

  it("blames idle gaps past the 5-minute lifetime", () => {
    expect(cacheHealth([call(0), call(10, cold), call(20, cold)])).toMatchObject({ warning: true, cause: "ttl_expiry", idleMisses: 2 });
  });

  it("doesn't blame a gap shorter than an hour after a 1-hour cache write", () => {
    const health = cacheHealth([call(0, { cacheWrite1h: 9000, cacheRead: 0 }), call(30, cold), call(31, cold)]);
    expect(health).toMatchObject({ warning: true, cause: "prefix_churn", idleMisses: 0 });
  });

  it("blames model switches", () => {
    expect(cacheHealth([call(0), call(1, { ...cold, model: "b/m" }), call(2, { ...cold, model: "a/m" })])).toMatchObject({ warning: true, cause: "model_switch", switchMisses: 2 });
  });

  it("falls back to a changing prompt prefix", () => {
    expect(cacheHealth([call(0), call(1, cold), call(2, cold)])).toMatchObject({ warning: true, cause: "prefix_churn" });
  });

  it("covers only the last 20 calls, and says when the provider reports no cache data", () => {
    const old = Array.from({ length: 30 }, (_, index) => call(index, { cacheRead: 0 }));
    const recent = Array.from({ length: 20 }, (_, index) => call(30 + index));
    expect(cacheHealth([...old, ...recent])).toMatchObject({ calls: 20, warning: false });
    expect(cacheHealth([call(0, { cacheRead: null }), call(1, { cacheRead: null })])).toMatchObject({ rate: null, warning: false, cause: "not_reported" });
    expect(cacheHealth([])).toMatchObject({ calls: 0, rate: null, warning: false, cause: null });
  });
});

describe("csvCell", () => {
  it("quotes separators and quotes, and defuses formulas", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell(-1.5)).toBe("-1.5");
    expect(csvCell(null)).toBe("");
    expect(csvCell(Number.NaN)).toBe("");
  });
});

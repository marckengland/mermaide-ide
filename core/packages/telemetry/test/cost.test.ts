// Cost math (task 2.6, R15.3): the design's formula, with properties checked by fast-check.
// The properties compare against the formula written out independently here, never against
// the implementation's own helpers.
import { Catalog, type CatalogModel, type Cliff, type Price, type Rates } from "@mermaide/catalog";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { costFor, costFromRates, costFromSnapshot, LINE_ITEM_KINDS, priceCall, type TokenCounts } from "../src/index.ts";

const AT = new Date("2026-09-26T12:00:00Z");
const tokens = (counts: Partial<TokenCounts>): TokenCounts => ({ input: 0, cacheRead: null, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: 0, reasoning: null, ...counts });
const noRates = { cacheRead: undefined, cacheWrite5m: undefined, cacheWrite1h: undefined, reasoning: undefined };

// Arbitraries. Counts stay below 10M per category and rates below $1000 per million.
const count = fc.integer({ min: 0, max: 10_000_000 });
const maybeCount = fc.option(count, { nil: null });
const rate = fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true });
const maybeRate = fc.option(rate, { nil: undefined });
const anyDate = fc.date({ min: new Date("2026-01-01T00:00:00Z"), max: new Date("2027-01-01T00:00:00Z"), noInvalidDate: true });

/** Whatever a provider might send: any field missing, parts that don't match the total, reasoning above output. */
const rawTokens: fc.Arbitrary<TokenCounts> = fc.record({ input: maybeCount, cacheRead: maybeCount, cacheWrite: maybeCount, cacheWrite5m: maybeCount, cacheWrite1h: maybeCount, output: maybeCount, reasoning: maybeCount });

/** A fully reported, self-consistent usage, with its raw parts. */
const reportedTokens = fc.record({ input: count, cacheRead: count, cacheWrite5m: count, cacheWrite1h: count, text: count, reasoning: count }).map((raw) => ({
  raw,
  tokens: { input: raw.input, cacheRead: raw.cacheRead, cacheWrite: raw.cacheWrite5m + raw.cacheWrite1h, cacheWrite5m: raw.cacheWrite5m, cacheWrite1h: raw.cacheWrite1h, output: raw.text + raw.reasoning, reasoning: raw.reasoning } satisfies TokenCounts,
}));

const allRates: fc.Arbitrary<Rates> = fc.record({ input: rate, output: rate, cacheRead: rate, cacheWrite5m: rate, cacheWrite1h: rate, reasoning: maybeRate });
const anyRates: fc.Arbitrary<Rates> = fc.record({ input: rate, output: rate, cacheRead: maybeRate, cacheWrite5m: maybeRate, cacheWrite1h: maybeRate, reasoning: maybeRate });

const definedOnly = (price: Record<string, number | undefined>): Price => {
  const { input = 0, output = 0, ...rest } = price;
  const out: Price = { input, output };
  for (const [key, value] of Object.entries(rest)) if (value !== undefined && (key === "cacheRead" || key === "cacheWrite5m" || key === "cacheWrite1h" || key === "reasoning")) out[key] = value;
  return out;
};
const anyPrice: fc.Arbitrary<Price> = fc.record({ input: rate, output: rate, cacheRead: maybeRate, cacheWrite5m: maybeRate, cacheWrite1h: maybeRate, reasoning: maybeRate }).map(definedOnly);
const fullPrice: fc.Arbitrary<Price> = fc.record({ input: rate, output: rate, cacheRead: rate, cacheWrite5m: rate, cacheWrite1h: rate, reasoning: maybeRate }).map(definedOnly);

/** Cliffs that never lower a rate (what `catalog:check` allows); some name explicit rates. */
const risingCliffs = (price: Price): fc.Arbitrary<Cliff[]> =>
  fc
    .array(fc.record({ gap: fc.integer({ min: 1, max: 400_000 }), inputStep: fc.double({ min: 1, max: 3, noNaN: true }), outputStep: fc.double({ min: 1, max: 3, noNaN: true }), explicit: fc.boolean() }), { maxLength: 3 })
    .map((steps) => {
      let threshold = 0;
      let inputFactor = 1;
      let outputFactor = 1;
      return steps.map(({ gap, inputStep, outputStep, explicit }): Cliff => {
        threshold += gap;
        inputFactor *= inputStep;
        outputFactor *= outputStep;
        return explicit
          ? { aboveInputTokens: threshold, scope: "request", input: price.input * inputFactor, output: price.output * outputFactor }
          : { aboveInputTokens: threshold, scope: "request", inputMultiplier: inputFactor, outputMultiplier: outputFactor };
      });
    });

/** Any cliffs at all, including ones that would lower rates (a user override on bundled cliffs). */
const anyCliffs: fc.Arbitrary<Cliff[]> = fc.array(
  fc.record({ aboveInputTokens: fc.integer({ min: 1, max: 2_000_000 }), input: maybeRate, output: maybeRate, cacheRead: maybeRate, inputMultiplier: maybeRate, outputMultiplier: maybeRate }).map((cliff) => {
    const out: Cliff = { aboveInputTokens: cliff.aboveInputTokens, scope: "request" };
    for (const key of ["input", "output", "cacheRead", "inputMultiplier", "outputMultiplier"] as const) {
      const value = cliff[key];
      if (value !== undefined) out[key] = value;
    }
    return out;
  }),
  { maxLength: 3 },
);

const anySchedule = fc.array(fc.record({ tz: fc.constantFrom("UTC", "Asia/Shanghai", "America/New_York"), from: fc.constantFrom("00:00", "08:30", "22:00"), to: fc.constantFrom("06:00", "00:30", "12:00"), multiplier: fc.double({ min: 0.1, max: 4, noNaN: true }) }), { maxLength: 2 });

const risingModel: fc.Arbitrary<CatalogModel> = anyPrice.chain((price) => fc.record({ price: fc.constant(price), cliffs: risingCliffs(price), schedule: anySchedule }));
const anyModel: fc.Arbitrary<CatalogModel> = fc.record({ price: anyPrice, cliffs: anyCliffs, schedule: anySchedule });

/** Add a nonnegative amount to each part of a consistent usage. */
const grow = (raw: { input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; text: number; reasoning: number }, by: typeof raw): TokenCounts => {
  const sum = { input: raw.input + by.input, cacheRead: raw.cacheRead + by.cacheRead, cacheWrite5m: raw.cacheWrite5m + by.cacheWrite5m, cacheWrite1h: raw.cacheWrite1h + by.cacheWrite1h, text: raw.text + by.text, reasoning: raw.reasoning + by.reasoning };
  return { input: sum.input, cacheRead: sum.cacheRead, cacheWrite: sum.cacheWrite5m + sum.cacheWrite1h, cacheWrite5m: sum.cacheWrite5m, cacheWrite1h: sum.cacheWrite1h, output: sum.text + sum.reasoning, reasoning: sum.reasoning };
};
const growth = fc.record({ input: count, cacheRead: count, cacheWrite5m: count, cacheWrite1h: count, text: count, reasoning: count });

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const rateOf = (cost: ReturnType<typeof costFor>, kind: (typeof LINE_ITEM_KINDS)[number]) => cost.items.find((item) => item.kind === kind)?.ratePerMillion;

describe("cost properties (fast-check)", () => {
  it("is never negative, for any usage a provider might send, any cliffs, windows, and basis", () => {
    fc.assert(
      fc.property(fc.option(anyModel, { nil: undefined }), rawTokens, anyDate, fc.boolean(), (model, counts, at, local) => {
        const cost = costFor({ model, local, tokens: counts, at });
        expect(cost.usd === null || cost.usd >= 0).toBe(true);
        for (const item of cost.items) {
          expect(item.usd === null || item.usd >= 0).toBe(true);
          expect(item.tokens === null || item.tokens >= 0).toBe(true);
        }
        if (cost.basis === "unpriced") expect(cost).toMatchObject({ usd: null, complete: false });
        if (cost.basis === "local") expect(cost).toMatchObject({ usd: 0, complete: true });
      }),
      { numRuns: 3000 },
    );
  });

  it("equals the design formula over the reported counts, as the sum of its line items", () => {
    fc.assert(
      fc.property(reportedTokens, allRates, ({ raw, tokens: counts }, rates) => {
        const cost = costFromRates(counts, rates);
        // The design's formula, written out: reasoning is output unless it has its own rate.
        const output = rates.reasoning === undefined ? (raw.text + raw.reasoning) * rates.output : raw.text * rates.output + raw.reasoning * rates.reasoning;
        const expected = (raw.input * rates.input + raw.cacheRead * (rates.cacheRead ?? 0) + raw.cacheWrite5m * (rates.cacheWrite5m ?? 0) + raw.cacheWrite1h * (rates.cacheWrite1h ?? 0) + output) / 1e6;
        expect(cost.complete).toBe(true);
        expect(close(cost.usd ?? -1, expected)).toBe(true);
        expect(close(cost.usd ?? -1, cost.items.reduce((sum, item) => sum + (item.usd ?? 0), 0))).toBe(true);
        // Every reported token is billed exactly once, and cache reads and writes are their own items (R15.3).
        expect(cost.items.reduce((sum, item) => sum + (item.tokens ?? 0), 0)).toBe(raw.input + raw.cacheRead + raw.cacheWrite5m + raw.cacheWrite1h + raw.text + raw.reasoning);
        expect(cost.items.map((item) => item.kind).slice(0, 5)).toEqual(["input", "cacheRead", "cacheWrite5m", "cacheWrite1h", "output"]);
      }),
      { numRuns: 3000 },
    );
  });

  it("never bills fewer tokens than reported, even when the parts disagree, and says so", () => {
    fc.assert(
      fc.property(rawTokens, anyRates, (counts, rates) => {
        const cost = costFromRates(counts, rates);
        const billed = (kind: (typeof LINE_ITEM_KINDS)[number]) => cost.items.find((item) => item.kind === kind)?.tokens ?? 0;
        const writes = billed("cacheWrite5m") + billed("cacheWrite1h");
        expect(writes).toBeGreaterThanOrEqual(Math.max(counts.cacheWrite ?? 0, (counts.cacheWrite5m ?? 0) + (counts.cacheWrite1h ?? 0)));
        expect(billed("output") + billed("reasoning")).toBe(counts.output ?? 0);
        expect(close(cost.usd ?? -1, cost.items.reduce((sum, item) => sum + (item.usd ?? 0), 0))).toBe(true);
        const partsDisagree = counts.cacheWrite !== null && counts.cacheWrite5m !== null && counts.cacheWrite1h !== null && counts.cacheWrite !== counts.cacheWrite5m + counts.cacheWrite1h;
        if (partsDisagree) expect(cost.complete).toBe(false);
      }),
      { numRuns: 3000 },
    );
  });

  it("never goes down when token counts go up, across cliffs and time-of-day windows", () => {
    fc.assert(
      fc.property(risingModel, reportedTokens, growth, anyDate, (model, base, by, at) => {
        const before = costFor({ model, local: false, tokens: base.tokens, at });
        const after = costFor({ model, local: false, tokens: grow(base.raw, by), at });
        expect((after.usd ?? 0) * (1 + 1e-12) + 1e-12).toBeGreaterThanOrEqual(before.usd ?? 0);
      }),
      { numRuns: 3000 },
    );
  });

  it("never goes down when token counts go up, even with cliffs that would lower a rate", () => {
    fc.assert(
      fc.property(anyModel, reportedTokens, growth, (model, base, by) => {
        const before = costFor({ model, local: false, tokens: base.tokens, at: AT });
        const after = costFor({ model, local: false, tokens: grow(base.raw, by), at: AT });
        expect((after.usd ?? 0) * (1 + 1e-12) + 1e-12).toBeGreaterThanOrEqual(before.usd ?? 0);
      }),
      { numRuns: 3000 },
    );
  });

  it("prices every token of a request above a cliff at the cliff's rates, cache and reasoning included", () => {
    fc.assert(
      fc.property(fullPrice.chain((price) => fc.record({ price: fc.constant(price), cliffs: risingCliffs(price) })), reportedTokens, (model, { raw, tokens: counts }) => {
        const price = model.price;
        if (!price) return;
        const total = raw.input + raw.cacheRead + raw.cacheWrite5m + raw.cacheWrite1h;
        // The highest cliff the whole input is above (rising cliffs: it has the highest rates).
        const cliff = [...(model.cliffs ?? [])].filter((candidate) => total > candidate.aboveInputTokens).sort((a, b) => b.aboveInputTokens - a.aboveInputTokens)[0];
        const input = cliff ? (cliff.input ?? price.input * (cliff.inputMultiplier ?? 1)) : price.input;
        const output = cliff ? (cliff.output ?? price.output * (cliff.outputMultiplier ?? 1)) : price.output;
        const inputRatio = price.input === 0 ? 1 : input / price.input;
        const outputRatio = price.output === 0 ? 1 : output / price.output;
        const cost = costFor({ model, local: false, tokens: counts, at: AT });
        expect(close(rateOf(cost, "input") ?? -1, input)).toBe(true);
        expect(close(rateOf(cost, "output") ?? -1, output)).toBe(true);
        expect(close(rateOf(cost, "cacheRead") ?? -1, (price.cacheRead ?? 0) * inputRatio)).toBe(true);
        expect(close(rateOf(cost, "cacheWrite5m") ?? -1, (price.cacheWrite5m ?? 0) * inputRatio)).toBe(true);
        expect(close(rateOf(cost, "cacheWrite1h") ?? -1, (price.cacheWrite1h ?? 0) * inputRatio)).toBe(true);
        if (price.reasoning !== undefined) expect(close(rateOf(cost, "reasoning") ?? -1, price.reasoning * outputRatio)).toBe(true);
        // All uncached input tokens, including those below the threshold, are at the cliff rate.
        expect(close(cost.items.find((item) => item.kind === "input")?.usd ?? -1, (raw.input * input) / 1e6)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("cost examples", () => {
  const model: CatalogModel = {
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
    cliffs: [{ aboveInputTokens: 200_000, scope: "request", input: 6, output: 22.5 }],
  };

  it("bills cache reads and each cache-write TTL as separate line items", () => {
    const cost = costFor({ model, local: false, tokens: tokens({ input: 1000, cacheRead: 100_000, cacheWrite: 30_000, cacheWrite5m: 10_000, cacheWrite1h: 20_000, output: 2000 }), at: AT });
    expect(cost.items.map((item) => [item.kind, item.tokens, item.usd])).toEqual([
      ["input", 1000, 0.003],
      ["cacheRead", 100_000, 0.03],
      ["cacheWrite5m", 10_000, 0.0375],
      ["cacheWrite1h", 20_000, 0.12],
      ["output", 2000, 0.03],
    ]);
    expect(cost).toMatchObject({ basis: "catalog", complete: true });
    expect(cost.usd).toBeCloseTo(0.2205, 12);
  });

  it("reprices every token once cached and uncached input together cross the cliff", () => {
    // 1,000 uncached + 250,000 cached = 251,000 input tokens: above the 200K cliff.
    const cost = costFor({ model, local: false, tokens: tokens({ input: 1000, cacheRead: 250_000, output: 1000 }), at: AT });
    expect(rateOf(cost, "input")).toBe(6);
    expect(rateOf(cost, "cacheRead")).toBe(0.6);
    expect(rateOf(cost, "output")).toBe(22.5);
    // Cache writes reported only by TTL count toward the cliff too.
    expect(rateOf(costFor({ model, local: false, tokens: tokens({ input: 1000, cacheWrite5m: 250_000, cacheWrite1h: 0 }), at: AT }), "cacheWrite5m")).toBe(7.5);
  });

  it("splits cache writes by TTL from whatever the provider reported, and never drops any", () => {
    const writes = (counts: Partial<TokenCounts>) => {
      const cost = costFor({ model, local: false, tokens: tokens(counts), at: AT });
      return { five: cost.items.find((item) => item.kind === "cacheWrite5m")?.tokens, one: cost.items.find((item) => item.kind === "cacheWrite1h")?.tokens, complete: cost.complete };
    };
    // No breakdown: all at the 5-minute rate, and nothing is claimed about 1-hour writes.
    expect(writes({ cacheWrite: 100_000 })).toEqual({ five: 100_000, one: null, complete: false });
    // One part and the total pin down the other part.
    expect(writes({ cacheWrite: 30_000, cacheWrite5m: 10_000 })).toEqual({ five: 10_000, one: 20_000, complete: false });
    expect(writes({ cacheWrite: 30_000, cacheWrite1h: 20_000 })).toEqual({ five: 10_000, one: 20_000, complete: false });
    // Parts that don't add up to the total: the rest is billed at the 5-minute rate, marked incomplete.
    expect(writes({ cacheWrite: 30_000, cacheWrite5m: 5_000, cacheWrite1h: 5_000 })).toEqual({ five: 25_000, one: 5_000, complete: false });
    // Only one part and no total: the other part is unknown.
    expect(writes({ cacheWrite5m: 10_000 })).toEqual({ five: 10_000, one: null, complete: false });
  });

  it("applies the time-of-day multiplier to every rate", () => {
    const offPeak: CatalogModel = { price: { input: 0.28, output: 0.42, cacheRead: 0.028 }, schedule: [{ tz: "Asia/Shanghai", from: "00:30", to: "08:30", multiplier: 0.5 }] };
    const counts = tokens({ input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 });
    expect(costFor({ model: offPeak, local: false, tokens: counts, at: new Date("2026-09-26T18:00:00Z") }).usd).toBeCloseTo(0.364, 12); // 02:00 in Shanghai
    expect(costFor({ model: offPeak, local: false, tokens: counts, at: new Date("2026-09-26T04:00:00Z") }).usd).toBeCloseTo(0.728, 12); // 12:00
  });

  it("bills reasoning at its own rate when the catalog has one, and doesn't guess the split", () => {
    const separate = costFromRates(tokens({ output: 1000, reasoning: 800 }), { input: 1, output: 10, ...noRates, reasoning: 5 });
    expect(separate.items.slice(-2).map((item) => [item.kind, item.tokens, item.usd])).toEqual([
      ["output", 200, 0.002],
      ["reasoning", 800, 0.004],
    ]);
    expect(separate.complete).toBe(true);
    const inside = costFromRates(tokens({ output: 1000, reasoning: 800 }), { input: 1, output: 10, ...noRates });
    expect(inside.items.map((item) => item.kind)).not.toContain("reasoning");
    expect(inside.usd).toBeCloseTo(0.01, 12);
    // A separate reasoning rate and no reasoning count: the cost can't be exact.
    expect(costFromRates(tokens({ output: 1000 }), { input: 1, output: 10, ...noRates, reasoning: 5 })).toMatchObject({ complete: false });
    // More reasoning than output is inconsistent: bill no more than the output, and say so.
    const over = costFromRates(tokens({ output: 100, reasoning: 300 }), { input: 1, output: 10, ...noRates, reasoning: 5 });
    expect(over.items.slice(-2).map((item) => [item.kind, item.tokens])).toEqual([
      ["output", 0],
      ["reasoning", 100],
    ]);
    expect(over.complete).toBe(false);
  });

  it("marks a cost incomplete instead of estimating, and never guesses a missing rate", () => {
    const noCacheRate = costFromRates(tokens({ input: 10, cacheRead: 5, output: 1 }), { input: 1, output: 1, ...noRates });
    expect(noCacheRate.complete).toBe(false);
    expect(noCacheRate.usd).toBeCloseTo(11 / 1e6, 15);
    expect(noCacheRate.items.find((item) => item.kind === "cacheRead")).toMatchObject({ tokens: 5, ratePerMillion: null, usd: null });
    // An unreported cache count is inside `input`, so it doesn't make the cost incomplete.
    expect(costFromRates(tokens({ input: 10, output: 1 }), { input: 1, output: 1, ...noRates }).complete).toBe(true);
    expect(costFromRates(tokens({ input: null, output: 1 }), { input: 1, output: 1, ...noRates })).toMatchObject({ complete: false });
    expect(costFor({ model: undefined, local: false, tokens: tokens({ input: 10, output: 1 }), at: AT })).toMatchObject({ basis: "unpriced", usd: null, complete: false });
  });

  it("charges nothing for a local model without a price, and prices one the user gave rates", () => {
    expect(costFor({ model: undefined, local: true, tokens: tokens({ input: 10_000, output: null }), at: AT })).toMatchObject({ basis: "local", usd: 0, complete: true });
    expect(costFor({ model: { price: { input: 0.01, output: 0.02 } }, local: true, tokens: tokens({ input: 1_000_000, output: 1_000_000 }), at: AT })).toMatchObject({ basis: "catalog", usd: 0.03 });
  });

  it("uses the higher rate when a price override sits above a bundled cliff", () => {
    const catalog = new Catalog({
      bundled: { version: 1, models: { "acme/big": { price: { input: 3, output: 15 }, cliffs: [{ aboveInputTokens: 200_000, scope: "request", input: 6, output: 22.5 }] } } },
      user: { version: 1, models: { "acme/big": { price: { input: 8, output: 15 } } } },
    });
    const merged = catalog.model("acme/big");
    const at200k = costFor({ model: merged, local: false, tokens: tokens({ input: 200_000 }), at: AT });
    const past = costFor({ model: merged, local: false, tokens: tokens({ input: 200_001 }), at: AT });
    expect(rateOf(past, "input")).toBe(8);
    expect(past.usd ?? 0).toBeGreaterThan(at200k.usd ?? 0);
    expect(catalog.problems()).toEqual([expect.stringContaining("acme/big (user layer): the cliff above 200000 tokens lowers the input rate")]);
  });

  it("recomputes a call's cost exactly from its stored price snapshot", () => {
    const catalog = new Catalog({ bundled: { version: 1, providers: { acme: { sdk: "anthropic" } }, models: { "acme/big": model } } });
    const call = priceCall({
      catalog,
      workspaceHash: null,
      usage: { at: AT.toISOString(), sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", step: 1, model: "acme/big", provider: "acme", finishReason: "stop", incomplete: false, latencyMs: 10, providerCostUsd: null, raw: null, ...tokens({ input: 5000, cacheRead: 300_000, output: 800 }) },
    });
    expect(call.priceSnapshot).not.toBeNull();
    expect(costFromSnapshot({ pricing: call.priceSnapshot?.pricing ?? "", local: false, tokens: call.tokens, at: call.at })).toEqual(call.cost);
  });
});

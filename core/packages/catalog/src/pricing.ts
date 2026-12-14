import type { CatalogModel, Cliff, Price, ScheduleWindow } from "./schema.ts";

/** USD per million tokens, after the cliff and the time-of-day multiplier are applied. */
export interface Rates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number | undefined;
  readonly cacheWrite5m: number | undefined;
  readonly cacheWrite1h: number | undefined;
  readonly reasoning: number | undefined;
}

export interface EffectivePrice {
  readonly rates: Rates;
  /** The cliff that applied (it applies to the whole request, not only the tokens above it). */
  readonly cliff: Cliff | undefined;
  /** The time-of-day multiplier that applied (1 outside every window). */
  readonly multiplier: number;
  readonly window: ScheduleWindow | undefined;
}

/** Minutes since local midnight in `tz`. */
export function minutesIn(tz: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return hour * 60 + minute;
}

const toMinutes = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** Whether `at` falls in [from, to) in the window's time zone. A window whose end is before its start runs past midnight. */
export function inWindow(window: ScheduleWindow, at: Date): boolean {
  const now = minutesIn(window.tz, at);
  const from = toMinutes(window.from);
  const to = toMinutes(window.to);
  if (from === to) return true; // all day
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** The highest cliff the request is above. Cliffs are checked against the request's whole input, cached tokens included. */
export function selectCliff(cliffs: readonly Cliff[] | undefined, inputTokens: number): Cliff | undefined {
  let chosen: Cliff | undefined;
  for (const cliff of cliffs ?? []) {
    if (inputTokens > cliff.aboveInputTokens && (!chosen || cliff.aboveInputTokens > chosen.aboveInputTokens)) chosen = cliff;
  }
  return chosen;
}

/**
 * Reprice every rate for a request above `cliff`. The cliff applies to the whole request, so the
 * cache rates follow the input rate's change (unless the cliff names a cache-read rate) and a
 * separate reasoning rate follows the output rate's change, the way Anthropic and Gemini bill
 * long-context requests.
 */
function applyCliff(price: Price, cliff: Cliff | undefined): Price {
  if (!cliff) return price;
  const input = cliff.input ?? price.input * (cliff.inputMultiplier ?? 1);
  const output = cliff.output ?? price.output * (cliff.outputMultiplier ?? 1);
  // How much the cliff changed the rate; 1 when that's undefined (a zero or vanishingly small base rate).
  const ratio = (after: number, before: number) => {
    const change = before === 0 ? 1 : after / before;
    return Number.isFinite(change) ? change : 1;
  };
  const inputRatio = ratio(input, price.input);
  const outputRatio = ratio(output, price.output);
  const scaled = (value: number | undefined, ratio: number) => (value === undefined ? undefined : value * ratio);
  const cacheRead = cliff.cacheRead ?? scaled(price.cacheRead, inputRatio);
  const cacheWrite5m = scaled(price.cacheWrite5m, inputRatio);
  const cacheWrite1h = scaled(price.cacheWrite1h, inputRatio);
  const reasoning = scaled(price.reasoning, outputRatio);
  return {
    ...price,
    input,
    output,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite5m === undefined ? {} : { cacheWrite5m }),
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

const PRICE_RATES = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h", "reasoning"] as const;

/** The higher of each rate; a rate only one side has is kept. */
function higherRates(a: Price, b: Price): Price {
  const merged: Price = { ...a, input: Math.max(a.input, b.input), output: Math.max(a.output, b.output) };
  for (const rate of PRICE_RATES) {
    const left = a[rate];
    const right = b[rate];
    const value = left === undefined ? right : right === undefined ? left : Math.max(left, right);
    if (value !== undefined) merged[rate] = value;
  }
  return merged;
}

/**
 * The price for a request of `inputTokens`: every cliff it's above applies in turn, and no rate
 * ever drops below the base price or a lower cliff's. The published catalog never has cliffs
 * that lower a rate (`catalog:check`), but a user's price override on top of bundled cliffs
 * can; then the higher rate wins, so a longer request never costs less than a shorter one.
 * `cliffProblems` reports such models.
 */
function cliffPrice(price: Price, cliffs: readonly Cliff[] | undefined, inputTokens: number): Price {
  const applicable = (cliffs ?? []).filter((cliff) => inputTokens > cliff.aboveInputTokens).sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
  let priced = price;
  for (const cliff of applicable) priced = higherRates(priced, applyCliff(price, cliff));
  return priced;
}

/** Where a model's cliffs would lower a rate below the base price or a lower cliff's. Empty when they don't. */
export function cliffProblems(model: Pick<CatalogModel, "price" | "cliffs">): string[] {
  const cliffs = [...(model.cliffs ?? [])].sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
  if (cliffs.length === 0) return [];
  if (!model.price) return ["has price cliffs but no base price"];
  const problems: string[] = [];
  let previous = { label: "the base price", price: model.price };
  for (const cliff of cliffs) {
    const current = { label: `the cliff above ${cliff.aboveInputTokens} tokens`, price: applyCliff(model.price, cliff) };
    for (const rate of PRICE_RATES) {
      const before = previous.price[rate];
      const after = current.price[rate];
      if (before !== undefined && after !== undefined && after < before) problems.push(`${current.label} lowers the ${rate} rate (${before} in ${previous.label}, ${after} above it)`);
    }
    previous = current;
  }
  return problems;
}

/**
 * The rates for one request to `model`: its base price, then the cliff for the request's total
 * input, then the time-of-day multiplier at `at`. Undefined when the catalog has no price.
 */
export function effectivePrice(model: CatalogModel, request: { readonly inputTokens: number; readonly at: Date }): EffectivePrice | undefined {
  if (!model.price) return undefined;
  const cliff = selectCliff(model.cliffs, request.inputTokens);
  const priced = cliffPrice(model.price, model.cliffs, request.inputTokens);
  const window = model.schedule?.find((candidate) => inWindow(candidate, request.at));
  const multiplier = window?.multiplier ?? 1;
  const scale = (value: number | undefined) => (value === undefined ? undefined : value * multiplier);
  return {
    rates: {
      input: priced.input * multiplier,
      output: priced.output * multiplier,
      cacheRead: scale(priced.cacheRead),
      cacheWrite5m: scale(priced.cacheWrite5m),
      cacheWrite1h: scale(priced.cacheWrite1h),
      reasoning: scale(priced.reasoning),
    },
    cliff,
    multiplier,
    window,
  };
}

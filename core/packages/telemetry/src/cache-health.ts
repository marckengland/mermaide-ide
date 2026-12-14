/**
 * Prompt-cache health for one session (R15.6, design: "Cache hit rate"): the hit rate over its
 * last calls, and when it's under 50%, the likely reason.
 */

/** The cache warning's threshold. */
export const CACHE_WARNING_BELOW = 0.5;
/** How many recent calls the rate covers. */
export const CACHE_WINDOW_CALLS = 20;
/** Default prompt-cache lifetime (Anthropic's 5 minutes; other providers keep prefixes at least this long). */
const DEFAULT_TTL_MS = 5 * 60_000;
const LONG_TTL_MS = 60 * 60_000;

/** The fields of a stored call that cache health reads, oldest first. */
export interface CacheCall {
  readonly tsMs: number;
  readonly model: string;
  readonly input: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite5m: number | null;
  readonly cacheWrite1h: number | null;
  readonly latencyMs: number | null;
}

/**
 * - `ttl_expiry`: calls came after an idle gap longer than the cache lifetime.
 * - `model_switch`: the model changed between calls, and each model has its own cache.
 * - `prefix_churn`: neither, so the start of the prompt changed between calls.
 * - `not_reported`: the provider doesn't report cache reads, so the rate is unknown.
 */
export type CacheCause = "ttl_expiry" | "model_switch" | "prefix_churn" | "not_reported";

export interface CacheHealth {
  readonly calls: number;
  /** Null when no call in the window reported cache reads. */
  readonly rate: number | null;
  readonly warning: boolean;
  readonly cause: CacheCause | null;
  /** Calls in the window that missed the cache after an idle gap, or right after a model switch. */
  readonly idleMisses: number;
  readonly switchMisses: number;
}

const inputOf = (call: CacheCall) => (call.input ?? 0) + (call.cacheRead ?? 0) + (call.cacheWrite5m ?? 0) + (call.cacheWrite1h ?? 0);

/** A call "missed" when under half its input came from the cache (the first call of a session always misses). */
const missed = (call: CacheCall) => {
  const total = inputOf(call);
  return total > 0 && (call.cacheRead ?? 0) / total < CACHE_WARNING_BELOW;
};

export function cacheHealth(calls: readonly CacheCall[]): CacheHealth {
  const window = calls.slice(-CACHE_WINDOW_CALLS);
  const reporting = window.filter((call) => call.cacheRead !== null);
  const total = reporting.reduce((sum, call) => sum + inputOf(call), 0);
  const rate = reporting.length === 0 || total === 0 ? null : reporting.reduce((sum, call) => sum + (call.cacheRead ?? 0), 0) / total;
  let idleMisses = 0;
  let switchMisses = 0;
  for (let index = 1; index < window.length; index++) {
    const previous = window[index - 1];
    const call = window[index];
    if (!previous || !call || call.cacheRead === null || !missed(call)) continue;
    // A 1-hour write means the prefix was cached for an hour.
    const ttl = (previous.cacheWrite1h ?? 0) > 0 ? LONG_TTL_MS : DEFAULT_TTL_MS;
    const gap = call.tsMs - (call.latencyMs ?? 0) - previous.tsMs;
    if (call.model !== previous.model) switchMisses++;
    else if (gap > ttl) idleMisses++;
  }
  const warning = rate !== null && window.length > 1 && rate < CACHE_WARNING_BELOW;
  let cause: CacheCause | null = null;
  if (window.length > 0 && reporting.length === 0) cause = "not_reported";
  else if (warning) cause = switchMisses > 0 && switchMisses >= idleMisses ? "model_switch" : idleMisses > 0 ? "ttl_expiry" : "prefix_churn";
  return { calls: window.length, rate, warning, cause, idleMisses, switchMisses };
}

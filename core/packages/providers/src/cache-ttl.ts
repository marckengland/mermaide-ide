/** Anthropic's default cache lifetime. A cache entry's timer restarts each time a request reads it. */
export const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

/**
 * Picks Anthropic's cache TTL per session (design: "Prompt caching"): 5 minutes by default, and
 * 1 hour once the session has gone longer than 5 minutes between two model calls. A session that
 * idles like that would otherwise pay a full cache write after every pause; 1-hour writes cost
 * more (2x input instead of 1.25x) but survive the next pause. The switch sticks for the session,
 * since the idle pattern that triggered it (a person reading and thinking) tends to repeat.
 *
 * The gap is measured between request starts, because that's when the provider reads the cache
 * and restarts its timer. Sessions are forgotten least-recently-used first past `maxSessions`.
 */
export class CacheTtlPolicy {
  readonly #clock: () => number;
  readonly #maxSessions: number;
  readonly #idleMs: number;
  readonly #sessions = new Map<string, { lastStart: number; long: boolean }>();

  constructor(options: { readonly clock?: () => number; readonly maxSessions?: number; readonly idleMs?: number } = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#maxSessions = options.maxSessions ?? 1000;
    this.#idleMs = options.idleMs ?? DEFAULT_CACHE_TTL_MS;
  }

  /** The TTL for a call that starts now, recording the start. */
  begin(sessionId: string): "5m" | "1h" {
    const now = this.#clock();
    const previous = this.#sessions.get(sessionId);
    const long = previous !== undefined && (previous.long || now - previous.lastStart > this.#idleMs);
    // Re-insert so the map's order is least recently used first.
    this.#sessions.delete(sessionId);
    this.#sessions.set(sessionId, { lastStart: now, long });
    while (this.#sessions.size > this.#maxSessions) {
      const oldest = this.#sessions.keys().next();
      if (oldest.done) break;
      this.#sessions.delete(oldest.value);
    }
    return long ? "1h" : "5m";
  }
}

import { APICallError } from "@ai-sdk/provider";
import { toProviderError, type ProviderError } from "@mermaide/engine";

/**
 * Phrases providers use for "the request is bigger than the context window". Collected from
 * the providers' docs and error payloads; any match makes the error `context_window_exceeded`,
 * which the recovery ladder answers by compacting instead of retrying.
 */
const CONTEXT_OVERFLOW = [
  /context[_ ]length[_ ]exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /exceeds? (the )?(model'?s? )?context (window|length)/i,
  /input (is )?too long/i,
  /too many (input )?tokens/i,
  /request (entity )?too large.*tokens/i,
  /reduce the length of the messages/i,
  /input token count.*exceeds/i,
];

export const isContextOverflow = (text: string): boolean => CONTEXT_OVERFLOW.some((pattern) => pattern.test(text));

/**
 * `Retry-After` as milliseconds from now: delta-seconds or an HTTP date, plus the
 * `retry-after-ms` header some providers send. Undefined when absent or unreadable. Codex keeps
 * this as an absolute deadline; the ladder turns it back into a delay when it waits.
 */
export function retryAfterMs(headers: Record<string, string> | undefined, now: number = Date.now()): number | undefined {
  if (!headers) return undefined;
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const ms = Number(lower["retry-after-ms"]);
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const value = lower["retry-after"];
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Longest wait we honor from a provider; past this, move on to the next model instead. */
export const MAX_RETRY_AFTER_MS = 60_000;

/** Map anything a provider call threw onto the engine's ProviderError classes. */
export function classifyProviderError(error: unknown): ProviderError {
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const body = `${error.message} ${error.responseBody ?? ""}`;
    const after = retryAfterMs(error.responseHeaders);
    const base = { message: error.message, ...(status === undefined ? {} : { status }), ...(after === undefined ? {} : { retryAfterMs: Math.min(after, MAX_RETRY_AFTER_MS) }) };
    if (isContextOverflow(body)) return { ...base, class: "context_window_exceeded", retryable: false };
    if (status === 401 || status === 403) return { ...base, class: "auth", retryable: false };
    if (status === 429) return { ...base, class: "rate_limit", retryable: true };
    // 529 is Anthropic's "overloaded"; 408 and 409 are transient on several providers.
    if (status !== undefined && (status >= 500 || status === 408 || status === 409)) return { ...base, class: "server", retryable: true };
    if (status !== undefined && status >= 400) return { ...base, class: "invalid_request", retryable: false };
    return { ...base, class: "network", retryable: error.isRetryable };
  }
  const classified = toProviderError(error);
  if (classified.class === "other" && isContextOverflow(classified.message)) return { ...classified, class: "context_window_exceeded", retryable: false };
  return classified;
}

import type { HistoryMessage, ProviderReplay, ReasoningEffort, SessionId, TurnId } from "@mermaide/protocol";

/**
 * Error classes the recovery ladder acts on. Provider adapters (task 2.x) map each
 * provider's errors onto these.
 */
export type ProviderErrorClass =
  | "auth"
  | "context_window_exceeded"
  | "rate_limit"
  | "server"
  | "network"
  | "timeout"
  | "invalid_request"
  | "other";

export interface ProviderError {
  readonly class: ProviderErrorClass;
  readonly retryable: boolean;
  readonly message: string;
  /** HTTP status, when there was one. */
  readonly status?: number;
  /** How long the provider asked us to wait (`Retry-After`), already capped. */
  readonly retryAfterMs?: number;
}

/** Thrown by a model client when the provider fails. Anything else thrown is classified by `toProviderError`. */
export class ProviderFailure extends Error {
  override readonly name = "ProviderFailure";
  readonly detail: ProviderError;
  constructor(detail: ProviderError) {
    super(detail.message);
    this.detail = detail;
  }
}

export type FinishReason = "stop" | "tool-calls" | "max-tokens" | "error";

export interface ModelTokenLogprob {
  readonly token: string;
  readonly logprob: number;
  readonly alternatives: readonly { readonly token: string; readonly logprob: number }[];
}

export type ModelEvent =
  | { readonly type: "text-delta"; readonly text: string }
  /** The model's thinking, when the provider returns it (R2.10). Shown to the user, never sent back. */
  | { readonly type: "reasoning-delta"; readonly text: string }
  /**
   * The current reasoning block ended. `replay` is the provider's data for sending the block
   * back (a signature); the engine stores it with the block.
   */
  | { readonly type: "reasoning-end"; readonly replay?: ProviderReplay }
  | { readonly type: "tool-call"; readonly callId: string; readonly name: string; readonly args: unknown }
  /** Resets the stream-idle timer without adding content (for example a provider ping or a reasoning chunk). */
  | { readonly type: "keepalive" }
  | { readonly type: "finish"; readonly reason: Exclude<FinishReason, "error">; readonly logprobs?: readonly ModelTokenLogprob[] }
  | { readonly type: "error"; readonly error: ProviderError };

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ModelRequest {
  readonly sessionId: SessionId;
  /** The system prompt, kept first and stable so provider prompt caches can reuse it. */
  readonly system?: string;
  /**
   * The system prompt's turn-varying tail (fileMatch and manual steering, nested AGENTS.md),
   * sent after `system` and after its cache breakpoint, so a change here keeps `system` cached.
   */
  readonly systemTurn?: string;
  readonly turnId: TurnId;
  readonly step: number;
  readonly messages: readonly HistoryMessage[];
  readonly tools: readonly ToolSpec[];
  /** The catalog model the session picked; absent means the default role's chain. */
  readonly model?: string;
  /** The reasoning effort the session picked; absent means the provider's default. */
  readonly effort?: ReasoningEffort;
  /** Bounded tool-free operations may request JSON output and token evidence. */
  readonly responseSchema?: Readonly<Record<string, unknown>>;
  readonly maxOutputTokens?: number;
  readonly logprobs?: boolean;
}

/** The engine's view of a model provider. Providers arrive in task 2.x; tests use scripted clients. */
export interface ModelClient {
  /** Called synchronously at transport dispatch, after awaited admission, on every attempt. */
  stream(request: ModelRequest, signal: AbortSignal, beforeDispatch?:()=>void): AsyncIterable<ModelEvent>;
}

const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET"]);

const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  if ("cause" in error) return errorCode(error.cause);
  return undefined;
};

/** Classify anything a model stream threw. Network errors from Node and undici are retryable. */
export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderFailure) return error.detail;
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (code !== undefined && NETWORK_CODES.has(code)) return { class: "network", retryable: true, message: `${code}: ${message}` };
  return { class: "other", retryable: false, message };
}

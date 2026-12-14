// Copyright 2026 Cline Bot Inc.
// SPDX-License-Identifier: Apache-2.0
// Ported from: cline/cline@29896ec7fa8e2dd98805b56c2dae987d59fc9baa sdk/packages/agents/src/agent-runtime.ts
//
// Modified by the Mermaide contributors: the recovery ladder (withProviderErrorRetry,
// isRetryableProviderErrorTurn, abortableDelay, and the max-tokens and context-overflow
// constants and messages) is lifted out of the AgentRuntime class into plain functions
// over Mermaide's StepResult. Provider-executed tool activity isn't modelled yet, so that
// check is left out. Telemetry hooks are removed. The backoff also waits at least as long as
// a provider's Retry-After (after Codex's retry handling).

import type { ProviderError } from "./model.ts";
import type { StepResult } from "./stream.ts";

/**
 * How many times to retry a model call that failed with a transient provider error.
 * The first attempt isn't counted, so 3 means up to 4 requests for one step.
 */
export const PROVIDER_ERROR_MAX_RETRIES = 3;
/** Backoff before the first retry; doubled on each later attempt. */
export const PROVIDER_ERROR_RETRY_BASE_DELAY_MS = 1_000;
/** Upper bound on any single backoff wait. */
export const PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000;

/**
 * How many consecutive steps may end at the output-token limit without a tool call before
 * the turn fails. Each retry nudges the model to be concise. The count resets on any step
 * that makes progress (produces a tool call).
 */
export const MAX_TOKENS_RECOVERY_LIMIT = 3;
export const MAX_TOKENS_RECOVERY_NUDGE =
  "Your previous response was cut off because it reached the model's output-token limit before finishing. Keep responses concise: take one small step at a time, avoid long explanations, and write large files or command output in smaller chunks across multiple tool calls.";
export const MAX_TOKENS_INCOMPLETE_TURN_MESSAGE = "Model reached the maximum output token limit before completing the turn";

export const CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE =
  "The request exceeds the model's context window and there is no conversation history to compact — the system prompt, tools, and current input alone are too large. Reduce attached content or switch to a model with a larger context window.";
export const CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE =
  "The conversation still exceeds the model's context window after compacting it. Start a new session or switch to a model with a larger context window.";
export const CONTEXT_WINDOW_OVERFLOW_NO_RECOVERY_MESSAGE =
  "The conversation exceeds the model's context window. Compact the conversation, start a new session, or switch to a model with a larger context window.";

/** Terminal text for an overflow that can't be recovered, with the provider's own message appended. */
export const overflowMessage = (message: string, providerError: string | undefined): string =>
  providerError?.trim() ? `${message} (provider reported: ${providerError.trim()})` : message;

export const providerRetryDelayMs = (attempt: number): number =>
  Math.min(PROVIDER_ERROR_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), PROVIDER_ERROR_RETRY_MAX_DELAY_MS);

/**
 * True when a step failed with a transient provider error that a retry could fix, and the
 * failed attempt left nothing behind that a second stream would duplicate:
 * - no content at all (text or tool calls): those deltas already reached the UI and can't
 *   be retracted, so re-streaming would show the output twice;
 * - not an auth or context-window failure, which the same request can't fix.
 */
export function isRetryableProviderErrorStep(step: StepResult): step is Extract<StepResult, { kind: "errored" }> {
  if (step.kind !== "errored") return false;
  if (step.text.length > 0 || step.toolCalls.length > 0) return false;
  return isTransientProviderError(step.error);
}

/** A failure the same request could get past: flagged retryable, and not auth or a context overflow whatever the flag says. */
export const isTransientProviderError = (error: ProviderError): boolean =>
  error.retryable && error.class !== "auth" && error.class !== "context_window_exceeded";

/** Sleep for `ms`, rejecting early if `signal` aborts, so a backoff never blocks cancellation. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run `issue`, re-running it with backoff while it returns a step that failed with a
 * retryable provider error, up to PROVIDER_ERROR_MAX_RETRIES times.
 */
export async function withProviderErrorRetry(options: {
  readonly issue: () => Promise<StepResult>;
  readonly signal: AbortSignal;
  readonly onRetry: (retry: { readonly attempt: number; readonly maxRetries: number; readonly delayMs: number; readonly error: ProviderError }) => void;
  /** Replace the delay function in tests. */
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<StepResult> {
  const delay = options.delay ?? abortableDelay;
  let attempt = 0;
  for (;;) {
    const step = await options.issue();
    if (attempt >= PROVIDER_ERROR_MAX_RETRIES || !isRetryableProviderErrorStep(step)) return step;
    attempt += 1;
    // Honor the provider's Retry-After when it asks for longer than our backoff (Codex does the same).
    const delayMs = Math.max(providerRetryDelayMs(attempt), step.error.retryAfterMs ?? 0);
    options.onRetry({ attempt, maxRetries: PROVIDER_ERROR_MAX_RETRIES, delayMs, error: step.error });
    await delay(delayMs, options.signal);
  }
}

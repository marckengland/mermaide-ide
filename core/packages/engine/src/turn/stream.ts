import type { ProviderReplay } from "@mermaide/protocol";
import { toProviderError, type FinishReason, type ModelClient, type ModelRequest, type ProviderError } from "./model.ts";

/** One block of the model's thinking, with the provider's data for sending it back, if any. */
export interface ReasoningBlock {
  readonly text: string;
  readonly replay?: ProviderReplay;
}

export interface StreamedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: unknown;
}

/** What one model call produced. `emitted` is true once any content reached the client. */
export type StepResult =
  | {
      readonly kind: "finished";
      readonly text: string;
      readonly reasoning: readonly ReasoningBlock[];
      readonly toolCalls: readonly StreamedToolCall[];
      readonly finish: Exclude<FinishReason, "error">;
    }
  | {
      readonly kind: "errored";
      readonly text: string;
      readonly reasoning: readonly ReasoningBlock[];
      readonly toolCalls: readonly StreamedToolCall[];
      readonly error: ProviderError;
    }
  | { readonly kind: "aborted"; readonly text: string; readonly reasoning: readonly ReasoningBlock[] };

export interface StreamTimeouts {
  /** Time allowed before the first event arrives (design default 60 s). */
  readonly firstTokenMs: number;
  /** Time allowed between events once streaming (design default 90 s). */
  readonly idleMs: number;
}

export const DEFAULT_STREAM_TIMEOUTS: StreamTimeouts = { firstTokenMs: 60_000, idleMs: 90_000 };

type Next<T> = { readonly kind: "value"; readonly result: IteratorResult<T> } | { readonly kind: "timeout" } | { readonly kind: "aborted" };

function nextWithin<T>(iterator: AsyncIterator<T>, ms: number, signal: AbortSignal): Promise<Next<T>> {
  // An abort that fired synchronously (for example from an event listener) must not be missed.
  if (signal.aborted) return Promise.resolve({ kind: "aborted" });
  return new Promise<Next<T>>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve({ kind: "timeout" });
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve({ kind: "aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (result) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve({ kind: "value", result });
      },
      (error: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

const seconds = (ms: number): string => (ms < 1000 ? `${ms}ms` : `${ms / 1000}s`);

/**
 * Run one model call with the time-to-first-token and stream-idle timeouts.
 * The provider gets its own AbortSignal, linked to the turn's, so a timeout cancels the
 * provider request without aborting the turn. Errors never throw; they come back as
 * `errored` so the recovery ladder can decide what to do.
 */
export async function streamModelStep(options: {
  readonly model: ModelClient;
  readonly beforeDispatch?:()=>void;
  readonly onStarted?:()=>void;
  readonly request: ModelRequest;
  readonly signal: AbortSignal;
  readonly timeouts: StreamTimeouts;
  readonly onText: (delta: string) => void;
  readonly onReasoning?: (delta: string) => void;
}): Promise<StepResult> {
  const { signal, timeouts } = options;
  if (signal.aborted) return { kind: "aborted", text: "", reasoning: [] };
  const provider = new AbortController();
  const forwardAbort = () => provider.abort(signal.reason);
  signal.addEventListener("abort", forwardAbort, { once: true });
  let text = "";
  const reasoning: ReasoningBlock[] = [];
  /** The block still streaming; closed by `reasoning-end`. */
  let open: { text: string } | undefined;
  const toolCalls: StreamedToolCall[] = [];
  let sawEvent = false,confirmed=false;
  let iterator: AsyncIterator<unknown> | undefined;
  try {
    const stream = options.model.stream(options.request, provider.signal, options.beforeDispatch)[Symbol.asyncIterator]();
    iterator = stream;
    for (;;) {
      const limit = sawEvent ? timeouts.idleMs : timeouts.firstTokenMs;
      const next = await nextWithin(stream, limit, signal);
      if (next.kind === "aborted") return { kind: "aborted", text, reasoning };
      if (next.kind === "timeout") {
        const message = sawEvent ? `No data from the model for ${seconds(timeouts.idleMs)}` : `No response from the model within ${seconds(timeouts.firstTokenMs)}`;
        return { kind: "errored", text, reasoning, toolCalls, error: { class: "timeout", retryable: true, message } };
      }
      if (next.result.done) {
        if (signal.aborted) return { kind: "aborted", text, reasoning };
        // The stream closed without a finish event: the connection was cut.
        return { kind: "errored", text, reasoning, toolCalls, error: { class: "network", retryable: true, message: "The model stream ended before it finished" } };
      }
      const event = next.result.value;
      if(!confirmed&&event.type!=="keepalive"&&event.type!=="error"){confirmed=true;options.onStarted?.();}
      sawEvent = true;
      switch (event.type) {
        case "text-delta":
          if (event.text.length > 0) {
            text += event.text;
            options.onText(event.text);
          }
          break;
        case "tool-call":
          // History requires both; a malformed call is a provider bug, not something to store.
          if (event.callId.trim() === "" || event.name.trim() === "") {
            return {
              kind: "errored",
              text,
              reasoning,
              toolCalls,
              error: { class: "invalid_request", retryable: false, message: "The model sent a tool call without an id or a name" },
            };
          }
          toolCalls.push({ callId: event.callId, name: event.name, args: event.args });
          break;
        case "reasoning-delta":
          if (event.text.length > 0) {
            if (!open) {
              open = { text: "" };
              reasoning.push(open);
            }
            open.text += event.text;
            options.onReasoning?.(event.text);
          }
          break;
        case "reasoning-end": {
          // A block with replay data but no text (redacted thinking) is kept, so it can be sent back.
          const index = open ? reasoning.indexOf(open) : -1;
          const block: ReasoningBlock = { text: open?.text ?? "", ...(event.replay ? { replay: event.replay } : {}) };
          if (index >= 0) reasoning[index] = block;
          else if (event.replay) reasoning.push(block);
          open = undefined;
          break;
        }
        case "keepalive":
          break;
        case "finish":
          return { kind: "finished", text, reasoning, toolCalls, finish: event.reason };
        case "error":
          return { kind: "errored", text, reasoning, toolCalls, error: event.error };
        default: {
          const _exhaustive: never = event;
          return _exhaustive;
        }
      }
    }
  } catch (error) {
    if (signal.aborted) return { kind: "aborted", text, reasoning };
    return { kind: "errored", text, reasoning, toolCalls, error: toProviderError(error) };
  } finally {
    signal.removeEventListener("abort", forwardAbort);
    // Cancel the provider request if it's still open. Don't await return(): a hung
    // provider would hang the turn with it.
    provider.abort();
    if (iterator?.return) iterator.return().catch(() => undefined);
  }
}

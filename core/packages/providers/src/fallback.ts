import { ProviderFailure, isTransientProviderError, type ModelClient, type ModelEvent, type ModelRequest, type ProviderError } from "@mermaide/engine";

export interface FallbackDecision {
  readonly from: string;
  readonly to: string;
  /** `fallback:<error class>`, as the router records it (design: "Retries and fallback"). */
  readonly reason: string;
  readonly error: ProviderError;
}

/**
 * A role's model chain as one ModelClient (R12.5). A model that fails before sending anything,
 * with an error a retry could fix (rate limit, overload, 5xx, network), hands the request to
 * the next model. The engine's recovery ladder wraps the whole chain, so each model gets one try
 * per ladder attempt. Once any content has been streamed, the failure is final: switching
 * models mid-answer would duplicate or contradict what the user already saw.
 */
export class FallbackModelClient implements ModelClient {
  readonly #chain: readonly { readonly id: string; readonly client: ModelClient }[];
  readonly #onFallback: (decision: FallbackDecision) => void;

  constructor(chain: readonly { readonly id: string; readonly client: ModelClient }[], onFallback: (decision: FallbackDecision) => void = () => undefined) {
    if (chain.length === 0) throw new RangeError("A fallback chain needs at least one model");
    this.#chain = chain;
    this.#onFallback = onFallback;
  }

  async *stream(request: ModelRequest, signal: AbortSignal, beforeDispatch?:()=>void): AsyncIterable<ModelEvent> {
    for (let index = 0; index < this.#chain.length; index++) {
      const current = this.#chain[index];
      const next = this.#chain[index + 1];
      if (!current) return;
      let emitted = false;
      try {
        for await (const event of current.client.stream(request, signal, beforeDispatch)) {
          if (event.type === "error") {
            if (!emitted && next && isTransientProviderError(event.error) && !signal.aborted) throw new ProviderFailure(event.error);
            yield event;
            return;
          }
          if (event.type !== "keepalive") emitted = true;
          yield event;
        }
        return;
      } catch (error) {
        const detail = error instanceof ProviderFailure ? error.detail : undefined;
        if (emitted || !next || !detail || !isTransientProviderError(detail) || signal.aborted) throw error;
        this.#onFallback({ from: current.id, to: next.id, reason: `fallback:${detail.class}`, error: detail });
      }
    }
  }
}

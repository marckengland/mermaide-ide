import { ProviderFailure, type ModelClient, type ModelEvent, type ModelRequest } from "@mermaide/engine";
import { FallbackModelClient, type FallbackDecision } from "./fallback.ts";
import type { Result } from "@mermaide/protocol";

export interface ModelClientFactory { client(model: string): Promise<Result<ModelClient, { readonly message: string }>> }

/**
 * The model chain for the `default` role, resolved at each call so a key added in Settings or
 * an edit to `~/.mermaide/models.yaml` applies to the next turn without a restart. Models
 * without credentials are skipped (design: "Only usable models"). The full router (roles per
 * task, auto routing) replaces this in M6.
 */
export class DefaultModelClient implements ModelClient {
  readonly #factory: ModelClientFactory;
  readonly #chain: (request: ModelRequest) => readonly string[] | Promise<readonly string[]>;
  readonly #onFallback: (decision: FallbackDecision) => void;

  constructor(options: { readonly factory: ModelClientFactory; readonly chain: (request: ModelRequest) => readonly string[] | Promise<readonly string[]>; readonly onFallback?: (decision: FallbackDecision) => void }) {
    this.#factory = options.factory;
    this.#chain = options.chain;
    this.#onFallback = options.onFallback ?? (() => undefined);
  }

  async *stream(request: ModelRequest, signal: AbortSignal, beforeDispatch?:()=>void): AsyncIterable<ModelEvent> {
    // A model the session picked (R2.10) replaces the role's chain: the user chose it, so no fallback to another.
    const ids = request.model === undefined ? await this.#chain(request) : [request.model];
    if (ids.length === 0) {
      throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "No model is set for the default role. Add one under roles.default in ~/.mermaide/models.yaml, or set MERMAIDE_DEFAULT_MODEL." });
    }
    const usable: { id: string; client: ModelClient }[] = [];
    const problems: string[] = [];
    for (const id of ids) {
      const client = await this.#factory.client(id);
      if (client.ok) usable.push({ id, client: client.value });
      else problems.push(`${id}: ${client.error.message}`);
    }
    if (usable.length === 0) throw new ProviderFailure({ class: "auth", retryable: false, message: `No usable model ${request.model === undefined ? "for the default role" : "for this session"}. ${problems.join(" ")}` });
    yield* new FallbackModelClient(usable, this.#onFallback).stream(request, signal, beforeDispatch);
  }
}

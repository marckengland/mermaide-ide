import { randomUUID } from "node:crypto";
import type { JSONValue, LanguageModelV4, LanguageModelV4StreamPart, SharedV4ProviderMetadata } from "@ai-sdk/provider";
import { ProviderFailure, type ModelClient, type ModelEvent, type ModelRequest } from "@mermaide/engine";
import { ProviderReplay, type ReasoningEffort } from "@mermaide/protocol";
import { classifyProviderError } from "./errors.ts";
import { fromWireToolName, normalizeSchema, toPrompt, toTools, type PromptCache } from "./messages.ts";
import { normalizeMessages, type ModelTarget, type ProviderSdk } from "./quirks.ts";
import { ThinkFilter } from "./think-filter.ts";
import { DecisionLogprobs } from "./decision-logprobs.ts";
import { parseToolArguments } from "./tool-args.ts";
import { interpretToolCalls, shimHistory, shimSystemPrompt, type ToolInterpreter } from "./tool-shim.ts";

/** What a stream's `finish` part reported, kept for usage capture (task 2.5). */
export interface FinishInfo {
  readonly usage: Extract<LanguageModelV4StreamPart, { type: "finish" }>["usage"];
  readonly finishReason: Extract<LanguageModelV4StreamPart, { type: "finish" }>["finishReason"];
  readonly providerMetadata: Extract<LanguageModelV4StreamPart, { type: "finish" }>["providerMetadata"];
  /** From sending the request to the finish part, in milliseconds. */
  readonly latencyMs: number;
}

/** One request's budget lease. Implementations must honor cancellation while preparing. */
export interface ProviderAdmission {
  readonly maxOutputTokens?: number;
  dispatched(): void;
  finish(info: FinishInfo, receipt: unknown): void;
  close(): void;
}

export interface ProviderClientOptions {
  /** Makes the AI SDK model for one call; `sessionId` goes into the egress audit log. */
  readonly model: (context: { readonly sessionId: string; readonly request: ModelRequest; readonly signal: AbortSignal }) => LanguageModelV4;
  /** Where the prompt goes, for the per-provider message fixes in quirks.ts. */
  readonly target?: ModelTarget;
  /** Prompt-cache breakpoints for this call (Anthropic TTL is chosen per session). */
  readonly cache?: (request: ModelRequest) => PromptCache | undefined;
  /** Strip `<think>` blocks out of the text (for models that inline reasoning). */
  readonly thinkTags?: boolean;
  /**
   * For models without reliable native tool calls (R12.9): describe the tools in the system
   * prompt, send none, and parse the calls out of the reply text (tool-shim.ts). The reply is
   * held back until it's complete, since it may be a tool call.
   */
  readonly toolShim?: boolean;
  /** The shim's third stage, when the parsers find nothing. */
  readonly toolInterpreter?: ToolInterpreter;
  readonly maxOutputTokens?: number;
  /** The reasoning efforts the catalog lists for this model (`capabilities.reasoning`). Other efforts are ignored. */
  readonly reasoningLevels?: readonly ReasoningEffort[];
  /** The SDK behind the model, for the provider options that make it return its thinking. */
  readonly sdk?: ProviderSdk;
  /** The catalog says this model can't read images; they're sent as a note instead. */
  readonly withoutImages?: boolean;
  readonly onHeaders?: (headers: Readonly<Record<string, string>>) => void;
  readonly onFinish?: (info: FinishInfo, request: ModelRequest) => unknown;
  /** Admission runs on every attempt, including retries on an already-created client. */
  readonly prepare?: (request: ModelRequest, signal: AbortSignal) => Promise<ProviderAdmission | undefined>;
}

/**
 * The engine's ModelClient on an AI SDK provider model (`doStream`, so the engine's own
 * recovery ladder is the only retry layer). Maps stream parts to engine events, repairs tool
 * arguments, and turns every failure into a classified ProviderFailure.
 */
export class ProviderModelClient implements ModelClient {
  readonly #options: ProviderClientOptions;

  constructor(options: ProviderClientOptions) {
    this.#options = options;
  }

  #recordHeaders(raw: unknown): void {
    if (!this.#options.onHeaders || typeof raw !== "object" || raw === null) return;
    try {
      const source = raw instanceof Headers ? raw : new Headers(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      const clean: Record<string, string> = {};
      for (const name of ["requests", "tokens", "project-tokens"]) for (const field of ["limit", "remaining", "reset"]) {
        const key = `x-ratelimit-${field}-${name}`, value = source.get(key); if (value !== null && value.length <= 200) clean[key] = value;
      }
      for (const name of ["requests", "tokens", "input-tokens", "output-tokens"]) for (const field of ["limit", "remaining", "reset"]) {
        const key = `anthropic-ratelimit-${name}-${field}`, value = source.get(key); if (value !== null && value.length <= 200) clean[key] = value;
      }
      if (Object.keys(clean).length) this.#options.onHeaders(clean);
    } catch { /* Optional local observations cannot fail a primary call. */ }
  }

  async *stream(request: ModelRequest, signal: AbortSignal, beforeDispatch?:()=>void): AsyncIterable<ModelEvent> {
    if (request.maxOutputTokens !== undefined && (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)) throw new Error("The output bound must be a positive integer");
    let admission: ProviderAdmission | undefined;
    let closed = false;
    try {
    if (this.#options.prepare) {
      const pending = this.#options.prepare(request, signal).then(
        value => { admission = value; if (closed) value?.close(); return { kind: "ready" as const, value }; },
        error => ({ kind: "error" as const, error }),
      );
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = new Promise<{ kind: "waiting" }>(resolve => { timer = setTimeout(() => resolve({ kind: "waiting" }), 5000); });
        const next = await Promise.race([pending, tick]);
        clearTimeout(timer);
        if (next.kind === "waiting") { yield { type: "keepalive" }; continue; }
        if (next.kind === "error") throw next.error;
        admission = next.value;
        break;
      }
    }
    signal.throwIfAborted();
    const admittedCap = admission?.maxOutputTokens;
    if (admittedCap !== undefined && (!Number.isSafeInteger(admittedCap) || admittedCap < 1)) throw new Error("Budget admission requires a positive output bound");
    const caps = [admittedCap, this.#options.maxOutputTokens, request.maxOutputTokens].filter((cap): cap is number => cap !== undefined);
    const maxOutputTokens = caps.length ? Math.min(...caps) : undefined;
    const model = this.#options.model({ sessionId: request.sessionId, request, signal });
    const shim = this.#options.toolShim === true && request.tools.length > 0;
    const cache = this.#options.cache?.(request);
    const system = shim ? shimSystemPrompt(request.system ?? "", request.tools) : request.system;
    const history = shim ? shimHistory(request.messages) : request.messages;
    const replayFor = REPLAY_KEYS[this.#options.sdk ?? "openai-compatible"] ?? [];
    const built = toPrompt(system, history, { ...(cache ? { cache } : {}), ...(request.systemTurn ? { systemTurn: request.systemTurn } : {}), ...(replayFor.length > 0 ? { replayReasoning: replayFor } : {}), ...(this.#options.withoutImages ? { withoutImages: true } : {}) });
    const prompt = this.#options.target ? normalizeMessages(built, this.#options.target) : built;
    const started = performance.now();
    const effort = request.effort !== undefined && this.#options.reasoningLevels?.includes(request.effort) ? request.effort : undefined;
    const logprobs = request.logprobs ? new DecisionLogprobs() : undefined;
    let logText = "";
    const providerOptions = (effort ? thinkingVisible(this.#options.sdk).providerOptions : undefined) ?? {};
    if (request.logprobs) {
      const sdk = this.#options.sdk ?? "openai-compatible";
      if (sdk === "openai" || sdk === "azure") providerOptions[sdk] = { ...providerOptions[sdk], logprobs: 20 };
      else if (sdk !== "anthropic" && sdk !== "google" && sdk !== "amazon-bedrock") {
        const name = this.#options.target?.providerId ?? "openai-compatible";
        providerOptions[name] = { ...providerOptions[name], logprobs: true, top_logprobs: 20 };
      }
    }
    let result;
    try {
      beforeDispatch?.();
      admission?.dispatched();
      result = await model.doStream({
        prompt,
        ...(request.tools.length > 0 && !shim ? { tools: toTools(request.tools, cache ? { cache } : {}), toolChoice: { type: "auto" as const } } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(effort ? { reasoning: sdkReasoning(effort) } : {}),
        ...(Object.keys(providerOptions).length ? { providerOptions } : {}),
        ...(request.responseSchema ? { responseFormat: { type: "json" as const, schema: normalizeSchema(request.responseSchema), name: "mermaide_decision" } } : {}),
        ...(request.logprobs ? { includeRawChunks: true } : {}),
        abortSignal: signal,
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && "responseHeaders" in error) this.#recordHeaders(error.responseHeaders);
      throw new ProviderFailure(classifyProviderError(error));
    }
    this.#recordHeaders(result.response?.headers);

    const think = this.#options.thinkTags ? new ThinkFilter() : undefined;
    // Signed or redacted thinking, for the providers that need it back (see `replayKeys`).
    const replayKeys = REPLAY_KEYS[this.#options.sdk ?? "openai-compatible"] ?? [];
    let replay: ProviderReplay = {};
    // In shim mode the reply text is collected here and parsed at the end.
    let held = "";
    let produced = false;
    const reader = result.stream.getReader();
    try {
      for (;;) {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch (error) {
          throw new ProviderFailure(classifyProviderError(error));
        }
        if (next.done) return;
        const part = next.value;
        switch (part.type) {
          case "raw":
            logprobs?.chunk(part.rawValue);
            break;
          case "text-delta": {
            if (logprobs && logText.length <= 128_000) logText += part.delta;
            const split = think ? think.push(part.delta) : { text: part.delta, reasoning: "" };
            if (split.reasoning) yield { type: "reasoning-delta", text: split.reasoning };
            const text = split.text;
            if (text && shim) {
              held += text;
              yield { type: "keepalive" };
            } else if (text) {
              produced = true;
              yield { type: "text-delta", text };
            } else yield { type: "keepalive" };
            break;
          }
          case "reasoning-start":
            replay = mergeReplay({}, part.providerMetadata, replayKeys);
            yield { type: "keepalive" };
            break;
          case "reasoning-delta":
            // The model's thinking, shown to the user (R2.10); it also keeps the stream-idle timer alive.
            // A signature arrives as an empty delta with provider metadata.
            replay = mergeReplay(replay, part.providerMetadata, replayKeys);
            if (part.delta) yield { type: "reasoning-delta", text: part.delta };
            else yield { type: "keepalive" };
            break;
          case "reasoning-end":
            replay = mergeReplay(replay, part.providerMetadata, replayKeys);
            yield Object.keys(replay).length > 0 ? { type: "reasoning-end", replay } : { type: "reasoning-end" };
            replay = {};
            break;
          case "tool-input-start":
          case "tool-input-delta":
          case "tool-input-end":
          case "text-start":
          case "stream-start":
          case "response-metadata":
            // Progress without content: keeps the stream-idle timer from firing on long reasoning.
            yield { type: "keepalive" };
            break;
          case "text-end":
            if (think) {
              const ended = think.end();
              if (ended.reasoning) yield { type: "reasoning-delta", text: ended.reasoning };
              const rest = ended.text;
              if (rest && shim) held += rest;
              else if (rest) {
                produced = true;
                yield { type: "text-delta", text: rest };
              }
            }
            break;
          case "tool-call": {
            if (part.providerExecuted) break;
            const args = parseToolArguments(part.input);
            produced = true;
            // Unrepairable arguments are passed as the raw string; the tool rejects non-objects.
            yield { type: "tool-call", callId: part.toolCallId, name: fromWireToolName(part.toolName, request.tools), args: args.ok ? args.value : part.input };
            break;
          }
          case "error":
            throw new ProviderFailure(classifyProviderError(part.error));
          case "finish": {
            const finish = { usage: part.usage, finishReason: part.finishReason, providerMetadata: part.providerMetadata, latencyMs: Math.round(performance.now() - started) };
            const receipt = this.#options.onFinish?.(finish, request);
            admission?.finish(finish, receipt);
            const reason = part.finishReason.unified;
            if (reason === "error") throw new ProviderFailure({ class: "server", retryable: true, message: `The provider ended the response with an error (${part.finishReason.raw ?? "no detail"})` });
            let shimCalls = 0;
            if (shim && held) {
              const parsed = await interpretToolCalls(held, request.tools, this.#options.toolInterpreter);
              // A call that failed its schema check stays visible in the reply, so the user sees what the model tried.
              const text = parsed.rejected.length > 0 ? held.trim() : parsed.text;
              if (text) {
                produced = true;
                yield { type: "text-delta", text };
              }
              for (const call of parsed.calls) {
                produced = true;
                shimCalls++;
                yield { type: "tool-call", callId: `shim_${randomUUID()}`, name: call.name, args: call.args };
              }
            }
            // An empty answer is a provider hiccup; retry it (Cline's retry-empty-response).
            if (!produced && reason !== "length") throw new ProviderFailure({ class: "server", retryable: true, message: "The provider returned an empty response" });
            if (reason === "content-filter") throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "The provider stopped the response with its content filter" });
            const evidence = logprobs?.finish(part.providerMetadata, logText);
            yield { type: "finish", reason: reason === "length" ? "max-tokens" : reason === "tool-calls" || shimCalls > 0 ? "tool-calls" : "stop", ...(evidence ? { logprobs: evidence } : {}) };
            return;
          }
          default:
            break;
        }
      }
    } finally {
      reader.releaseLock();
      void result.stream.cancel().catch(() => undefined);
    }
    } finally { closed = true; admission?.close(); }
  }
}

/** The catalog's effort levels on the AI SDK's scale, which tops out at `xhigh`. */
export function sdkReasoning(effort: ReasoningEffort): "low" | "medium" | "high" | "xhigh" {
  switch (effort) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return effort;
    case "max":
      return "xhigh";
    default: {
      const _exhaustive: never = effort;
      return _exhaustive;
    }
  }
}

/** Provider options that make a reasoning model return its thinking (summaries for OpenAI, thoughts for Gemini). */
function thinkingVisible(sdk: ProviderSdk | undefined): { providerOptions?: Record<string, Record<string, JSONValue>> } {
  switch (sdk) {
    case "openai":
      return { providerOptions: { openai: { reasoningSummary: "auto" } } };
    case "google":
      return { providerOptions: { google: { thinkingConfig: { includeThoughts: true } } } };
    default:
      return {};
  }
}

/**
 * The provider-metadata keys whose reasoning must go back to the provider: Anthropic needs the
 * signed (or redacted) thinking block before the tool calls it made, and so does Claude on
 * Bedrock. Other providers don't take reasoning back, so none is kept for them.
 */
export const REPLAY_KEYS: Partial<Record<ProviderSdk, readonly string[]>> = {
  anthropic: ["anthropic"],
  "amazon-bedrock": ["bedrock", "amazonBedrock"],
};

/** Merge the kept keys of a stream part's provider metadata into `replay`, parsed as JSON at the boundary. */
function mergeReplay(replay: ProviderReplay, metadata: SharedV4ProviderMetadata | undefined, keys: readonly string[]): ProviderReplay {
  if (!metadata || keys.length === 0) return replay;
  const merged: Record<string, unknown> = { ...replay };
  for (const key of keys) {
    const value = metadata[key];
    if (value) merged[key] = { ...replay[key], ...value };
  }
  const parsed = ProviderReplay.safeParse(merged);
  return parsed.success ? parsed.data : replay;
}

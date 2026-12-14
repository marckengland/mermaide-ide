import type { LanguageModelV4FunctionTool, LanguageModelV4Message, LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { ToolSpec } from "@mermaide/engine";
import type { ContentPart, HistoryMessage } from "@mermaide/protocol";
import { createHash } from "node:crypto";
import { parseToolArguments } from "./tool-args.ts";

const WIRE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A tool's name as providers accept it (`^[A-Za-z0-9_-]{1,64}$`). Names that already fit are
 * unchanged; others (MCP tools, `mcp:<server>.<tool>`) get their other characters replaced and a
 * short hash of the full name, so two names never share a wire name.
 */
export function wireToolName(name: string): string {
  if (WIRE_NAME.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 55)}_${hash}`;
}

/** The declared tool a wire name stands for; the name itself when none does. */
export const fromWireToolName = (wire: string, tools: readonly Pick<ToolSpec, "name">[]): string => tools.find((tool) => wireToolName(tool.name) === wire)?.name ?? wire;

type ProviderOptions = NonNullable<LanguageModelV4Message["providerOptions"]>;

/**
 * Explicit prompt-cache breakpoints (design: "Prompt caching"):
 * - `anthropic`: `cache_control`, with a 5-minute TTL, or 1 hour for sessions that idle longer
 *   than that between calls (see `CacheTtlPolicy`).
 * - `bedrock`: Converse `cachePoint` blocks, for Claude on Bedrock.
 */
export type PromptCache = { readonly kind: "anthropic"; readonly ttl: "5m" | "1h" } | { readonly kind: "bedrock" };

const cacheMark = (cache: PromptCache): ProviderOptions => {
  switch (cache.kind) {
    case "anthropic":
      return { anthropic: { cacheControl: cache.ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" } } };
    case "bedrock":
      return { bedrock: { cachePoint: { type: "default" } } };
    default: {
      const _exhaustive: never = cache;
      return _exhaustive;
    }
  }
};

export interface PromptOptions {
  readonly cache?: PromptCache;
  /**
   * The system prompt's turn-varying tail (the engine's `systemTurn`). With explicit cache
   * breakpoints it's a second system message after the marked one, so the stable prefix stays
   * cached when it changes; otherwise it's appended to the system text, which keeps the prefix
   * the same for providers that cache prefixes on their own (and for chat templates that take
   * only one system message).
   */
  readonly systemTurn?: string;
  /**
   * Provider-metadata keys whose stored reasoning goes back to the provider (see REPLAY_KEYS in
   * client.ts). Reasoning without replay data for one of these keys is never sent.
   */
  readonly replayReasoning?: readonly string[];
  /**
   * The model can't read images (the catalog says `vision: false`): each image is replaced by a
   * note, so an image in the session's history can't make every later request fail.
   */
  readonly withoutImages?: boolean;
}

/**
 * Engine history → AI SDK prompt. Tool results go in `tool` messages right after the assistant
 * message that made the calls (history-repair guarantees each call has exactly one result),
 * and each result carries its tool's name, which several providers require.
 *
 * With `cache`, breakpoints go after the system prompt, after the tool schemas (see `toTools`;
 * Anthropic only, Bedrock has no tool cache point in the SDK), and on the last user message, so
 * the stable prefix is reused across turns.
 */
export function toPrompt(system: string | undefined, history: readonly HistoryMessage[], options: PromptOptions = {}): LanguageModelV4Prompt {
  const cache = options.cache;
  const prompt: LanguageModelV4Message[] = [];
  const tail = options.systemTurn ?? "";
  if (cache) {
    if (system) prompt.push({ role: "system", content: system, providerOptions: cacheMark(cache) });
    if (tail) prompt.push({ role: "system", content: tail });
  } else {
    const text = system && tail ? `${system}\n\n${tail}` : system || tail;
    if (text) prompt.push({ role: "system", content: text });
  }
  const names = new Map<string, string>();
  for (const message of history) {
    if (message.role === "assistant") {
      const content: Extract<LanguageModelV4Message, { role: "assistant" }>["content"] = [];
      for (const part of message.content) {
        if (part.type === "text" && part.text) content.push({ type: "text", text: part.text });
        else if (part.type === "reasoning") {
          const providerOptions = replayOptions(part.replay, options.replayReasoning);
          if (providerOptions) content.push({ type: "reasoning", text: part.text, providerOptions });
        } else if (part.type === "tool-call") {
          names.set(part.callId, part.name);
          content.push({ type: "tool-call", toolCallId: part.callId, toolName: wireToolName(part.name), input: part.args ?? {} });
        }
      }
      if (content.length > 0) prompt.push({ role: "assistant", content });
      continue;
    }
    // The prompt, then its `#` references and images (R2.6), then any steering text, in stored order.
    const texts = message.content.flatMap((part): Extract<LanguageModelV4Message, { role: "user" }>["content"] => {
      switch (part.type) {
        case "text":
          return part.text ? [{ type: "text", text: part.text }] : [];
        case "reference":
          return [{ type: "text", text: referenceText(part) }];
        case "image":
          if (options.withoutImages) return [{ type: "text", text: `[The image ${part.name} was left out: this model can't read images.]` }];
          return [{ type: "file", mediaType: part.mediaType, filename: part.name, data: { type: "data", data: part.data } }];
        case "reasoning":
        case "tool-call":
        case "tool-result":
          return [];
        default: {
          const _exhaustive: never = part;
          return _exhaustive;
        }
      }
    });
    const results = message.content.flatMap((part) =>
      part.type === "tool-result"
        ? [
            {
              type: "tool-result" as const,
              toolCallId: part.callId,
              toolName: wireToolName(names.get(part.callId) ?? "unknown"),
              output: part.isError ? { type: "error-text" as const, value: part.output } : { type: "text" as const, value: part.output },
            },
          ]
        : [],
    );
    if (results.length > 0) prompt.push({ role: "tool", content: results });
    if (texts.length > 0) prompt.push({ role: "user", content: texts });
  }
  if (cache) {
    for (let index = prompt.length - 1; index >= 0; index--) {
      const message = prompt[index];
      if (message && (message.role === "user" || message.role === "tool")) {
        prompt[index] = { ...message, providerOptions: cacheMark(cache) };
        break;
      }
    }
  }
  return prompt;
}

/** The replay data for the target provider's keys, as provider options; undefined when there's none. */
function replayOptions(replay: Extract<ContentPart, { type: "reasoning" }>["replay"], keys: readonly string[] | undefined): ProviderOptions | undefined {
  if (!replay || !keys) return undefined;
  const picked = Object.fromEntries(keys.flatMap((key) => (replay[key] ? [[key, replay[key]]] : [])));
  return Object.keys(picked).length > 0 ? picked : undefined;
}

const attribute = (value: string): string => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\n/g, " ");

/**
 * A resolved reference as the model sees it: the content inside a tag that says what it is
 * and where it came from. A closing tag inside the content is escaped so it can't end the block early.
 */
export function referenceText(part: Extract<ContentPart, { type: "reference" }>): string {
  const body = part.text.replace(/<\/reference>/gi, "<\\/reference>");
  return `<reference kind="${part.kind}" source="${attribute(part.source)}" label="${attribute(part.label)}"${part.truncated ? ' truncated="true"' : ""}>\n${body}\n</reference>`;
}

/** Engine tool specs → AI SDK function tools, with a cache breakpoint on the last one for Anthropic. */
export function toTools(tools: readonly ToolSpec[], options: PromptOptions = {}): LanguageModelV4FunctionTool[] {
  return tools.map((tool, index) => ({
    type: "function",
    name: wireToolName(tool.name),
    description: tool.description,
    inputSchema: normalizeSchema(tool.inputSchema),
    ...(options.cache?.kind === "anthropic" && index === tools.length - 1 ? { providerOptions: cacheMark(options.cache) } : {}),
  }));
}

/**
 * JSON Schema cleanup that every provider accepts: an object root with `properties`, and no
 * `$schema` or `$id` keys (Gemini and some OpenAI-compatible servers reject them).
 */
export function normalizeSchema(schema: Readonly<Record<string, unknown>>): LanguageModelV4FunctionTool["inputSchema"] {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (typeof value !== "object" || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) if (key !== "$schema" && key !== "$id") out[key] = strip(item);
    return out;
  };
  const cleaned = strip(schema) as Record<string, unknown>;
  const root = { ...cleaned, type: "object", properties: (cleaned.properties as Record<string, unknown> | undefined) ?? {} };
  return root as LanguageModelV4FunctionTool["inputSchema"];
}

export { parseToolArguments };

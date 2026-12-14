// Copyright (c) 2026 Kilo Code
// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/src/provider/transform.ts
//
// Modified by the Mermaide contributors: `ProviderTransform.message()`'s per-provider message
// normalization (`normalizeMessages` and `sanitizeSurrogates`), rewritten over the AI SDK's
// LanguageModelV4 prompt and Mermaide's catalog (sdk, provider id, upstream model id) instead
// of Kilo's models.dev `Provider.Model`. Pure: it returns a new prompt and never mutates its
// input. Taken as-is: lone-surrogate scrubbing, dropping empty text parts and messages for
// Anthropic and for Claude on Bedrock (keeping signed or redacted reasoning), Claude tool-call
// id scrubbing, Mistral's 9-character tool-call ids and the "Done." assistant message between a
// tool result and a user message, and DeepSeek's `reasoning_content` on every assistant
// message. Changed: Kilo sends DeepSeek's `reasoning_content` where models.dev marks the model
// `interleaved`; our catalog has no such field, so it's sent on DeepSeek's own API only (and so
// never on OpenRouter, as in Kilo). Id scrubbing keeps ids unique when two ids would collapse to
// the same value. Not taken: prompt caching (ours is
// in messages.ts), reasoning variants, sampling defaults, and the Kilo gateway cases.
import type { LanguageModelV4Message, LanguageModelV4Prompt, LanguageModelV4ToolResultOutput } from "@ai-sdk/provider";
import type { ProviderInfo } from "@mermaide/catalog";

export type ProviderSdk = NonNullable<ProviderInfo["sdk"]>;

/** The model a prompt is going to, as the catalog describes it. */
export interface ModelTarget {
  readonly sdk: ProviderSdk;
  readonly providerId: string;
  /** The provider's own model id (the catalog id without the `provider/` prefix). */
  readonly modelId: string;
}

type AssistantPart = Extract<LanguageModelV4Message, { role: "assistant" }>["content"][number];
type ReasoningPart = Extract<AssistantPart, { type: "reasoning" }>;

/** Replace unpaired UTF-16 surrogates, which JSON encoders and several APIs reject. */
export function sanitizeSurrogates(content: string): string {
  return content.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

const OPENAI_CHAT_SDKS: ReadonlySet<ProviderSdk> = new Set(["openai-compatible", "openrouter", "mistral", "xai", "deepseek", "ollama", "lmstudio"]);
const MISTRAL_FAMILIES = ["mistral", "devstral", "codestral", "pixtral", "mixtral"];

/**
 * Per-provider fixes applied to every prompt just before it's sent (best-of A2, Kilo
 * `ProviderTransform`). Each fix exists because that provider rejects the request otherwise.
 */
export function normalizeMessages(prompt: LanguageModelV4Prompt, target: ModelTarget): LanguageModelV4Prompt {
  let messages = prompt.map(sanitizeMessage);
  const modelId = target.modelId.toLowerCase();
  const claude = modelId.includes("claude") || modelId.includes("anthropic");

  // Anthropic rejects empty text blocks and messages with no content.
  if (target.sdk === "anthropic") messages = dropEmpty(messages, (part) => part.text.trim().length > 0 || part.providerOptions?.anthropic?.signature != null || part.providerOptions?.anthropic?.redactedData != null);
  // Claude on Bedrock: the same, and unsigned reasoning can't be replayed at all.
  if (target.sdk === "amazon-bedrock" && claude) {
    messages = dropEmpty(messages, (part) => {
      const metadata = part.providerOptions?.[target.providerId] ?? part.providerOptions?.bedrock;
      return metadata?.signature != null || metadata?.redactedContent != null || metadata?.redactedData != null;
    });
  }

  // Claude tool-call ids must match ^[a-zA-Z0-9_-]+$ (ids from other providers may not).
  if (modelId.includes("claude")) messages = rewriteToolCallIds(messages, (id) => id.replace(/[^a-zA-Z0-9_-]/g, "_"));

  // Mistral: tool-call ids are exactly 9 alphanumerics, and a tool message can't be followed by a user message.
  if (target.providerId === "mistral" || target.sdk === "mistral" || MISTRAL_FAMILIES.some((family) => modelId.includes(family))) {
    messages = rewriteToolCallIds(messages, (id) => id.replace(/[^a-zA-Z0-9]/g, "").substring(0, 9).padEnd(9, "0"), 9);
    const result: LanguageModelV4Message[] = [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (!message) continue;
      result.push(message);
      if (message.role === "tool" && messages[index + 1]?.role === "user") result.push({ role: "assistant", content: [{ type: "text", text: "Done." }] });
    }
    return result;
  }

  // DeepSeek (thinking mode with tools) wants `reasoning_content` echoed on every assistant message.
  if (modelId.includes("deepseek") && (target.providerId === "deepseek" || target.sdk === "deepseek") && OPENAI_CHAT_SDKS.has(target.sdk)) {
    messages = messages.map((message) => {
      if (message.role !== "assistant") return message;
      const reasoning = message.content.flatMap((part) => (part.type === "reasoning" ? [part.text] : [])).join("");
      return {
        ...message,
        content: message.content.filter((part) => part.type !== "reasoning"),
        providerOptions: { ...message.providerOptions, openaiCompatible: { ...message.providerOptions?.openaiCompatible, reasoning_content: reasoning } },
      };
    });
  }
  return messages;
}

function sanitizeOutput(output: LanguageModelV4ToolResultOutput): LanguageModelV4ToolResultOutput {
  switch (output.type) {
    case "text":
    case "error-text":
      return { ...output, value: sanitizeSurrogates(output.value) };
    case "content":
      return { ...output, value: output.value.map((item) => (item.type === "text" ? { ...item, text: sanitizeSurrogates(item.text) } : item)) };
    default:
      return output;
  }
}

function sanitizeMessage(message: LanguageModelV4Message): LanguageModelV4Message {
  switch (message.role) {
    case "system":
      return { ...message, content: sanitizeSurrogates(message.content) };
    case "user":
      return { ...message, content: message.content.map((part) => (part.type === "text" ? { ...part, text: sanitizeSurrogates(part.text) } : part)) };
    case "assistant":
      return {
        ...message,
        content: message.content.map((part): AssistantPart => {
          if (part.type === "text" || part.type === "reasoning") return { ...part, text: sanitizeSurrogates(part.text) };
          if (part.type === "tool-result") return { ...part, output: sanitizeOutput(part.output) };
          return part;
        }),
      };
    case "tool":
      return { ...message, content: message.content.map((part) => (part.type === "tool-result" ? { ...part, output: sanitizeOutput(part.output) } : part)) };
    default: {
      const _exhaustive: never = message;
      return _exhaustive;
    }
  }
}

/** Drop empty text parts, reasoning that can't be replayed, and messages left with nothing. */
function dropEmpty(messages: readonly LanguageModelV4Message[], keepReasoning: (part: ReasoningPart) => boolean): LanguageModelV4Message[] {
  const out: LanguageModelV4Message[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      if (message.content !== "") out.push(message);
      continue;
    }
    if (message.role === "assistant") {
      const content = message.content.filter((part) => (part.type === "text" ? part.text !== "" : part.type === "reasoning" ? keepReasoning(part) : true));
      if (content.length > 0) out.push({ ...message, content });
      continue;
    }
    if (message.role === "user") {
      const content = message.content.filter((part) => part.type !== "text" || part.text !== "");
      if (content.length > 0) out.push({ ...message, content });
      continue;
    }
    if (message.content.length > 0) out.push(message);
  }
  return out;
}

/**
 * Rewrite every tool-call id (in calls and results alike) with `scrub`. When two different ids
 * would scrub to the same value, the later one gets a hashed variant so calls still pair up
 * with their results.
 */
function rewriteToolCallIds(messages: readonly LanguageModelV4Message[], scrub: (id: string) => string, length?: number): LanguageModelV4Message[] {
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  const rename = (id: string): string => {
    const known = mapped.get(id);
    if (known) return known;
    let next = scrub(id);
    for (let attempt = 1; used.has(next); attempt++) {
      const suffix = fnv1a(`${id}#${attempt}`);
      next = length ? `${next.slice(0, Math.max(0, length - suffix.length))}${suffix}`.slice(0, length) : `${next}_${suffix}`;
    }
    mapped.set(id, next);
    used.add(next);
    return next;
  };
  return messages.map((message) => {
    if (message.role === "assistant") {
      return { ...message, content: message.content.map((part) => (part.type === "tool-call" || part.type === "tool-result" ? { ...part, toolCallId: rename(part.toolCallId) } : part)) };
    }
    if (message.role === "tool") {
      return { ...message, content: message.content.map((part) => (part.type === "tool-result" ? { ...part, toolCallId: rename(part.toolCallId) } : part)) };
    }
    return message;
  });
}

/** A short alphanumeric hash (FNV-1a, base 36). */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0").slice(-7);
}

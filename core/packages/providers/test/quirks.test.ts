// Copyright (c) 2026 Kilo Code
// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/test/provider/transform.test.ts
//
// Modified by the Mermaide contributors: fixture tests for quirks.ts (task 2.4b). The Mistral id,
// DeepSeek reasoning, and surrogate fixtures are Kilo's, with the same inputs and expectations,
// rewritten from bun:test to vitest over LanguageModelV4 prompts. The other tests are ours.
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalizeMessages, sanitizeSurrogates, type ModelTarget } from "../src/index.ts";

const compatible = (modelId: string, providerId = "custom"): ModelTarget => ({ sdk: "openai-compatible", providerId, modelId });
const toolRound = (id: string): LanguageModelV4Prompt => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "read", input: { filePath: "/tmp/test" } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value: "test" } }] },
];

describe("Kilo ProviderTransform quirks", () => {
  // Kilo transform.test.ts: "ProviderTransform.message - Mistral tool call IDs".
  it.each(["codestral-latest", "pixtral-large-latest", "open-mixtral-8x22b"])("normalizes tool-call ids for Mistral-family %s models to 9 alphanumerics", (id) => {
    expect(normalizeMessages(toolRound("toolu_01CBhTTz95qkd9LJMdC9sf8t"), compatible(id))).toMatchObject([
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "toolu01CB" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "toolu01CB" }] },
    ]);
  });

  it("puts an assistant 'Done.' between a tool result and a user message for Mistral", () => {
    const prompt: LanguageModelV4Prompt = [...toolRound("abc"), { role: "user", content: [{ type: "text", text: "next" }] }];
    expect(normalizeMessages(prompt, { sdk: "mistral", providerId: "mistral", modelId: "mistral-large-latest" }).map((message) => message.role)).toEqual(["assistant", "tool", "assistant", "user"]);
    // Short ids are padded.
    expect(normalizeMessages(toolRound("a-b"), compatible("devstral-small"))[0]).toMatchObject({ content: [{ toolCallId: "ab0000000" }] });
  });

  it("keeps ids unique when two would scrub to the same value", () => {
    const prompt: LanguageModelV4Prompt = [...toolRound("call_abcdefghij_1"), ...toolRound("call_abcdefghij_2")];
    const ids = normalizeMessages(prompt, compatible("codestral-latest")).flatMap((message) => (Array.isArray(message.content) ? message.content.flatMap((part) => ("toolCallId" in part ? [part.toolCallId] : [])) : []));
    expect(ids).toHaveLength(4);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).toBe(ids[3]);
    expect(ids[0]).not.toBe(ids[2]);
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9]{9}$/);
  });

  it("scrubs Claude tool-call ids to [a-zA-Z0-9_-]", () => {
    expect(normalizeMessages(toolRound("call.1:x"), { sdk: "openrouter", providerId: "openrouter", modelId: "anthropic/claude-sonnet-5" })).toMatchObject([
      { content: [{ toolCallId: "call_1_x" }] },
      { content: [{ toolCallId: "call_1_x" }] },
    ]);
  });

  // Kilo transform.test.ts: "ProviderTransform.message - DeepSeek reasoning content".
  it("moves DeepSeek reasoning into reasoning_content, and leaves other providers alone", () => {
    const prompt: LanguageModelV4Prompt = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Let me think about this..." },
          { type: "tool-call", toolCallId: "test", toolName: "bash", input: { command: "echo hello" } },
        ],
      },
    ];
    const result = normalizeMessages(prompt, { sdk: "openai-compatible", providerId: "deepseek", modelId: "deepseek-chat" });
    expect(result).toHaveLength(1);
    expect(result[0]?.content).toEqual([{ type: "tool-call", toolCallId: "test", toolName: "bash", input: { command: "echo hello" } }]);
    expect(result[0]?.providerOptions?.openaiCompatible?.reasoning_content).toBe("Let me think about this...");
    expect(normalizeMessages(prompt, { sdk: "openai", providerId: "openai", modelId: "gpt-5.6" })).toEqual(prompt);
    expect(normalizeMessages(prompt, { sdk: "openrouter", providerId: "openrouter", modelId: "deepseek/deepseek-v4" })[0]?.providerOptions).toBeUndefined();
    expect(normalizeMessages(prompt, { sdk: "openai-compatible", providerId: "alibaba", modelId: "deepseek-v4-flash-0731" })[0]?.providerOptions).toBeUndefined();
  });

  it("drops empty text parts and emptied messages for Anthropic, keeping signed reasoning", () => {
    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "text", text: "" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "reasoning", text: "", providerOptions: { anthropic: { signature: "sig" } } },
          { type: "reasoning", text: "  " },
          { type: "text", text: "kept" },
        ],
      },
    ];
    expect(normalizeMessages(prompt, { sdk: "anthropic", providerId: "anthropic", modelId: "claude-sonnet-5" })).toEqual([
      { role: "system", content: "sys" },
      { role: "assistant", content: [{ type: "reasoning", text: "", providerOptions: { anthropic: { signature: "sig" } } }, { type: "text", text: "kept" }] },
    ]);
  });

  it("drops unsigned reasoning for Claude on Bedrock, but not for other Bedrock models", () => {
    const prompt: LanguageModelV4Prompt = [{ role: "assistant", content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "answer" }] }];
    expect(normalizeMessages(prompt, { sdk: "amazon-bedrock", providerId: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-4-6" })[0]?.content).toEqual([{ type: "text", text: "answer" }]);
    expect(normalizeMessages(prompt, { sdk: "amazon-bedrock", providerId: "amazon-bedrock", modelId: "amazon.nova-pro-v1:0" })[0]?.content).toHaveLength(2);
  });

  // Kilo transform.test.ts: "ProviderTransform.message - surrogate sanitization".
  it("replaces lone surrogates in every model-visible string", () => {
    const lone = "\uD83D";
    const text = (label: string) => `${label} ${lone} and 🚀`;
    const expected = (label: string) => `${label} \uFFFD and 🚀`;
    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: text("system") },
      { role: "user", content: [{ type: "text", text: text("user text") }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: text("assistant text") },
          { type: "reasoning", text: text("assistant reasoning") },
          { type: "tool-call", toolCallId: "call-1", toolName: "Read", input: { filePath: "a.ts" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call-5", toolName: "Read", output: { type: "text", value: text("tool text") } },
          { type: "tool-result", toolCallId: "call-6", toolName: "Read", output: { type: "error-text", value: text("tool error") } },
          { type: "tool-result", toolCallId: "call-7", toolName: "Read", output: { type: "content", value: [{ type: "text", text: text("tool content") }] } },
        ],
      },
    ];
    const result = normalizeMessages(prompt, compatible("test-model", "test"));
    expect(result[0]?.content).toBe(expected("system"));
    expect(result[1]).toMatchObject({ content: [{ text: expected("user text") }] });
    expect(result[2]).toMatchObject({ content: [{ text: expected("assistant text") }, { text: expected("assistant reasoning") }, { toolCallId: "call-1" }] });
    expect(result[3]).toMatchObject({ content: [{ output: { value: expected("tool text") } }, { output: { value: expected("tool error") } }, { output: { value: [{ text: expected("tool content") }] } }] });
    // The input isn't mutated.
    expect(prompt[0]?.content).toBe(text("system"));
    expect(sanitizeSurrogates("\uDC00x")).toBe("\uFFFDx");
  });

  it("property: rewritten tool-call ids still pair each result with its call", () => {
    const id = fc.string({ minLength: 1, maxLength: 24 });
    fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 1, maxLength: 12 }), fc.constantFrom("codestral-latest", "claude-sonnet-5"), (ids, modelId) => {
        const prompt = ids.flatMap((callId) => toolRound(callId));
        const result = normalizeMessages(prompt, compatible(modelId));
        const calls = result.flatMap((message) => (message.role === "assistant" ? message.content.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : [])) : []));
        const results = result.flatMap((message) => (message.role === "tool" ? message.content.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : [])) : []));
        expect(new Set(calls).size).toBe(ids.length);
        expect(results).toEqual(calls);
      }),
    );
  });
});

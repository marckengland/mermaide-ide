// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openinterpreter/openinterpreter@89e7a862435645cfe0209ab4e18199c832629261 codex-rs/chat-wire-compat/src/client.rs
//
// Modified by the Mermaide contributors: fixture tests for host-rules.ts (task 2.4b). The DeepSeek
// and Groq fixtures are Open Interpreter's unit tests in client.rs, with the same inputs and
// expectations, translated from Rust to vitest. The host-matching test is ours.
import { describe, expect, it } from "vitest";
import { applyHostRules, HOST_RULES, rulesFor } from "../src/index.ts";

describe("Open Interpreter per-host strip lists", () => {
  // OI client.rs: deepseek_sanitizer_maps_developer_messages_to_user.
  it("maps developer messages to user on DeepSeek", () => {
    const body = { model: "deepseek-v4-flash", messages: [{ role: "system", content: "system" }, { role: "developer", content: "developer" }, { role: "user", content: "user" }], stream: true };
    const out = applyHostRules(body, "https://api.deepseek.com/v1");
    expect((out.messages as { role: string }[]).map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(body.messages[1]?.role).toBe("developer");
  });

  // OI client.rs: groq_sanitizer_removes_openai_only_fields.
  it("removes OpenAI-only fields and caps output tokens on Groq", () => {
    const body = {
      model: "openai/gpt-oss-120b",
      messages: [{ role: "assistant", content: "", reasoning_content: "hidden" }],
      stream: true,
      parallel_tool_calls: true,
      prompt_cache_key: "turn-1",
      response_format: { type: "json_object" },
      reasoning_effort: "high",
      service_tier: "auto",
      store: false,
      thinking: { type: "enabled" },
      tool_choice: "auto",
      verbosity: "low",
      max_completion_tokens: 384000,
      max_tokens: 64000,
    };
    expect(applyHostRules(body, "https://api.groq.com/openai/v1")).toEqual({ model: "openai/gpt-oss-120b", messages: [{ role: "assistant", content: "" }], stream: true, tool_choice: "auto", max_completion_tokens: 32768, max_tokens: 32768 });
  });

  it("matches hostnames and their subdomains only, not substrings of the URL", () => {
    expect(rulesFor("https://api.groq.com/openai/v1")).toHaveLength(1);
    expect(rulesFor("https://eu.api.groq.com/openai/v1")).toHaveLength(1);
    expect(rulesFor("https://proxy.example.com/api.groq.com/v1")).toHaveLength(0);
    expect(rulesFor("https://api.groq.com.evil.example/v1")).toHaveLength(0);
    expect(rulesFor("not a url")).toHaveLength(0);
    expect(applyHostRules({ max_tokens: 64000 }, "https://api.openai.com/v1")).toEqual({ max_tokens: 64000 });
    expect(HOST_RULES.every((rule) => rule.hosts.length > 0)).toBe(true);
  });
});

// Copyright (c) 2024-2025 DeepSeek-TUI Contributors
// SPDX-License-Identifier: MIT
// Ported from: Hmbown/Codewhale@5765d80278f7184d187fa6682ba96b403a006523 crates/runtime/src/tool_history_repair.rs
//
// Modified by the Mermaide contributors: the Rust unit tests at the bottom of
// tool_history_repair.rs, translated to vitest over Mermaide's HistoryMessage. Same cases.

import type { HistoryMessage } from "@mermaide/protocol";
import { describe, expect, it } from "vitest";
import { CRASH_REPAIR_CONTENT, repairToolCallPairs } from "../src/index.ts";

describe("repairToolCallPairs", () => {
  const toolCall = (id: string): HistoryMessage => ({ role: "assistant", content: [{ type: "tool-call", callId: id, name: "read_file", args: { path: "README.md" } }] });
  const toolResult = (id: string, output: string): HistoryMessage => ({ role: "user", content: [{ type: "tool-result", callId: id, output, isError: false }] });
  const text = (role: "user" | "assistant", value: string): HistoryMessage => ({ role, content: [{ type: "text", text: value }] });
  const outputs = (messages: readonly HistoryMessage[]) => messages.flatMap((m) => m.content.flatMap((p) => (p.type === "tool-result" ? [p.output] : [])));

  it("leaves well-formed history unchanged", () => {
    const messages = [toolCall("call-1"), toolResult("call-1", "ok")];
    const { messages: repaired, receipt } = repairToolCallPairs(messages, { forProvider: false });
    expect(receipt).toEqual({ repairedCallIds: [], duplicateResultIds: [], orphanResultIds: [] });
    expect(repaired).toEqual(messages);
  });

  it("scopes a reused provider call id to each assistant turn", () => {
    const messages = [toolCall("call-reused"), toolResult("call-reused", "hydrated"), toolCall("call-reused"), toolResult("call-reused", "executed")];
    const { messages: repaired, receipt } = repairToolCallPairs(messages, { forProvider: true });
    expect(receipt.repairedCallIds).toEqual([]);
    expect(repaired).toEqual(messages);
  });

  it("repairs dangling calls right after their assistant message and appends a visible receipt", () => {
    const { messages, receipt } = repairToolCallPairs([toolCall("call-1"), text("assistant", "later assistant text")], { forProvider: false });
    expect(receipt.repairedCallIds).toEqual(["call-1"]);
    expect(messages[1]).toEqual({ role: "user", content: [{ type: "tool-result", callId: "call-1", output: CRASH_REPAIR_CONTENT, isError: true }] });
    expect(messages.at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "[tool_history_repair] Repaired 1 crashed tool call(s); quarantined 0 duplicate and 0 orphan terminal result(s)." }],
    });
  });

  it("never appends an assistant receipt when building a provider request", () => {
    const { messages, receipt } = repairToolCallPairs([toolCall("call-1")], { forProvider: true });
    expect(receipt.repairedCallIds).toEqual(["call-1"]);
    expect(messages.at(-1)?.role).toBe("user");
    expect(JSON.stringify(messages)).not.toContain("[tool_history_repair]");
  });

  it("quarantines orphan and duplicate results without losing other parts", () => {
    const mixed: HistoryMessage = { role: "user", content: [...toolResult("call-1", "duplicate").content, { type: "text", text: "keep me" }] };
    const { messages, receipt } = repairToolCallPairs([toolResult("orphan", "bad"), toolCall("call-1"), toolResult("call-1", "first"), mixed], { forProvider: false });
    expect(receipt.orphanResultIds).toEqual(["orphan"]);
    expect(receipt.duplicateResultIds).toEqual(["call-1"]);
    expect(outputs(messages)).toEqual(["first"]);
    expect(JSON.stringify(messages)).toContain("keep me");
  });

  it("is idempotent", () => {
    const first = repairToolCallPairs([toolCall("call-1"), toolResult("orphan", "bad")], { forProvider: false });
    const second = repairToolCallPairs(first.messages, { forProvider: false });
    expect(first.receipt.repairedCallIds.length + first.receipt.orphanResultIds.length).toBeGreaterThan(0);
    expect(second.receipt).toEqual({ repairedCallIds: [], duplicateResultIds: [], orphanResultIds: [] });
    expect(second.messages).toEqual(first.messages);
  });

  it("orphans a result that precedes its call and repairs the call", () => {
    const { messages, receipt } = repairToolCallPairs([toolResult("call-1", "too early"), toolCall("call-1")], { forProvider: false });
    expect(receipt.orphanResultIds).toEqual(["call-1"]);
    expect(receipt.repairedCallIds).toEqual(["call-1"]);
    expect(outputs(messages)).toEqual([CRASH_REPAIR_CONTENT]);
  });

  it("quarantines a result that arrives after a later assistant turn", () => {
    const { messages, receipt } = repairToolCallPairs([toolCall("call-1"), text("assistant", "a later model turn"), toolResult("call-1", "too late")], { forProvider: false });
    expect(receipt.orphanResultIds).toEqual(["call-1"]);
    expect(receipt.repairedCallIds).toEqual(["call-1"]);
    expect(outputs(messages)).not.toContain("too late");
  });
});

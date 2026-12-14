import { describe, expect, it } from "vitest";
import { estimateRequestTokens, selectCompactionCut, shouldCompact } from "../src/compaction.ts";
import { SessionId, TurnId } from "@mermaide/protocol";

describe("compaction boundaries and request budget", () => {
  it("counts system, turn context, complete history and tool schemas", () => {
    const base = { sessionId: SessionId.parse("ses_00000000000000000000000000"), turnId: TurnId.parse("trn_00000000000000000000000000"), step: 1, messages: [], tools: [] };
    const count = estimateRequestTokens(base);
    for (const extra of [{ system: "x".repeat(4000) }, { systemTurn: "x".repeat(4000) }, { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "x".repeat(4000) }] }] }, { tools: [{ name: "read", description: "x".repeat(4000), inputSchema: {} }] }]) expect(estimateRequestTokens({ ...base, ...extra })).toBeGreaterThan(count + 900);
  });

  it("triggers at 85% including output reserve, and before crossing a price cliff", () => {
    const limits = { model: "fake/model", window: 1000, expectedOutputTokens: 100, cliffs: [500] };
    expect(shouldCompact(399, limits)).toBe(false);
    expect(shouldCompact(400, limits)).toBe(false);
    expect(shouldCompact(401, limits)).toBe(true);
    expect(shouldCompact(600, { ...limits, window: 10000 })).toBe(true);
    expect(shouldCompact(750, { ...limits, cliffs: [] })).toBe(true);
    expect(shouldCompact(749, { ...limits, cliffs: [] })).toBe(false);
    expect(shouldCompact(99999, { ...limits, window: null, cliffs: [] })).toBe(false);
  });

  it("keeps the newest input and never splits a tool call from its result", () => {
    const text = { role: "user" as const, content: [{ type: "text" as const, text: "Keep task 6.5 and do not push." }] };
    const call = { role: "assistant" as const, content: [{ type: "tool-call" as const, callId: "c1", name: "read", args: {} }] };
    const result = { role: "user" as const, content: [{ type: "tool-result" as const, callId: "c1", output: "value", isError: false }] };
    const records = [text, call, result, text].map((message, ordinal) => ({ message, ordinal, turnId: TurnId.parse("trn_00000000000000000000000000"), createdAt: "2026-11-02T00:00:00.000Z" }));
    expect(selectCompactionCut(records)).toBe(2);
    expect(selectCompactionCut(records.slice(0, 3))).toBe(0);
    expect(selectCompactionCut(records.slice(0, 1))).toBeNull();
  });
});

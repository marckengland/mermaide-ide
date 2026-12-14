import { describe, expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import { COMPACTION_STEP, type ModelClient, type ModelRequest } from "@mermaide/engine";
import { compactionChain, writeCompactionSummary } from "../src/compaction.ts";
import { usageRole } from "../src/loop-check.ts";

const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000000"), turnId: TurnId.parse("trn_00000000000000000000000000"), step: COMPACTION_STEP, system: "Stable prefix", model: "cloud/work", effort: "high", messages: [], tools: [] };
describe("summarize role selection", () => {
  it("keeps local sessions and local-only mode off cloud summarizers", () => {
    const base = { model: "local/work", defaults: ["cloud/work"], summarize: ["cloud/summary", "local/summary"], localOnly: false, isLocal: (id: string) => id.startsWith("local/") };
    expect(compactionChain(base)).toEqual(["local/summary"]);
    expect(compactionChain({ ...base, model: null, localOnly: true })).toEqual(["local/summary"]);
    expect(compactionChain({ ...base, model: "cloud/work" })).toEqual(base.summarize);
    expect(compactionChain({ ...base, summarize: ["cloud/summary"] })).toEqual([]);
    expect(usageRole(COMPACTION_STEP)).toBe("summarize");
  });
  it("retains the cache prefix and removes turn-specific model and effort overrides", async () => {
    const client: ModelClient = { async *stream(value) { expect(value).not.toHaveProperty("model"); expect(value).not.toHaveProperty("effort"); expect(value.system).toBe("Stable prefix"); expect(value.step).toBe(COMPACTION_STEP); yield { type: "text-delta", text: '{"summary":"Continue safely"}' }; yield { type: "finish", reason: "stop" }; } };
    expect(await writeCompactionSummary(client, request, new AbortController().signal)).toEqual({ summary: "Continue safely" });
  });
  it.each(["cutoff", "tools", "malformed", "unfinished"])("refuses %s summary streams", async (kind) => {
    const client: ModelClient = { async *stream() { if (kind === "tools") yield { type: "tool-call", callId: "bad", name: "write", args: {} }; else yield { type: "text-delta", text: kind === "malformed" ? "not JSON" : '{"summary":"partial"}' }; if (kind !== "unfinished") yield { type: "finish", reason: kind === "cutoff" ? "max-tokens" : "stop" }; } };
    await expect(writeCompactionSummary(client, request, new AbortController().signal)).rejects.toThrow();
  });
});

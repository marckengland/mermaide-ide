import { describe, expect, it } from "vitest";
import { SessionId, TurnId, ok } from "@mermaide/protocol";
import { ScriptedModel, text, stop, call } from "../../engine/test/support/scripted.ts";
import { permissionReviewChain, requestPermissionReview, PERMISSION_REVIEW_STEP } from "../src/permission-review.ts";

const input = { prompt: "An admitted action", sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), signal: new AbortController().signal };
describe("isolated permission model review", () => {
  it("records the fallback destination and its review usage role", async () => {
    const { usageRole } = await import("../src/loop-check.ts");
    const first = new ScriptedModel([[{ type: "error", error: { class: "rate_limit", retryable: true, message: "Try next." } }]]);
    const second = new ScriptedModel([[text('{"decision":"deny","reason":"Needs confirmation."}'), stop]]);
    const result = await requestPermissionReview({ ...input, models: ["fake/first", "fake/second"], factory: { client: async (id) => ok(id === "fake/first" ? first : second) } });
    expect(result.model).toBe("fake/second"); expect(result.decision).toBe("deny");
    expect(usageRole(second.requests[0]?.step)).toBe("review");
    expect(second.requests[0]?.model).toBe("fake/second");
  });

  it("keeps local-only and local-pinned sessions on the configured review chain", () => {
    const base = { review: ["cloud/a", "local/b"], isLocal: (id: string) => id.startsWith("local/") };
    expect(permissionReviewChain({ ...base, localOnly: true, ownerModels: [null] })).toEqual(["local/b"]);
    expect(permissionReviewChain({ ...base, localOnly: false, ownerModels: ["local/pinned", "cloud/current"] })).toEqual(["local/b"]);
    expect(permissionReviewChain({ ...base, localOnly: false, ownerModels: ["cloud/current"] })).toEqual(base.review);
    expect(permissionReviewChain({ ...base, review: [], localOnly: false, ownerModels: [] })).toEqual([]);
  });
  it("uses no tools and attributes the actual usable model to the owning turn", async () => {
    const model = new ScriptedModel([[text('{"decision":"approve","reason":"Matches the requested edit."}'), stop]]);
    const result = await requestPermissionReview({ ...input, models: ["fake/review"], factory: { client: async () => ok(model) } });
    expect(result).toEqual({ decision: "approve", reason: "Matches the requested edit.", model: "fake/review" });
    expect(model.requests[0]).toMatchObject({ sessionId: input.sessionId, turnId: input.turnId, step: PERMISSION_REVIEW_STEP, tools: [] });
    expect(model.requests[0]?.model).toBe("fake/review");
  });
  it.each(['```json\n{"decision":"approve","reason":"ok"}\n```', '{"decision":"approve","reason":""}', '{"decision":"approve","reason":"ok","command":"run"}', 'yes', '{"decision":"approve","reason":"' + "x".repeat(1025) + '"}'])("rejects invalid or instruction-bearing output %s", async (reply) => {
    const model = new ScriptedModel([[text(reply), stop]]);
    await expect(requestPermissionReview({ ...input, models: ["fake/review"], factory: { client: async () => ok(model) } })).rejects.toThrow();
  });
  it("rejects tool calls even if followed by an approval", async () => {
    const model = new ScriptedModel([[call("side", "write"), text('{"decision":"approve","reason":"ok"}'), stop]]);
    await expect(requestPermissionReview({ ...input, models: ["fake/review"], factory: { client: async () => ok(model) } })).rejects.toThrow();
  });
});

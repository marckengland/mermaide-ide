// The loop check's model choice and settings (task 3.4, R2.7).
import { describe, expect, it } from "vitest";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { loopCheckChains, loopGuardsFromEnv, runLoopCheck, usageRole } from "../src/loop-check.ts";
import { Catalog } from "@mermaide/catalog";
import { defaultIds, LOOP_CHECK_STEP, LOOP_CONFIRM_STEP, TITLE_STEP, type ModelRequest } from "@mermaide/engine";
import { HOOK_DRAFT_STEP, HookDrafter } from "@mermaide/hooks";
import { openTelemetryStore, priceCall } from "@mermaide/telemetry";
import { SessionId, TurnId } from "@mermaide/protocol";

const isLocal = (id: string) => id.startsWith("ollama/");
const base = { cheap: ["acme/mini", "ollama/tiny"], defaults: ["acme/big"], localOnly: false, isLocal };

describe("loopCheckChains", () => {
  it("checks with the cheap role and confirms with the turn's own model", () => {
    expect(loopCheckChains({ ...base, turnModel: null })).toEqual({ check: ["acme/mini", "ollama/tiny"], confirm: ["acme/big"] });
    expect(loopCheckChains({ ...base, turnModel: "acme/pinned" })).toEqual({ check: ["acme/mini", "ollama/tiny"], confirm: ["acme/pinned"] });
  });

  it("keeps a session pinned to a local model on local models", () => {
    expect(loopCheckChains({ ...base, turnModel: "ollama/big" })).toEqual({ check: ["ollama/tiny"], confirm: ["ollama/big"] });
    // No local cheap model: the pinned model checks alone, and nothing goes to the cloud.
    expect(loopCheckChains({ ...base, cheap: ["acme/mini"], turnModel: "ollama/big" })).toEqual({ check: ["ollama/big"], confirm: [] });
  });

  it("keeps local-only mode on local models, and is unavailable without one", () => {
    expect(loopCheckChains({ ...base, localOnly: true, turnModel: null, defaults: ["acme/big", "ollama/big"] })).toEqual({ check: ["ollama/tiny"], confirm: ["ollama/big"] });
    expect(loopCheckChains({ ...base, localOnly: true, turnModel: null, cheap: ["acme/mini"] })).toEqual({ check: [], confirm: [] });
  });

  it("is unavailable without a cheap role or a default model", () => {
    expect(loopCheckChains({ ...base, cheap: [], defaults: [], turnModel: null })).toEqual({ check: [], confirm: [] });
  });
});

describe("loopGuardsFromEnv", () => {
  it("keeps the defaults when nothing is set, and reads each setting", () => {
    expect(loopGuardsFromEnv({})).toEqual({});
    expect(loopGuardsFromEnv({ MERMAIDE_LOOP_GUARDS: "0", MERMAIDE_LOOP_MODEL_CHECK: "false", MERMAIDE_LOOP_READ_ONLY_LIMIT: "20", MERMAIDE_LOOP_TOOL_REPEATS: "4", MERMAIDE_LOOP_TEXT_REPEATS: "0" })).toEqual({
      enabled: false,
      modelCheck: false,
      readOnlyLimit: 20,
      toolCallRepeats: 4,
      textRepeats: 0,
    });
  });

  it("ignores malformed values", () => {
    expect(loopGuardsFromEnv({ MERMAIDE_LOOP_READ_ONLY_LIMIT: "-3", MERMAIDE_LOOP_TOOL_REPEATS: "lots", MERMAIDE_LOOP_GUARDS: "1" })).toEqual({});
  });
});

describe("runLoopCheck", () => {
  const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: -1, messages: [], tools: [] };
  it("collects the reply text, and reports a failed call instead of throwing", async () => {
    const model = new ScriptedModel([[text('{"unproductive_state_confidence": '), text("0.2}"), stop], [{ type: "error", error: { class: "server", retryable: true, message: "overloaded" } }]]);
    expect(await runLoopCheck(model, request, new AbortController().signal)).toEqual({ kind: "replied", text: '{"unproductive_state_confidence": 0.2}' });
    expect(await runLoopCheck(model, request, new AbortController().signal)).toEqual({ kind: "failed", message: "overloaded" });
    expect(await runLoopCheck(model, request, new AbortController().signal)).toMatchObject({ kind: "failed" });
    expect(model.requests.map((sent) => [sent.step, sent.tools.length])).toEqual([[-1, 0], [-1, 0], [-1, 0]]);
  });
});

describe("usageRole (telemetry tags for side calls)", () => {
  it("tags titles, the loop check's first pass, and hook drafts as the cheap role, and turn steps as the default role", () => {
    expect([TITLE_STEP, LOOP_CHECK_STEP, HOOK_DRAFT_STEP].map(usageRole)).toEqual(["cheap", "cheap", "cheap"]);
    expect([LOOP_CONFIRM_STEP, 1, 7, undefined].map(usageRole)).toEqual(["default", "default", "default", "default"]);
    // Hook drafts have a step of their own: no turn step, title, or loop-check pass uses it.
    expect(new Set([TITLE_STEP, LOOP_CHECK_STEP, LOOP_CONFIRM_STEP, HOOK_DRAFT_STEP]).size).toBe(4);
    expect(HOOK_DRAFT_STEP).toBeLessThan(1);
  });

  it("records a drafted hook's calls (a retry included) under the cheap role, apart from the session's turn calls", async () => {
    const lint = { name: "Lint", trigger: "PostFileSave", action: { type: "command", command: "npm run lint" } };
    const model = new ScriptedModel([[text("not json"), stop], [text(JSON.stringify(lint)), stop]]);
    const session = SessionId.parse("ses_00000000000000000000000001");
    const drafter = new HookDrafter({ chain: () => ["acme/fast"], client: () => model, ids: defaultIds(Date.now) });
    expect(await drafter.draft({ description: "lint on save", sessionId: session })).toMatchObject({ kind: "drafted", attempts: 2 });

    // What serve.ts's onUsage does with each call: price it under `usageRole(step)` and store it.
    const catalog = new Catalog({ bundled: { version: 1, providers: { acme: { sdk: "anthropic" } }, models: { "acme/fast": { price: { input: 1, output: 4 } } } } });
    const store = openTelemetryStore(":memory:");
    try {
      const turnCall = { sessionId: session, turnId: "trn_00000000000000000000000001", step: 1 };
      const calls = [turnCall, ...model.requests.map((request) => ({ sessionId: request.sessionId, turnId: request.turnId, step: request.step }))];
      calls.forEach((call, index) => {
        const usage = { at: new Date(Date.UTC(2026, 8, 26, 10, 0, index)).toISOString(), ...call, model: "acme/fast", provider: "acme", input: 100, cacheRead: 0, cacheWrite: 0, cacheWrite5m: null, cacheWrite1h: null, output: 20, reasoning: 0, finishReason: "stop", incomplete: false, latencyMs: 10, providerCostUsd: null, raw: {} };
        store.record(priceCall({ catalog, usage, workspaceHash: "a".repeat(32), role: usageRole(call.step) }));
      });
      expect(model.requests.map((request) => request.step)).toEqual([HOOK_DRAFT_STEP, HOOK_DRAFT_STEP]);
      expect(store.rollup({ group: "role" }).rows.map((row) => [row.key, row.calls]).sort()).toEqual([["cheap", 2], ["default", 1]]);
      // The session's cache health sees only its turn call.
      expect(store.recentCalls(session, 20)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

// The Core's staleness-analysis port (task 5.3, R3.7): one `cheap`-role side call with no tools,
// on its own step (recorded by telemetry under the cheap role), local-only when the chain says so.
import { describe, expect, it } from "vitest";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { specAnalysisPort } from "../src/spec-analysis.ts";
import { usageRole } from "../src/loop-check.ts";
import { defaultIds, LOOP_CHECK_STEP, LOOP_CONFIRM_STEP, TITLE_STEP } from "@mermaide/engine";
import { HOOK_DRAFT_STEP } from "@mermaide/hooks";
import { SPEC_ANALYSIS_STEP, specAnalysisChain } from "@mermaide/specs";

const input = { spec: "lockout", sessionModel: null, system: "Map the change.", prompt: "Changed: 2.1", signal: new AbortController().signal };

describe("specAnalysisPort", () => {
  it("sends one tool-less request on the analysis step in a fresh session, and collects the reply", async () => {
    const model = new ScriptedModel([[text('{"summary": '), text('"ok"}'), stop]]);
    const chains: (readonly string[])[] = [];
    const port = specAnalysisPort({ chain: () => ["acme/mini"], client: (chain) => (chains.push(chain), model), ids: defaultIds(Date.now) });
    expect(await port(input)).toEqual({ kind: "replied", text: '{"summary": "ok"}' });
    expect(chains).toEqual([["acme/mini"]]);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]).toMatchObject({ step: SPEC_ANALYSIS_STEP, system: "Map the change.", tools: [], messages: [{ role: "user", content: [{ type: "text", text: "Changed: 2.1" }] }] });
    expect(model.requests[0]?.sessionId).toMatch(/^ses_/);
  });

  it("reports a failed call instead of throwing, and is unavailable with no model", async () => {
    const model = new ScriptedModel([[{ type: "error", error: { class: "server", retryable: true, message: "overloaded" } }]]);
    const port = specAnalysisPort({ chain: () => ["acme/mini"], client: () => model, ids: defaultIds(Date.now) });
    expect(await port(input)).toEqual({ kind: "failed", message: "overloaded" });
    expect(await port(input)).toMatchObject({ kind: "failed" });

    const unused = new ScriptedModel([]);
    const none = specAnalysisPort({ chain: () => [], client: () => unused, ids: defaultIds(Date.now) });
    expect(await none(input)).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("cheap role") });
    expect(unused.requests).toHaveLength(0);
  });

  it("asks for the chain with the spec's pinned model, so local-only mode and a local pin stay local", async () => {
    const isLocal = (id: string) => id.startsWith("ollama/");
    const models: (string | null)[] = [];
    const clients: (readonly string[])[] = [];
    const port = specAnalysisPort({
      chain: (sessionModel) => (models.push(sessionModel), specAnalysisChain({ sessionModel, cheap: ["acme/mini", "ollama/tiny"], defaults: ["acme/big"], localOnly: false, isLocal })),
      client: (chain) => (clients.push(chain), new ScriptedModel([[text("{}"), stop]])),
      ids: defaultIds(Date.now),
    });
    await port({ ...input, sessionModel: "ollama/big" });
    expect(models).toEqual(["ollama/big"]);
    expect(clients[0]?.every(isLocal)).toBe(true);
  });

  it("is tagged as the cheap role in telemetry, on a step no other call uses", () => {
    expect(usageRole(SPEC_ANALYSIS_STEP)).toBe("cheap");
    expect(new Set([TITLE_STEP, LOOP_CHECK_STEP, LOOP_CONFIRM_STEP, HOOK_DRAFT_STEP, SPEC_ANALYSIS_STEP]).size).toBe(5);
    expect(SPEC_ANALYSIS_STEP).toBeLessThan(1);
  });
});

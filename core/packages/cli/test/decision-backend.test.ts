import { Catalog } from "@mermaide/catalog";
import { DECISION_STEP, ProviderFailure, type DecisionContext, type ModelClient } from "@mermaide/engine";
import { expect, it } from "vitest";
import { createDecisionBackend } from "../src/decision-backend.ts";
import { usageRole } from "../src/loop-check.ts";

const context = (localOnly = false): DecisionContext => ({ workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: "message", localOnly, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } });
const input = { point: "task_role" as const, state: "Task", questions: { role: { type: "choice" as const, instructions: "Choose role", criteria: { frontend: null, backend: null } } } };
const catalog = new Catalog({ bundled: { version: 1, providers: { missing: {}, remote: { local: false }, local: { local: true } }, models: { "missing/model": {}, "remote/model": {}, "local/model": {} } } });

it("attributes decision attempts to cheap rather than the permission-review role", () => {
  expect(usageRole(DECISION_STEP)).toBe("cheap");
  expect(usageRole(-9)).toBe("review");
});

it("skips unavailable candidates and reports the model that actually answered", async () => {
  const opened: string[] = [], streamed: string[] = [];
  const backend = createDecisionBackend({ catalog: () => catalog, chain: () => ["missing/model", "remote/model", "local/model"], localOnly: () => false, factory: { client: async id => {
    opened.push(id);
    if (id === "missing/model") return { ok: false as const, error: { message: "No fixture credential" } };
    const client: ModelClient = { async *stream() { streamed.push(id); yield { type: "text-delta", text: '{"answers":{"q0":{"selected":"0","probabilities":{"0":1,"1":0}}}}' }; yield { type: "finish", reason: "stop" }; } };
    return { ok: true as const, value: client };
  } } })(context());
  expect((await backend.run(input, context())).model).toBe("remote/model");
  expect(opened).toEqual(["missing/model", "remote/model", "local/model"]);
  expect(streamed).toEqual(["remote/model"]);
});

it.each([{ global: false, session: true }, { global: true, session: false }])("filters remote candidates before credentials or requests under local-only ($global/$session)", async flags => {
  const opened: string[] = [];
  const backend = createDecisionBackend({ catalog: () => catalog, chain: () => ["remote/model", "local/model"], localOnly: () => flags.global, factory: { client: async id => {
    opened.push(id);
    const client: ModelClient = { async *stream() { yield { type: "text-delta", text: '{"answers":{"q0":{"selected":"0","probabilities":{"0":1,"1":0}}}}' }; yield { type: "finish", reason: "stop" }; } };
    return { ok: true as const, value: client };
  } } })(context(flags.session));
  expect(backend.local).toBe(true);
  expect((await backend.run(input, context(flags.session))).model).toBe("local/model");
  expect(opened).toEqual(["local/model"]);
});

it("uses normal pre-output fallback while retaining the actual selected model", async () => {
  const backend = createDecisionBackend({ catalog: () => catalog, chain: () => ["remote/model", "local/model"], localOnly: () => false, factory: { client: async id => {
    const client: ModelClient = { async *stream() {
      if (id === "remote/model") throw new ProviderFailure({ class: "server", retryable: true, message: "Fixture retry" });
      yield { type: "text-delta", text: '{"answers":{"q0":{"selected":"0","probabilities":{"0":1,"1":0}}}}' }; yield { type: "finish", reason: "stop" };
    } };
    return { ok: true as const, value: client };
  } } })(context());
  expect((await backend.run(input, context())).model).toBe("local/model");
});

it.each(["locality", "point-mode", "ownership"] as const)("blocks actual dispatch after $0 changes during factory preparation", async change => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  let liveLocal = false, enabled = true, current = true, dispatched = 0;
  const backend = createDecisionBackend({ catalog: () => catalog, chain: () => ["remote/model"], localOnly: () => false, factory: { client: async () => {
    await Promise.resolve();
    if (change === "locality") liveLocal = true; else if (change === "point-mode") enabled = false; else current = false;
    return { ok: true, value: { async *stream(_request, _signal, beforeDispatch) { beforeDispatch?.(); dispatched++; yield { type: "text-delta" as const, text: '{"answers":{"q0":{"selected":"0","probabilities":{"0":1,"1":0}}}}' }; yield { type: "finish" as const, reason: "stop" as const }; } } };
  } } });
  const service = new DecisionService({ settings: () => ({ mode: enabled ? "on" : "off", revision: enabled ? 1 : 2 }), backend, redact: text => text, record: () => {} });
  try {
    const advise = createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => liveLocal });
    const result = await advise(input, { ...context(), isCurrent: () => current });
    expect(dispatched).toBe(0);
    expect(result).toMatchObject({ acted: false, reason: change === "locality" ? "local_only" : "cancelled" });
  } finally { service.close(); }
});

it.each(["locality", "point-mode", "ownership"] as const)("blocks actual dispatch after $0 changes inside provider preparation", async change => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  let liveLocal = false, enabled = true, current = true, dispatched = 0;
  const backend = createDecisionBackend({ catalog: () => catalog, chain: () => ["remote/model"], localOnly: () => false, factory: { client: async () => ({ ok: true, value: { async *stream(_request, _signal, beforeDispatch) {
    await Promise.resolve();
    if (change === "locality") liveLocal = true; else if (change === "point-mode") enabled = false; else current = false;
    beforeDispatch?.(); dispatched++;
    yield { type: "text-delta" as const, text: '{"answers":{"q0":{"selected":"0","probabilities":{"0":1,"1":0}}}}' }; yield { type: "finish" as const, reason: "stop" as const };
  } } }) } });
  const service = new DecisionService({ settings: () => ({ mode: enabled ? "on" : "off", revision: enabled ? 1 : 2 }), backend, redact: text => text, record: () => {} });
  try {
    const advise = createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => liveLocal });
    const result = await advise(input, { ...context(), isCurrent: () => current });
    expect(dispatched).toBe(0);
    expect(result).toMatchObject({ acted: false, reason: change === "locality" ? "local_only" : "cancelled" });
  } finally { service.close(); }
});

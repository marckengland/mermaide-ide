import { Redactor } from "@mermaide/policy";
import { afterEach, expect, it } from "vitest";
import { DecisionService } from "../src/decisions/service.ts";
import type { DecisionBackend, DecisionContext, DecisionLog } from "../src/decisions/types.ts";

const request = { point: "task_role" as const, state: "Inspect a component", questions: { role: { type: "choice" as const, instructions: "Choose only an eligible role", criteria: { frontend: "UI", backend: "Core" } } } };
const context = (): DecisionContext => ({ workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: "message-1", localOnly: false, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } });
const instances: DecisionService[] = [];
afterEach(() => { for (const service of instances.splice(0)) service.close(); });
function setup(mode: "off" | "shadow" | "on" = "on", run?: DecisionBackend["run"]) {
  let calls = 0;
  const logs: DecisionLog[] = [], redactor = new Redactor();
  let setting = { mode, revision: 1, timeoutMs: 1000 };
  const backend: DecisionBackend = { id: "builtin", identity: "fixture/model-1", local: true, run: async (input, ctx) => { calls++; return run ? run(input, ctx) : { model: "fixture/model-1", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.9, backend: 0.1 } } } } }; } };
  const service = new DecisionService({ settings: () => setting, backend: () => backend, redact: text => redactor.redact(text).text, record: row => { logs.push(row); } });
  instances.push(service);
  return { service, backend, redactor, logs, calls: () => calls, change: (patch: Partial<typeof setting>) => { setting = { ...setting, ...patch }; } };
}

it("keeps every unconfigured point off without calling the model", async () => {
  const h = setup("off");
  const result = await h.service.decide(request, context());
  expect(result).toMatchObject({ mode: "off", effective: { role: "backend" }, prediction: null, reason: "off", acted: false });
  expect(h.calls()).toBe(0);
  expect(h.logs).toHaveLength(1);
});

it("records shadow predictions but preserves the deterministic fallback", async () => {
  const h = setup("shadow");
  const result = await h.service.decide(request, context());
  expect(result).toMatchObject({ effective: { role: "backend" }, prediction: { role: { value: "frontend" } }, reason: "shadow", acted: false });
  expect(h.logs[0]).toMatchObject({ mode: "shadow", fallback: { role: "backend" }, effective: { role: "backend" } });
});

it("uses confident eligible predictions and identifies stated probabilities as uncalibrated", async () => {
  const h = setup();
  const result = await h.service.decide(request, context());
  expect(result).toMatchObject({ effective: { role: "frontend" }, acted: true, reason: null, provenance: { role: { source: "stated", calibration: "uncalibrated" } } });
  expect(h.logs[0]?.messageId).toBe("message-1");
});

it("falls back for low confidence and predictions outside the already eligible set", async () => {
  const low = setup("on", async () => ({ model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.6, backend: 0.4 } } } } }));
  expect(await low.service.decide(request, context())).toMatchObject({ effective: { role: "backend" }, reason: "low_confidence", acted: false });
  const h = setup();
  expect(await h.service.decide(request, { ...context(), eligible: { role: ["backend"] } })).toMatchObject({ effective: { role: "backend" }, reason: "unsafe", acted: false });
});

it("shares a concurrent prediction within one turn but logs each affected message separately", async () => {
  const h = setup();
  const [a, b] = await Promise.all([h.service.decide(request, context()), h.service.decide(request, { ...context(), messageId: "message-2" })]);
  expect(a.effective).toEqual({ role: "frontend" });
  expect(b.effective).toEqual({ role: "frontend" });
  expect(h.calls()).toBe(1);
  expect(h.logs.map(row => row.messageId)).toEqual(["message-1", "message-2"]);
  expect(a.id).not.toBe(b.id);
  await h.service.decide(request, { ...context(), turnId: "trn_00000000000000000000000002" });
  expect(h.calls()).toBe(2);
});

it("does not reuse a prediction after settings or backend identity changes", async () => {
  const h = setup();
  await h.service.decide(request, context());
  h.change({ mode: "shadow", revision: 2 });
  expect(await h.service.decide(request, context())).toMatchObject({ reason: "shadow", effective: { role: "backend" } });
  const other = { ...request, state: "A different component" };
  await h.service.decide(other, context());
  expect(h.calls()).toBe(3);
});

it("keeps ordinary private source text ephemeral while retaining decision metadata and hashes", async () => {
  const privateText = "This ordinary paragraph belongs to a private source document.";
  let sent = "";
  const h = setup("on", async input => { sent = JSON.stringify(input); return { model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.9, backend: 0.1 } } } } }; });
  expect(await h.service.decide({ ...request, state: privateText, questions: { role: { ...request.questions.role, instructions: privateText, criteria: { frontend: privateText, backend: null } } } }, context())).toMatchObject({ acted: true });
  expect(sent).toContain(privateText);
  expect(JSON.stringify(h.logs)).not.toContain(privateText);
  expect(h.logs[0]).toMatchObject({ inputHash: expect.stringMatching(/^[0-9a-f]{64}$/), inputSchemaHash: expect.stringMatching(/^[0-9a-f]{64}$/), point: "task_role", prediction: { role: { value: "frontend" } } });
});

it("redacts secrets in state, question instructions, and option descriptions before dispatch or logging", async () => {
  const secret = "decision-canary-private-value-43210";
  let sent = "";
  const h = setup("on", async input => { sent = JSON.stringify(input); return { model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.9, backend: 0.1 } } } } }; });
  h.redactor.remember("decision-fixture", secret);
  const result = await h.service.decide({ ...request, state: { token: secret }, questions: { role: { ...request.questions.role, instructions: secret, criteria: { frontend: secret, backend: null } } } }, context());
  expect(result.reason).toBeNull();
  expect(sent).not.toContain(secret);
  expect(JSON.stringify(h.logs)).not.toContain(secret);
  expect(sent).toContain("redacted");
});

it("rechecks the state cap after secret placeholders expand the source", async () => {
  const h = setup();
  h.redactor.remember("short-fixture", "abc12345");
  const result = await h.service.decide({ ...request, state: "abc12345 ".repeat(1500) }, context());
  expect(result).toMatchObject({ reason: "invalid", acted: false });
  expect(h.calls()).toBe(0);
});

it("rejects a remote backend in local-only mode before dispatch", async () => {
  let calls = 0;
  const service = new DecisionService({ settings: () => ({ mode: "on", revision: 1, timeoutMs: 1000 }), redact: text => text, record: () => {}, backend: () => ({ id: "remote", identity: "remote/model", local: false, run: async () => { calls++; throw new Error("must not send"); } }) });
  instances.push(service);
  expect(await service.decide(request, { ...context(), localOnly: true })).toMatchObject({ effective: { role: "backend" }, reason: "local_only" });
  expect(calls).toBe(0);
});

it("times out, aborts backend work, and ignores a late prediction", async () => {
  let observed: AbortSignal | undefined, finish!: (value: { model: string; response: unknown }) => void;
  const h = setup("on", async (_input, ctx) => { observed = ctx.signal; return new Promise(resolve => { finish = resolve; }); });
  h.change({ timeoutMs: 10 });
  const result = await h.service.decide(request, context());
  expect(result).toMatchObject({ reason: "timeout", effective: { role: "backend" }, acted: false });
  expect(observed?.aborted).toBe(true);
  finish({ model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } });
  await Promise.resolve();
  expect(h.logs).toHaveLength(1);
  expect(h.logs[0]?.effective).toEqual({ role: "backend" });
});

it("keeps failed goal verification authoritative even over a true fallback or prediction", async () => {
  const service = new DecisionService({ settings: () => ({ mode: "on", revision: 1 }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => ({ model: "fixture", response: { answers: { met: { type: "noul", noul: 1 } } } }) }) });
  instances.push(service);
  const result = await service.decide({ point: "goal_met", state: "Tests failed", questions: { met: { type: "yesno", instructions: "Is the goal met?" } } }, { ...context(), fallback: { met: true }, eligible: { met: [true, false] }, verificationPassed: false });
  expect(result).toMatchObject({ effective: { met: false }, acted: false, reason: "unsafe" });
});

it("can discard a confidently irrelevant memory while keeping uncertain matches", async () => {
  let probability = 0.1;
  const service = new DecisionService({ settings: () => ({ mode: "on", revision: 1 }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => ({ model: "fixture", response: { answers: { keep: { type: "noul", noul: probability } } } }) }) });
  instances.push(service);
  const input = { point: "memory_keep" as const, state: "A recalled entry", questions: { keep: { type: "yesno" as const, instructions: "Is this entry relevant?" } } };
  const ctx = { ...context(), fallback: { keep: true }, eligible: { keep: [true, false] } };
  expect(await service.decide(input, ctx)).toMatchObject({ effective: { keep: false }, reason: null });
  probability = 0.49;
  expect(await service.decide({ ...input, state: "An uncertain entry" }, ctx)).toMatchObject({ effective: { keep: true }, reason: "low_confidence" });
});

it("cannot turn a risk prediction into tool permission", async () => {
  const service = new DecisionService({ settings: () => ({ mode: "on", revision: 1 }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => ({ model: "fixture", response: { answers: { risk: { type: "choice", probabilities: { safe: 1, risky: 0 } } } } }) }) });
  instances.push(service);
  const result = await service.decide({ point: "tool_risk", state: "Tool proposal", questions: { risk: { type: "choice", instructions: "Classify risk", criteria: { safe: null, risky: null } } } }, { ...context(), fallback: { risk: "risky" }, eligible: { risk: ["safe", "risky"] }, permissionFloor: "ask" });
  expect(result.permission).toBe("ask");
});

it("returns fallback on cancellation, oversized or cyclic state, and storage failure", async () => {
  const h = setup(), signal = AbortSignal.abort();
  expect(await h.service.decide(request, { ...context(), signal })).toMatchObject({ reason: "cancelled", acted: false });
  expect(await h.service.decide({ ...request, state: "x".repeat(100_000) }, context())).toMatchObject({ reason: "invalid", acted: false });
  const state: Record<string, unknown> = {}; state.self = state;
  expect(await h.service.decide({ ...request, state }, context())).toMatchObject({ reason: "invalid", acted: false });
  expect(h.calls()).toBe(0);
  const service = new DecisionService({ settings: () => ({ mode: "on", revision: 1, timeoutMs: 1000 }), backend: () => h.backend, redact: text => text, record: () => { throw new Error("storage unavailable"); } });
  instances.push(service);
  expect(await service.decide(request, context())).toMatchObject({ id: null, reason: "storage_unavailable", effective: { role: "backend" }, acted: false });
});

it("records a fallback when ownership becomes stale during prediction", async () => {
  let current = true;
  const h = setup("on", async () => { current = false; return { model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } }; });
  expect(await h.service.decide(request, { ...context(), isCurrent: () => current })).toMatchObject({ effective: { role: "backend" }, acted: false, reason: "cancelled" });
  expect(h.logs).toMatchObject([{ effective: { role: "backend" }, acted: false, reason: "cancelled" }]);
  expect(h.calls()).toBe(1);
});

it.each([{ mode: "off" as const, revision: 2 }, { mode: "on" as const, revision: 2 }, { mode: "shadow" as const, revision: 2 }])("records a fallback when point settings change during prediction: %j", async patch => {
  const h = setup("on", async () => { h.change(patch); return { model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } }; });
  expect(await h.service.decide(request, context())).toMatchObject({ effective: { role: "backend" }, acted: false, reason: "cancelled" });
  expect(h.logs).toMatchObject([{ acted: false, reason: "cancelled" }]);
  expect(h.calls()).toBe(1);
});

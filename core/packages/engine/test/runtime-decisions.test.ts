import { expect, it } from "vitest";
import { createCompactionStore, createSessionStore } from "@mermaide/storage";
import { Redactor } from "@mermaide/policy";
import { DecisionService, Engine, type DecisionLog, type DecisionRequest, type DecisionAdvisor, type DecisionResult, noHooks } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, untilAborted } from "./support/scripted.ts";

const answer = (point: DecisionResult["point"], effective: DecisionResult["effective"]): DecisionResult => ({ id: "decision", point, mode: "on", prediction: null, effective, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false });

it("raises a user ask for risky Autopilot calls and preserves hooks after explicit approval", async () => {
  const trace: string[] = [];
  const model = new ScriptedModel([[call("read", "read", { path: "file" }), toolCalls], [text("Done"), stop]]);
  const h = harness({ model, decisions: async (request, context) => {
    if (request.point !== "tool_risk") return answer(request.point, {});
    expect(context.permissionFloor).toBe("allow");
    expect(context.messageId).toBeTruthy();
    return answer(request.point, { risk: "risky" });
  }, tools: [tool({ name: "read", effect: "read-only", run: async () => { trace.push("run"); return { output: "ok" }; } })], hooks: { ...noHooks, preToolUse: async () => { trace.push("hook"); return { decision: "allow" }; } }, permissionReviewer: { approvalStatus: () => "valid", consume: () => {}, review: async () => { trace.push("review"); return { approved: true, reason: "safe" }; } } });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read the file" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(submitted.value.id)?.state).toBe("awaiting_user");
    expect(trace).toEqual([]);
    const cards = h.engine.turns.listAttention({}); if (!cards.ok || !cards.value[0]) throw new Error("Missing required risk ask");
    expect(cards.value[0]).toMatchObject({ kind: "permission", detail: { reason: expect.stringContaining("risk") } });
    expect((await h.engine.turns.answerAttention(cards.value[0].id, { optionId: "allow" })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(trace).toEqual(["hook", "run"]);
  } finally { await h.engine.close(); h.db.close(); }
});

it("rechecks policy after a tool-risk await and cannot remove a new denial", async () => {
  let denied = false, runs = 0;
  const h = harness({ model: new ScriptedModel([[call("read", "read"), toolCalls], [text("Denied"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => { runs++; return { output: "ok" }; } })], policy: { decide: () => ({ decision: denied ? "deny" : "allow" }) }, decisions: async request => { if (request.point === "tool_risk") denied = true; return answer(request.point, { risk: "safe" }); } });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle();
    expect(runs).toBe(0);
    expect(h.store.toolCallsForTurn(submitted.value.id)[0]?.status).toBe("denied");
  } finally { await h.engine.close(); h.db.close(); }
});

it("warns once from signature-only loop advice while deterministic churn still stops", async () => {
  const states: unknown[] = [];
  const model = new ScriptedModel(Array.from({ length: 6 }, (_, i) => [call(String(i), "read", { path: "private-input-" + i }), toolCalls]));
  const h = harness({ model, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "private-output" }) })], loopGuards: { readOnlyLimit: 2 }, decisions: async request => { if (request.point === "loop_suspect") states.push(request.state); return answer(request.point, request.point === "loop_suspect" ? { suspect: true } : { risk: "safe" }); } });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Inspect" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle();
    expect(states.length).toBeGreaterThan(0);
    expect(JSON.stringify(states)).not.toContain("private-input"); expect(JSON.stringify(states)).not.toContain("private-output");
    expect(h.store.getTurn(submitted.value.id)).toMatchObject({ state: "failed", stop: { kind: "loop_guard", guard: "read_only_churn" } });
    const requests = model.requests.map(request => JSON.stringify(request.messages));
    expect(requests.filter(request => request.includes("Advisory loop warning"))).toHaveLength(3);
    const history = JSON.stringify(h.store.history(h.sessionId));
    expect(history.split("Advisory loop warning").length - 1).toBe(1);
  } finally { await h.engine.close(); h.db.close(); }
});

it("keeps one advisory loop warning when the same turn recovers", async () => {
  const tools = [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })];
  const decisions: DecisionAdvisor = async request => answer(request.point, request.point === "loop_suspect" ? { suspect: true } : { risk: "safe" });
  const model = new ScriptedModel([[call("first", "read", { path: "first" }), toolCalls], async function* (_request, signal) { await untilAborted(signal); }]);
  const h = harness({ model, tools, decisions });
  const recovered = new Engine({ sessions: createSessionStore(h.db), turns: h.store, tools, decisions,
    model: new ScriptedModel([[call("second", "read", { path: "second" }), toolCalls], [text("Done"), stop]]) });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Inspect both files" });
    if (!submitted.ok) throw new Error(submitted.error.message);
    const turnId = submitted.value.id;
    await expect.poll(() => model.requests.length).toBe(2);
    expect(h.store.getTurn(turnId)?.state).toBe("calling_model");
    const warningCount = () => JSON.stringify(h.store.turnMessages(turnId)).split("Advisory loop warning").length - 1;
    expect(warningCount()).toBe(1);
    await h.engine.close();

    recovered.turns.recover(); await recovered.turns.whenIdle();
    expect(h.store.getTurn(turnId)?.state).toBe("completed");
    expect(h.store.toolCallsForTurn(turnId).map(record => record.status)).toEqual(["completed", "completed"]);
    expect(warningCount()).toBe(1);
  } finally { await recovered.close(); await h.engine.close(); h.db.close(); }
});

it("observes compaction without waiting or sending output and cancels its owned observation", async () => {
  let observation: Parameters<DecisionAdvisor>[1] | undefined;
  const h = harness({ model: new ScriptedModel([[call("read", "read", { path: "input.txt" }), toolCalls], [text("x".repeat(20000)), stop], [text("y".repeat(20000)), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "private-output" }) })] });
  const store = createCompactionStore(h.db);
  const compacting = new Engine({ sessions: createSessionStore(h.db), turns: h.store, decisions: async (request, context) => {
    if (request.point === "compaction_keep") { observation = context; expect(JSON.stringify(request.state)).toContain("input.txt"); expect(JSON.stringify(request.state)).not.toContain("private-output"); expect(JSON.stringify(request.state)).toContain("outputBytes"); return new Promise(() => {}); }
    return answer(request.point, {});
  }, compaction: { store, summarize: async () => ({ summary: "Retained user task" }) } });
  try {
    h.engine.turns.submit(h.sessionId, { prompt: "Read input.txt" }); await h.engine.turns.whenIdle();
    h.engine.turns.submit(h.sessionId, { prompt: "Continue" }); await h.engine.turns.whenIdle();
    expect(await compacting.turns.compactSession(h.sessionId)).toMatchObject({ ok: true, value: { compacted: true } });
    await compacting.turns.whenIdle();
    expect(observation).toBeDefined(); expect(observation?.signal.aborted).toBe(true);
    expect(store.receipts(h.sessionId).map(row => row.outcome)).toEqual(["committed"]);
    const exported = h.engine.exportSession(h.sessionId, { format: "json" });
    expect(exported.ok).toBe(true); expect(JSON.stringify(exported)).toContain("private-output");
  } finally { await compacting.close(); await h.engine.close(); h.db.close(); }
});

it.each(["ask", "deny"] as const)("safe tool advice preserves a deterministic %s", async decision => {
  let runs = 0;
  const h = harness({ model: new ScriptedModel([[call("read", "read"), toolCalls], [text("Stopped"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => { runs++; return { output: "ok" }; } })], policy: { decide: () => ({ decision }) }, decisions: async request => answer(request.point, { risk: "safe" }) });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle(); expect(runs).toBe(0);
    expect(h.store.toolCallsForTurn(submitted.value.id)[0]?.status).toBe(decision === "ask" ? "awaiting_approval" : "denied");
  } finally { await h.engine.close(); h.db.close(); }
});

it.each(["off", "shadow"] as const)("does not act on risky tool or positive loop advice in %s mode", async mode => {
  const model = new ScriptedModel([[call("read", "read"), toolCalls], [text("Done"), stop]]);
  const h = harness({ model, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: async request => ({ ...answer(request.point, { risk: "risky", suspect: true }), mode, acted: false }) });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle(); expect(h.store.getTurn(submitted.value.id)?.state).toBe("completed");
    expect(JSON.stringify(h.store.history(h.sessionId))).not.toContain("Advisory loop warning");
  } finally { await h.engine.close(); h.db.close(); }
});

it("rejects stale loop applications at the concrete warning boundary", async () => {
  let rejected = false;
  const h = harness({ model: new ScriptedModel([[call("read", "read"), toolCalls], [text("Done"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: async (request, context) => { if (request.point === "loop_suspect") context.capture?.({ current: () => "cancelled", reject: () => { rejected = true; } }); return answer(request.point, request.point === "loop_suspect" ? { suspect: true } : { risk: "safe" }); } });
  try { h.engine.turns.submit(h.sessionId, { prompt: "Read" }); await h.engine.turns.whenIdle(); expect(rejected).toBe(true); expect(JSON.stringify(h.store.history(h.sessionId))).not.toContain("Advisory loop warning"); }
  finally { await h.engine.close(); h.db.close(); }
});

it("blocks concrete tool execution when stale advisory rejection storage is unavailable", async () => {
  let runs = 0;
  const h = harness({ model: new ScriptedModel([[call("read", "read"), toolCalls], [text("Done"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => { runs++; return { output: "ok" }; } })], decisions: async (request, context) => { context.capture?.({ current: () => "cancelled", reject: () => { throw new Error("Storage unavailable"); } }); return answer(request.point, request.point === "loop_suspect" ? { suspect: true } : { risk: "risky" }); } });
  try { const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message); await h.engine.turns.whenIdle(); expect(h.store.getTurn(submitted.value.id)?.state).toBe("failed"); expect(runs).toBe(0); expect(JSON.stringify(h.store.history(h.sessionId))).not.toContain("Advisory loop warning"); }
  finally { await h.engine.close(); h.db.close(); }
});

it("blocks the next primary dispatch when a retained loop rejection cannot be recorded", async () => {
  const model = new ScriptedModel([[call("read", "read"), toolCalls], [text("Must not dispatch"), stop]]);
  const h = harness({ model, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: async (request, context) => { if (request.point === "loop_suspect") context.capture?.({ current: () => "cancelled", reject: () => { throw new Error("Rejection storage unavailable"); } }); return answer(request.point, request.point === "loop_suspect" ? { suspect: true } : { risk: "safe" }); } });
  try { const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message); await h.engine.turns.whenIdle(); expect(h.store.getTurn(submitted.value.id)?.state).toBe("failed"); expect(model.requests).toHaveLength(1); }
  finally { await h.engine.close(); h.db.close(); }
});

it.each(["tool_risk", "loop_suspect"] as const)("settles Stop during %s advice and releases the queued turn", async point => {
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const model = new ScriptedModel([[call("read", "read"), toolCalls], [text("Queued turn finished"), stop]]);
  const h = harness({ model, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: async (request, context) => {
    if (request.point === point) { began(); await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true })); }
    return answer(request.point, request.point === "loop_suspect" ? { suspect: false } : { risk: "safe" });
  } });
  try {
    const active = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!active.ok) throw new Error(active.error.message);
    await started;
    const queued = h.engine.turns.submit(h.sessionId, { prompt: "Then finish" }); if (!queued.ok) throw new Error(queued.error.message);
    h.engine.abort(active.value.id); await h.engine.turns.whenIdle();
    expect(h.store.getTurn(active.value.id)?.state).toBe("interrupted");
    expect(h.store.getTurn(queued.value.id)?.state).toBe("completed"); expect(model.requests).toHaveLength(2);
  } finally { await h.engine.close(); h.db.close(); }
});

it("isolates compaction observer source-read faults from the main compaction result", async () => {
  const h = harness({ model: new ScriptedModel([[text("Brief reply"), stop]]) });
  h.engine.turns.submit(h.sessionId, { prompt: "Brief task" }); await h.engine.turns.whenIdle();
  const store = createCompactionStore(h.db);
  const compact = async (observing: boolean) => {
    const turns = { ...h.store, recentToolExchanges: () => { throw new Error("Fixture observer source read failed"); } };
    const engine = new Engine({ sessions: createSessionStore(h.db), turns, compaction: { store, summarize: async () => ({ summary: "Brief task" }) }, ...(observing ? { decisions: async request => ({ ...answer(request.point, {}), mode: "off" as const, acted: false }) } : {}) });
    try { return await engine.turns.compactSession(h.sessionId); }
    finally { await engine.close(); }
  };
  try { expect(await compact(false)).toEqual({ ok: true, value: { compacted: false } }); expect(await compact(true)).toEqual({ ok: true, value: { compacted: false } }); }
  finally { await h.engine.close(); h.db.close(); }
});

it("rejects tool-risk advice if Autopilot ends before it can be applied", async () => {
  let currentAfterSwitch: boolean | string | undefined, rejected = false, risks = 0;
  const model = new ScriptedModel([[call("first", "read"), call("second", "read"), toolCalls], [text("Done"), stop]]);
  const h = harness({ model, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: async (request, context) => {
    if (request.point === "tool_risk") {
      risks++; h.engine.updateSession(h.sessionId, { mode: "supervised" }); currentAfterSwitch = context.isCurrent?.();
      context.capture?.({ current: () => null, reject: () => { rejected = true; } });
    }
    return answer(request.point, { risk: "risky", suspect: false });
  } });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(submitted.value.id)?.state).toBe("completed");
    expect(currentAfterSwitch).toBe(false); expect(risks).toBe(1); expect(rejected).toBe(true);
    expect(h.store.listAttention({ turnId: submitted.value.id, pending: true })).toEqual([]);
  } finally { await h.engine.close(); h.db.close(); }
});

it("rechecks live Autopilot mode at the actual decision backend dispatch boundary", async () => {
  const { DecisionService } = await import("../src/index.ts");
  let dispatched = 0;
  const records: import("../src/index.ts").DecisionLog[] = [];
  const service = new DecisionService({ settings: point => ({ mode: point === "tool_risk" ? "on" : "off" }), redact: text => text, record: row => { records.push(row); }, backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async (_request, context) => {
    await Promise.resolve(); h.engine.updateSession(h.sessionId, { mode: "supervised" }); context.beforeDispatch?.(); dispatched++;
    return { model: "fixture/model", response: { answers: { risk: { type: "choice", probabilities: { safe: 0, caution: 0, risky: 1 } } } } };
  } }) });
  const h = harness({ model: new ScriptedModel([[call("read", "read"), toolCalls], [text("Done"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: (request, context) => service.decide(request, { ...context, workspaceHash: "workspace", localOnly: false }) });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle(); expect(dispatched).toBe(0); expect(h.store.getTurn(submitted.value.id)?.state).toBe("completed");
    expect(records.find(record => record.point === "tool_risk")).toMatchObject({ acted: false, reason: "cancelled" });
  } finally { await h.engine.close(); service.close(); h.db.close(); }
});

it("keeps an early risk card pending until the turn waits, then resumes with current policy", async () => {
  let began!: () => void, release!: () => void, revision = 0, firstDenied = false;
  const started = new Promise<void>(resolve => { began = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const runs: string[] = [];
  const model = new ScriptedModel([[call("first", "first"), call("second", "second"), toolCalls], [text("Handled both calls"), stop], [text("Queued turn finished"), stop]]);
  const h = harness({ model, tools: ["first", "second"].map(name => tool({ name, effect: "read-only", run: async () => { runs.push(name); return { output: "ok" }; } })), policy: { admissionIdentity: () => revision, decide: input => ({ decision: input.name === "first" && firstDenied ? "deny" : "allow" }) }, decisions: async request => {
    if (request.point === "tool_risk" && typeof request.state === "object" && request.state.tool === "second") { began(); await gate; return answer(request.point, { risk: "safe" }); }
    return answer(request.point, request.point === "tool_risk" ? { risk: "risky" } : { suspect: false });
  } });
  try {
    const active = h.engine.turns.submit(h.sessionId, { prompt: "Handle both calls" }); if (!active.ok) throw new Error(active.error.message);
    await started;
    const queued = h.engine.turns.submit(h.sessionId, { prompt: "Then finish" }); if (!queued.ok) throw new Error(queued.error.message);
    const card = h.store.listAttention({ turnId: active.value.id, pending: true })[0]; if (!card || card.kind !== "permission") throw new Error("Risk card missing before later advice");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(h.store.pendingApprovals(active.value.id).map(approval => approval.id)).toEqual([card.detail.approvalId]); expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "pending" } });
    release(); await h.engine.turns.whenIdle(); expect(h.store.getTurn(active.value.id)?.state).toBe("awaiting_user");
    expect(h.store.listAttention({ turnId: active.value.id, pending: true }).map(pending => pending.id)).toEqual([card.id]);
    firstDenied = true; revision++;
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).ok).toBe(true);
    await h.engine.turns.whenIdle(); expect(runs).toEqual(["second"]);
    expect(h.store.toolCallsForTurn(active.value.id).map(call => call.status)).toEqual(["denied", "completed"]);
    expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "answered", answer: { optionId: "allow" } } });
    expect(h.store.getTurn(queued.value.id)?.state).toBe("completed"); expect(model.requests).toHaveLength(3);
  } finally { release(); await h.engine.close(); h.db.close(); }
});

it.each([1, 2])("rechecks unversioned policy for every call after advice %s changes mode and policy", async count => {
  const { DecisionService } = await import("../src/index.ts");
  let denied = false, predictions = 0, runs = 0, policyChecks = 0;
  const service = new DecisionService({ settings: point => ({ mode: point === "tool_risk" ? "on" : "off" }), redact: text => text, record: () => {}, reject: () => {}, backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async (_request, context) => {
    if (++predictions === count) { await Promise.resolve(); denied = true; h.engine.updateSession(h.sessionId, { mode: "supervised" }); }
    context.beforeDispatch?.();
    return { model: "fixture/model", response: { answers: { risk: { type: "choice", probabilities: { safe: 1, caution: 0, risky: 0 } } } } };
  } }) });
  const calls = Array.from({ length: count }, (_, index) => call(String(index), "read", { index }));
  const h = harness({ model: new ScriptedModel([[...calls, toolCalls], [text("Denied calls handled"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => { runs++; return { output: "must not execute" }; } })], policy: { decide: () => { policyChecks++; return { decision: denied ? "deny" : "allow" }; } }, decisions: (request, context) => service.decide(request, { ...context, workspaceHash: "workspace", localOnly: false }) });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Read" }); if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle(); expect(runs).toBe(0);
    expect(h.store.toolCallsForTurn(submitted.value.id).map(call => call.status)).toEqual(Array.from({ length: count }, () => "denied"));
    expect(policyChecks).toBeGreaterThan(count * 2); expect(h.store.getTurn(submitted.value.id)?.state).toBe("completed");
  } finally { await h.engine.close(); service.close(); h.db.close(); }
});

it("atomically cancels a denied call's early card while recovery retains another pending ask", async () => {
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const tools = ["first", "second"].map(name => tool({ name, effect: "read-only", run: async () => ({ output: "must wait" }) }));
  const h = harness({ model: new ScriptedModel([[call("first", "first"), call("second", "second"), toolCalls]]), tools, policy: { decide: () => ({ decision: "ask" }) }, decisions: async (request, context) => {
    if (typeof request.state === "object" && request.state.tool === "second") { began(); await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true })); }
    return answer(request.point, { risk: "risky" });
  } });
  const active = h.engine.turns.submit(h.sessionId, { prompt: "Handle both calls" }); if (!active.ok) throw new Error(active.error.message);
  await started; await h.engine.close();
  const firstCard = h.store.listAttention({ turnId: active.value.id, pending: true })[0]; if (!firstCard || firstCard.kind !== "permission") throw new Error("Required early risk card missing");
  const recovered = new Engine({ sessions: createSessionStore(h.db), turns: h.store, tools, model: new ScriptedModel([[text("Denied calls handled"), stop]]), policy: { decide: input => ({ decision: input.name === "first" ? "deny" : "ask" }) }, decisions: async request => ({ ...answer(request.point, { risk: "safe" }), mode: "off", acted: false }) });
  try {
    recovered.turns.recover(); await recovered.turns.whenIdle();
    expect(h.store.getTurn(active.value.id)?.state).toBe("awaiting_user");
    expect(h.store.toolCallsForTurn(active.value.id).map(call => call.status)).toEqual(["denied", "awaiting_approval"]);
    expect(h.store.pendingApprovals(active.value.id)).toHaveLength(1);
    const pending = h.store.listAttention({ turnId: active.value.id, pending: true }); expect(pending).toHaveLength(1);
    expect(recovered.turns.getAttention(firstCard.id)).toMatchObject({ ok: true, value: { status: "cancelled", answer: null } });
    expect((await recovered.turns.answerAttention(pending[0]!.id, { optionId: "deny" })).ok).toBe(true);
    await recovered.turns.whenIdle(); expect(h.store.getTurn(active.value.id)?.state).toBe("completed");
  } finally { await recovered.close(); h.db.close(); }
});

it.each(["on", "shadow"] as const)("sends only admitted, fully redacted tool-risk sources to the %s backend", async mode => {
  const redactor = new Redactor(), canary = 'canary-left"\ncanary-right';
  redactor.remember("fixture", canary);
  const states: unknown[] = [];
  const service = new DecisionService({ settings: point => ({ mode: point === "tool_risk" ? mode : "off" }), redact: text => redactor.redact(text).text, record: () => {}, backend: () => ({
    id: "fixture", identity: "fixture", local: true, run: async request => { states.push(request.state); return { model: "fixture", response: { answers: { risk: { type: "choice", probabilities: { safe: 1, caution: 0, risky: 0 } } } } }; },
  }) });
  const action = [call("example", "inspect", { value: "a".repeat(5981) + canary }), toolCalls];
  const model = new ScriptedModel([action, [text("Done"), stop], action, [text("Done"), stop]]);
  const h = harness({ model, redactor, decisions: (request, context) => service.decide(request, { ...context, workspaceHash: "fixture", localOnly: true }),
    tools: [tool({ name: "inspect", effect: "read-only", run: async () => ({ output: "ok" }) })],
    hooks: { ...noHooks, userPromptSubmit: async input => input.prompt === "Original private fixture" ? { decision: "block", reason: "Use the approved replacement", cause: { hooks: ["fixture"], depth: 1 } } : { decision: "continue" } },
  });
  try {
    for (const prompt of ["Original private fixture", "Admitted ".padEnd(1992, "x") + canary]) {
      const turn = h.engine.turns.submit(h.sessionId, { prompt }); if (!turn.ok) throw Error(turn.error.message);
      await h.engine.turns.whenIdle(); expect(h.store.getTurn(turn.value.id)?.state).toBe("completed");
      expect(h.store.getTurn(turn.value.id)?.prompt).toBe(prompt);
    }
    expect(states).toHaveLength(2);
    expect(states[0]).toMatchObject({ message: expect.stringContaining("approved replacement") });
    expect(states[1]).toMatchObject({ message: expect.stringContaining("Admitted"), args: expect.stringContaining("value") });
    expect(JSON.stringify(states)).not.toMatch(/Original private fixture|canary-l|canary-right/);
    expect(JSON.stringify(model.requests[0])).toContain("approved replacement");
  } finally { await h.engine.close(); service.close(); h.db.close(); }
});

it("records independent shadow answers for the last 16 exchanges without changing protected compaction", async () => {
  const redactor = new Redactor(), canary = 'exchange-left"\nexchange-right';
  redactor.remember("fixture", canary);
  const calls = Array.from({ length: 18 }, (_, index) => call("r" + index, "inspect", { label: ("file-" + index + " ").padEnd(118, "x") + canary }));
  const output = "private output 🐚";
  const h = harness({ model: new ScriptedModel([[...calls, toolCalls], [text("x".repeat(20_000)), stop], [text("y".repeat(20_000)), stop]]),
    tools: [tool({ name: "inspect", effect: "read-only", run: async () => ({ output }) })] });
  const requests: DecisionRequest[] = [], records: DecisionLog[] = [];
  const logged = Promise.withResolvers<void>();
  const service = new DecisionService({ settings: () => ({ mode: "shadow" }), redact: value => redactor.redact(value).text,
    record: row => { records.push(row); logged.resolve(); }, backend: () => ({ id: "fixture", identity: "fixture", local: true,
      run: async request => {
        requests.push(request);
        return { model: "fixture", response: { answers: Object.fromEntries(Object.keys(request.questions).map((id, index) => [id, { type: "yesno", probabilities: { true: index % 2, false: 1 - index % 2 } }])) } };
      },
    }) });
  const store = createCompactionStore(h.db);
  const compacting = new Engine({ sessions: createSessionStore(h.db), turns: h.store, redactor,
    decisions: (request, context) => service.decide(request, { ...context, localOnly: true, workspaceHash: "fixture" }),
    compaction: { store, summarize: async () => { await logged.promise; return { summary: "Preserve the release constraint." }; } },
  });
  try {
    for (const prompt of ["Never modify the release manifest.", "Continue"]) { h.engine.turns.submit(h.sessionId, { prompt }); await h.engine.turns.whenIdle(); }
    const exchanges = h.store.recentToolExchanges(h.sessionId);
    expect(exchanges).toHaveLength(16);
    expect(exchanges[0]?.args).toMatchObject({ label: expect.stringContaining("file-2 ") });
    expect(exchanges.at(-1)?.args).toMatchObject({ label: expect.stringContaining("file-17 ") });
    expect(exchanges.every(call => call.outputBytes === Buffer.byteLength(output))).toBe(true);
    expect(await compacting.turns.compactSession(h.sessionId)).toMatchObject({ ok: true, value: { compacted: true } });
    expect(requests).toHaveLength(1);
    const request = requests[0]!, tools = (request.state as { tools: { id: string; input: string }[] }).tools;
    expect(tools.map(tool => tool.id)).toEqual(Object.keys(request.questions));
    expect(tools.every(tool => request.questions[tool.id]?.instructions.includes(tool.id))).toBe(true);
    expect(tools.every(tool => tool.input.includes("file-"))).toBe(true);
    expect(JSON.stringify([request, records])).not.toMatch(/exchange-l|exchange-right|private output/);
    expect(records[0]).toMatchObject({ mode: "shadow", acted: false, reason: "shadow" });
    expect(Object.values(records[0]!.prediction!).map(answer => answer.value)).toEqual(tools.map((_, index) => Boolean(index % 2)));
    expect(Object.values(records[0]!.effective)).toEqual(tools.map(() => true));
    expect(store.current(h.sessionId)?.candidate.protected.userConstraints).toContain("Never modify the release manifest.");
    expect(h.store.recentToolExchanges(h.sessionId)).toEqual(exchanges);
  } finally { await compacting.close(); await h.engine.close(); service.close(); h.db.close(); }
});

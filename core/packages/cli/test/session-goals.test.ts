import { expect, it } from "vitest";
import { createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { DecisionService, Engine, type DecisionRequest } from "@mermaide/engine";
import { openDecisionStore } from "@mermaide/telemetry";
import { Redactor } from "@mermaide/policy";
import { harness, ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { SessionGoals } from "../src/session-goals.ts";

function fixture(replies: string[]) {
  const db = openDatabase(":memory:"); migrate(db);
  const model = new ScriptedModel(replies.map((reply) => [text(reply), stop]));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), todos: createTodoStore(db), model });
  const created = engine.createSession({}); if (!created.ok) throw new Error(created.error.message);
  return { db, model, engine, id: created.value.id };
}

it("continues with the cheap evaluator's next step and finishes only with passing verification", async () => {
  const h = fixture(["First change.", "Verified result."]);
  let evaluated = 0;
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: ["checks passed"] }), evaluate: async (input) => {
    evaluated++;
    expect(input.objective).toBe("Implement the requested fix.");
    return evaluated === 1 ? { met: false, reason: "One gap remains.", next_step: "Close that gap and check it." } : { met: true, reason: "The requested fix is verified.", next_step: "" };
  } });
  try {
    expect((await goals.command(h.id, "Implement the requested fix.")).ok).toBe(true);
    await goals.idle();
    expect(goals.get(h.id)).toMatchObject({ status: "met", turns: 2 });
    expect(h.model.requests).toHaveLength(2);
    expect(JSON.stringify(h.model.requests[1]!.messages)).toContain("Close that gap and check it.");
  } finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it("does not trust evaluator completion when verification failed and enforces the turn cap", async () => {
  const h = fixture(["Unverified claim.", "Still failing."]);
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 2, verify: async () => ({ passed: false, results: ["test failed"] }), evaluate: async () => ({ met: true, reason: "Claimed done.", next_step: "Retry the failed check." }) });
  try {
    await goals.command(h.id, "Fix the failing check."); await goals.idle();
    expect(goals.get(h.id)).toMatchObject({ status: "limit", turns: 2 });
    expect(h.model.requests).toHaveLength(2);
  } finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it("stops a pending evaluator that ignores cancellation without scheduling another turn", async () => {
  const h = fixture(["First reply."]);
  let began!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: [] }), evaluate: async () => { began(); return new Promise(() => undefined); } });
  try {
    await goals.command(h.id, "Work until stopped."); await started;
    await goals.command(h.id, "stop"); await goals.idle();
    expect(goals.get(h.id)).toMatchObject({ status: "stopped", turns: 1 });
    expect(h.model.requests).toHaveLength(1);
  } finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it.each([true, false])("uses enabled goal advice without accepting legacy completion (verification=%s)", async passed => {
  const h = fixture(["Claimed complete.", "Still working."]);
  const seen: unknown[] = [];
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 2, verify: async () => ({ passed, results: ["verification"] }), evaluate: async () => ({ met: true, reason: "Legacy completed", next_step: "Investigate the remaining gap." }), decisions: async (request, context) => {
    seen.push(request.state); expect(context.messageId).toBeTruthy();
    return { id: "decision", point: "goal_met", mode: "on", prediction: null, effective: { met: passed ? false : true }, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false, settingsKnown: true };
  } });
  try {
    await goals.command(h.id, "Fix it"); await goals.idle();
    expect(goals.get(h.id)).toMatchObject({ status: "limit", turns: 2 });
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(h.model.requests[1]!.messages)).toContain("Investigate the remaining gap.");
  } finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it.each(["off", "shadow"] as const)("preserves the legacy goal evaluator in %s mode", async mode => {
  const h = fixture(["Verified"]);
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: true, reason: "Verified legacy judgment", next_step: "" }), decisions: async request => ({ id: "decision", point: request.point, mode, prediction: null, effective: { met: false }, provenance: {}, acted: false, reason: mode, latencyMs: 0, cached: false, settingsKnown: true }) });
  try { await goals.command(h.id, "Finish"); await goals.idle(); expect(goals.get(h.id)).toMatchObject({ status: "met", turns: 1 }); }
  finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it("accepts positive goal advice only after verification and keeps real message attribution", async () => {
  const h = fixture(["Verified"]); let owner: string | null = null;
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: false, reason: "Conservative legacy", next_step: "Review" }), decisions: async (request, context) => { owner = context.messageId; return { id: "decision", point: request.point, mode: "on", prediction: null, effective: { met: true }, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false, settingsKnown: true }; } });
  try {
    await goals.command(h.id, "Finish"); await goals.idle();
    expect(goals.get(h.id)).toMatchObject({ status: "met", turns: 1, reason: "Verification passed and goal advice confirmed completion." });
    const messages = h.engine.listMessages(h.id); if (!messages.ok) throw new Error("No messages");
    const assistant = messages.value.find(message => message.role === "assistant")!;
    expect(owner).toBe(`${assistant.turnId}:${assistant.ordinal}`);
  }
  finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it("continues uncertain enabled goal advice with a stable fallback gap and retains the repeat limit", async () => {
  const h = fixture(["Claimed done", "Claimed again", "No evidence"]);
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: true, reason: "Legacy done", next_step: "" }), decisions: async request => ({ id: "decision", point: request.point, mode: "on", prediction: null, effective: { met: false }, provenance: {}, acted: false, reason: "low_confidence", latencyMs: 0, cached: false, settingsKnown: true }) });
  try { await goals.command(h.id, "Finish"); await goals.idle(); expect(goals.get(h.id)).toMatchObject({ status: "blocked", turns: 3, reason: expect.stringContaining("same unresolved gap") }); expect(h.model.requests).toHaveLength(3); }
  finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it("does not schedule a goal continuation when a stale rejection receipt cannot be stored", async () => {
  const h = fixture(["First reply", "Must not dispatch"]);
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: false, reason: "One gap", next_step: "Close the gap" }), decisions: async (request, context) => { context.capture?.({ current: () => "cancelled", reject: () => { throw new Error("Rejection storage unavailable"); } }); return { id: "decision", point: request.point, mode: "on", prediction: null, effective: { met: true }, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false, settingsKnown: true }; } });
  try { await goals.command(h.id, "Finish"); await goals.idle(); expect(goals.get(h.id)).toMatchObject({ status: "blocked", turns: 1, reason: "Rejection storage unavailable" }); expect(h.model.requests).toHaveLength(1); }
  finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it.each(["unreadable", "malformed"] as const)("continues conservatively when the configured goal mode is %s", async fault => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const h = fixture(["Claimed done", "Still no trusted judgment"]);
  const records: import("@mermaide/engine").DecisionLog[] = [];
  const service = new DecisionService({ settings: () => { if (fault === "unreadable") throw new Error("Enabled setting storage unreadable"); return { mode: "malformed" as "on" }; }, redact: text => text, record: row => { records.push(row); }, backend: () => { throw new Error("Unreadable settings must not dispatch"); } });
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 2, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: true, reason: "Legacy completion", next_step: "Inspect the remaining gap" }), decisions: createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => false }) });
  try { await goals.command(h.id, "Finish"); await goals.idle(); expect(goals.get(h.id)).toMatchObject({ status: "limit", turns: 2 }); expect(records).toMatchObject([{ mode: "off", reason: "invalid", acted: false }, { mode: "off", reason: "invalid", acted: false }]); }
  finally { await goals.close(); await h.engine.close(); service.close(); h.db.close(); }
});

it.each(["expanded_state", "redaction", "receipt"] as const)("keeps known off goal completion after a later %s failure", async fault => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const h = fixture(["Verified reply", "Must not need another turn"]);
  const records: import("@mermaide/engine").DecisionLog[] = [];
  const service = new DecisionService({ settings: () => ({ mode: "off" }), redact: text => { if (fault === "redaction") throw new Error("Redactor unavailable"); return fault === "expanded_state" ? text.repeat(1000) : text; }, record: row => { if (fault === "receipt") throw new Error("Receipt storage unavailable"); records.push(row); }, backend: () => { throw new Error("Off mode cannot dispatch"); } });
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 2, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: true, reason: "Verified legacy completion", next_step: "Review" }), decisions: createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => false }) });
  try { await goals.command(h.id, "Finish"); await goals.idle(); expect(goals.get(h.id)).toMatchObject({ status: "met", turns: 1 }); expect(h.model.requests).toHaveLength(1); expect(records.every(record => !("settingsKnown" in record))).toBe(true); }
  finally { await goals.close(); await h.engine.close(); service.close(); h.db.close(); }
});

it.each(["changed", "unreadable"] as const)("does not reuse known-off completion after its settings become %s", async fault => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const h = fixture(["Claimed complete", "Recheck still required"]); let reads = 0;
  const service = new DecisionService({ settings: () => { if (++reads === 1) return { mode: "off", revision: 0 }; if (fault === "unreadable") throw new Error("Settings became unreadable"); return { mode: "on", revision: 1 }; }, redact: text => text, record: () => {}, backend: () => { throw new Error("No paid calls in this fixture"); } });
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 2, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: true, reason: "Legacy met", next_step: "Inspect the remaining gap" }), decisions: createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => false }) });
  try { await goals.command(h.id, "Finish"); await goals.idle(); expect(goals.get(h.id)).toMatchObject({ status: "limit", turns: 2 }); }
  finally { await goals.close(); await h.engine.close(); service.close(); h.db.close(); }
});

it.each(["source", "signal"] as const)("keeps known settings provenance when only the %s is cancelled", async fault => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const controller = new AbortController(); if (fault === "signal") controller.abort();
  const service = new DecisionService({ settings: () => ({ mode: "off" }), redact: text => text, record: () => {}, backend: () => { throw new Error("Off cannot dispatch"); } });
  try {
    const result = await createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => false })({ point: "goal_met", state: "Goal", questions: { met: { type: "yesno", instructions: "Complete?" } } }, { sessionId: "session", turnId: "turn", messageId: null, signal: controller.signal, isCurrent: () => fault !== "source", fallback: { met: false }, eligible: { met: [false, true] }, verificationPassed: true });
    expect(result).toMatchObject({ mode: "off", settingsKnown: true, reason: "cancelled", acted: false });
  } finally { service.close(); }
});

it("rechecks passing workspace evidence after goal inference before reporting completion", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "mermaide-goal-evidence-")), file = join(root, "verified.txt");
  writeFileSync(file, "passes");
  const canary = 'goal-left"\ngoal-right', redactor = new Redactor();
  redactor.remember("fixture", canary);
  const assistant = "Assistant reply " + Array.from({ length: 1000 }, (_, index) => "word" + index).join(" ");
  const h = fixture([assistant.slice(0, 3992) + canary]);
  const state = openDecisionStore(join(root, "telemetry.db"), { workspaceHash: "fixture" });
  const requests: DecisionRequest[] = [], rejections: string[] = [];
  let decisionId = "", verifications = 0;
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => redactor.redact(text).text,
    record: row => { state.append(row); decisionId = row.id; },
    reject: (id, reason) => { state.rejectApplication(id, reason); rejections.push(reason); },
    backend: () => ({ id: "fixture", local: true, identity: "fixture", run: async request => {
      requests.push(request);
      writeFileSync(file, "fails");
      return { model: "fixture", response: { answers: { met: { type: "yesno", probabilities: { true: 1, false: 0 } } } } };
    } }) });
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 1, redact: text => redactor.redact(text).text,
    evaluate: async () => ({ met: false, reason: "Inspect", next_step: "Check the file" }),
    verify: async () => { verifications++; return { passed: readFileSync(file, "utf8") === "passes", results: ["verified.txt".padEnd(1990, "x") + canary] }; },
    decisions: (request, context) => service.decide(request, { ...context, workspaceHash: "fixture", localOnly: true }),
  });
  try {
    createTodoStore(h.db).set(h.id, [{ id: "next", content: "Review fixture " + canary, status: "completed" }], new Date().toISOString());
    await goals.command(h.id, "Ensure the file passes".padEnd(3992, "x") + canary); await goals.idle();
    expect(goals.publicState(h.id)?.status).toBe("limit");
    expect(verifications).toBe(2);
    expect(rejections).toEqual(["cancelled"]);
    expect(state.get(decisionId)).toMatchObject({ acted: false, reason: "cancelled", effective: { met: false }, prediction: { met: { value: true } } });
    expect(requests[0]?.state).toMatchObject({ objective: expect.stringContaining("Ensure the file passes"), lastAssistant: expect.stringContaining("Assistant reply"), todos: expect.stringContaining("Review fixture"), verification: { passed: true, results: expect.stringContaining("verified.txt") } });
    expect(JSON.stringify(requests)).not.toMatch(/goal-l|goal-right/);
  } finally { await goals.close(); service.close(); state.close(); await h.engine.close(); h.db.close(); rmSync(root, { recursive: true }); }
});

it.each(["Restore", "Stop", "todo edit"] as const)("rejects retained goal completion on %s during final verification", async change => {
  const h = harness({ model: new ScriptedModel([[text("Work complete"), stop]]), withTodos: true, checkpoints: { unavailable: "Fixture has no file edits" } });
  const pending = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), rejections: string[] = [];
  let checks = 0;
  const goals = new SessionGoals({ engine: h.engine, maxTurns: 1, evaluate: async () => ({ met: false, reason: "Inspect", next_step: "Check progress" }),
    verify: async () => { if (++checks === 2) { pending.resolve(); await finish.promise; } return { passed: true, results: [] }; },
    decisions: async (request, context) => {
      context.capture?.({ current: () => null, reject: reason => { rejections.push(reason); } });
      return { id: "fixture", point: request.point, mode: "on", settingsKnown: true, prediction: null, effective: { met: true }, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false };
    },
  });
  try {
    await goals.command(h.sessionId, "Check progress"); await pending.promise;
    if (change === "Restore") {
      const turnId = goals.get(h.sessionId)!.turnId!;
      expect(await h.engine.changes?.revert(h.sessionId, { turnId })).toMatchObject({ ok: true });
    } else if (change === "Stop") await goals.command(h.sessionId, "stop");
    else createTodoStore(h.db).set(h.sessionId, [{ id: "remaining", content: "Unfinished work", status: "pending" }], new Date().toISOString());
    finish.resolve(); await goals.idle();
    expect(goals.publicState(h.sessionId)?.status).toBe(change === "todo edit" ? "limit" : "stopped");
    expect(rejections).toEqual(["cancelled"]);
  } finally { finish.resolve(); await goals.close(); await h.engine.close(); h.db.close(); }
});

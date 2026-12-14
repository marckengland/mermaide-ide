import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { initShellParser, PolicyEngine, Redactor } from "@mermaide/policy";
import { createPermissionReviewStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { ok } from "@mermaide/protocol";
import { Engine, TurnEngine, defaultIds, policyToolPolicy, type ToolHooks, type DecisionAdvisor } from "../src/index.ts";
import { call, ScriptedModel, stop, text, tool, toolCalls, type ScriptStep } from "./support/scripted.ts";

const cleanups: (() => Promise<void>)[] = [];
beforeAll(() => initShellParser());
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function setup(options: { decisions?: DecisionAdvisor; verdict?: "approve" | "deny"; hooks?: Pick<ToolHooks, "preToolUse">; maxDenials?: number; steps?: readonly ScriptStep[] } = {}) {
  const { PermissionReviewer } = await import("../src/permission-reviewer.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "permission-reviewer-"))), workspace = join(root, "workspace");
  mkdirSync(join(workspace, "src"), { recursive: true });
  const file = join(workspace, "src/a.txt"); writeFileSync(file, "before");
  const policy = PolicyEngine.createSync({ workspace, home: join(root, "home"), userConfigDir: join(root, "home/.mermaide"), git: { defaultBranches: () => ["main"], currentBranch: () => "feature" }, layers: [{ source: "workspace", file: null, config: { version: 1, reviewer: { enabled: true, kinds: ["write"], maxDenials: options.maxDenials ?? 3 } } }] });
  const db = openDatabase(":memory:"); migrate(db);
  const turns = createTurnStore(db), store = createPermissionReviewStore(db), redactor = new Redactor(), trace: string[] = [];
  let reviews = 0;
  const request = async () => { reviews++; trace.push("review"); return { decision: options.verdict ?? "approve", reason: "A bounded workspace edit.", model: "fake/review" }; };
  const reviewer = new PermissionReviewer({ policy, store, request, redact: (value) => redactor.redact(value).text });
  const write = tool({ name: "write", effect: "idempotent", permissions: () => [{ kind: "read", target: "src/a.txt" }, { kind: "write", target: "src/a.txt" }], run: async () => { trace.push("run"); writeFileSync(file, "after"); return { output: "Written.", editedFiles: ["src/a.txt"] }; } });
  const model = new ScriptedModel(options.steps ?? [[call("write", "write", { path: "src/a.txt", content: "after" }), toolCalls], [text("Done."), stop]]);
  const owner = new Engine({ sessions: createSessionStore(db), turns });
  const turnEngine = new TurnEngine({ sessions: createSessionStore(db), turns, events: owner.events, clock: Date.now, ids: defaultIds(Date.now), model, tools: [write], policy: policyToolPolicy(policy), permissionReviewer: reviewer, ...(options.decisions ? { decisions: options.decisions } : {}), redactor, hooks: { postToolUse: async () => ({ feedback: null }), ...options.hooks ?? { preToolUse: async () => { trace.push("hook"); return { decision: "allow" }; } } }, checkpoints: { beforeEdit: async () => { trace.push("checkpoint"); return ok(undefined); }, restoring: () => false } });
  const engine = { turns: turnEngine, createSession: owner.createSession.bind(owner) };
  const created = engine.createSession({ model: "fake/primary" }); if (!created.ok) throw new Error(created.error.message);
  cleanups.push(async () => { await engine.turns.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const submit = () => { const value = engine.turns.submit(created.value.id, { prompt: "Update the ordinary source file." }); if (!value.ok) throw new Error(value.error.message); return value.value.id; };
  return { root, file, policy, db, turns, store, redactor, trace, reviewer, write, engine, sessionId: created.value.id, request, submit, reviews: () => reviews };
}

describe("review-role permission approval", () => {
  it("revokes a model approval when a hook changes the reviewed file, then accepts explicit user confirmation", async () => {
    let file = "";
    const s = await setup({ hooks: { preToolUse: async () => { writeFileSync(file, "changed during hook"); return { decision: "allow" }; } } });
    file = s.file;
    const id = s.submit(); await s.engine.turns.whenIdle();
    expect(s.turns.getTurn(id)?.state).toBe("awaiting_user");
    expect(s.trace).not.toContain("run");
    const cards = s.engine.turns.listAttention({});
    if (!cards.ok || !cards.value[0]) throw new Error("Missing stale-action card.");
    expect(await s.engine.turns.answerAttention(cards.value[0].id, { optionId: "allow" })).toMatchObject({ ok: true });
    await s.engine.turns.whenIdle();
    expect(s.turns.getTurn(id)?.state).toBe("completed");
    expect(readFileSync(s.file, "utf8")).toBe("after");
    expect(s.reviews()).toBe(1);
  });

  it("leaves a hook ask with the user without reviewing it again", async () => {
    const s = await setup({ hooks: { preToolUse: async () => ({ decision: "ask", reason: "Please confirm the project hook.", hook: "fixture" }) } });
    const id = s.submit(); await s.engine.turns.whenIdle();
    expect(s.turns.getTurn(id)?.state).toBe("awaiting_user");
    expect(s.trace).not.toContain("run"); expect(s.reviews()).toBe(1);
    const cards = s.engine.turns.listAttention({});
    if (!cards.ok || !cards.value[0]) throw new Error("Missing hook card.");
    expect(await s.engine.turns.answerAttention(cards.value[0].id, { optionId: "allow" })).toMatchObject({ ok: true });
    await s.engine.turns.whenIdle();
    expect(s.turns.getTurn(id)?.state).toBe("completed"); expect(s.reviews()).toBe(1);
    expect(readFileSync(s.file, "utf8")).toBe("after");
  });

  it("approves a low-risk ask once and retains the hook and checkpoint gates", async () => {
    const s = await setup(); const id = s.submit(); await s.engine.turns.whenIdle();
    expect(s.turns.getTurn(id)?.state).toBe("completed");
    expect(s.trace).toEqual(["review", "hook", "checkpoint", "run"]);
    expect(readFileSync(s.file, "utf8")).toBe("after");
    const receipt = s.store.receipt(s.turns.toolCallsForTurn(id)[0]!.id);
    expect(receipt).toMatchObject({ decision: "approve", model: "fake/review", sessionId: s.sessionId });
    expect(s.engine.turns.listAttention({})).toMatchObject({ ok: true, value: [] });
  });

  it("cannot turn the automatic policy approval into a hook override", async () => {
    const s = await setup({ hooks: { preToolUse: async () => ({ decision: "deny", reason: "The project hook denied this edit." }) } });
    const id = s.submit(); await s.engine.turns.whenIdle();
    expect(s.reviews()).toBe(1); expect(s.trace).not.toContain("run");
    expect(readFileSync(s.file, "utf8")).toBe("before");
    expect(s.turns.toolCallsForTurn(id)[0]?.status).toBe("denied");
  });

  it("accumulates denials across turns and stops reviewing after the session cutoff", async () => {
    const steps: ScriptStep[] = [];
    for (let index = 0; index < 4; index++) steps.push([call(`write-${index}`, "write", { path: "src/a.txt", content: "after" }), toolCalls], [text("Stopped."), stop]);
    const s = await setup({ verdict: "deny", steps });
    for (let index = 0; index < 4; index++) {
      const id = s.submit(); await s.engine.turns.whenIdle();
      expect(s.turns.getTurn(id)?.state).toBe("awaiting_user");
      const cards = s.engine.turns.listAttention({}); if (!cards.ok || !cards.value[0]) throw new Error("Missing human approval card.");
      expect(await s.engine.turns.answerAttention(cards.value[0].id, { optionId: "deny" })).toMatchObject({ ok: true });
      await s.engine.turns.whenIdle();
    }
    expect(s.reviews()).toBe(3); expect(s.store.state(s.sessionId)).toMatchObject({ denials: 3, disabled: true });
    expect(s.trace).not.toContain("run"); expect(readFileSync(s.file, "utf8")).toBe("before");
  });
});

it("safe tool advice retains policy review, hooks, and checkpoint order", async () => {
  const s = await setup({ decisions: async (request, context) => ({ id: "decision", point: request.point, mode: "on", prediction: null, effective: { risk: "safe" }, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false, ...(context.permissionFloor ? { permission: context.permissionFloor } : {}) }) });
  const id = s.submit(); await s.engine.turns.whenIdle();
  expect(s.turns.getTurn(id)?.state).toBe("completed");
  expect(s.trace).toEqual(["review", "hook", "checkpoint", "run"]);
});

it("retains a required human risk ask across shutdown while later call advice is pending", async () => {
  let predictions = 0, began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const s = await setup({ steps: [[call("first", "write", { path: "src/a.txt", content: "after" }), call("second", "write", { path: "src/a.txt", content: "after" }), toolCalls]], decisions: async (request, context) => {
    if (request.point !== "tool_risk") throw new Error("Unexpected point");
    if (++predictions === 2) { began(); await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true })); }
    return { id: "decision", point: request.point, mode: "on", prediction: null, effective: { risk: "risky" }, provenance: {}, acted: true, reason: null, latencyMs: 0, cached: false };
  } });
  const id = s.submit(); await started; await s.engine.turns.close();
  expect(s.turns.pendingApprovals(id)).toHaveLength(2);
  expect(s.turns.listAttention({ turnId: id, pending: true })).toHaveLength(1);
  const { PermissionReviewer } = await import("../src/permission-reviewer.ts");
  const recovered = new Engine({ sessions: createSessionStore(s.db), turns: s.turns, model: new ScriptedModel([[text("Done"), stop]]), tools: [s.write], policy: policyToolPolicy(s.policy), permissionReviewer: new PermissionReviewer({ policy: s.policy, store: s.store, request: s.request, redact: value => s.redactor.redact(value).text }) });
  try {
    recovered.turns.recover(); await recovered.turns.whenIdle();
    expect(s.turns.getTurn(id)?.state).toBe("awaiting_user");
    expect(s.trace).not.toContain("run"); expect(s.reviews()).toBe(1);
    const cards = recovered.turns.listAttention({}); if (!cards.ok) throw new Error(cards.error.message);
    expect(cards.value.filter(card => card.kind === "permission" && card.status === "pending")).toHaveLength(1);
  } finally { await recovered.close(); }
});

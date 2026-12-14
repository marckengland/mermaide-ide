import { afterEach, expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import * as storage from "@mermaide/storage";
import { Router } from "../src/router.ts";

const sessionId = SessionId.parse("ses_0000000000000000000000000a");
const turnId = TurnId.parse("trn_0000000000000000000000000a");
const at = "2026-11-03T00:00:00.000Z";
const databases: storage.Db[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture() {
  const db = storage.openDatabase(":memory:"); databases.push(db); storage.migrate(db);
  db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Implement', 'fingerprint', ?, ?)").run(turnId, sessionId, at, at);
  const store = storage.createRoutingStore(db);
  const create = () => new Router({ store, available: async () => true, estimate: (_model, input) => input.inputTokens / 1_000_000 });
  const input = { key: "session:" + sessionId, sessionId, turnId, step: 1, kind: "task" as const, roles: { default: ["test/first", "test/second"], escalation: ["test/strong"] } };
  return { db, store, create, input };
}

it("retains task pins, failure counts, deduplication and pending escalation across router recreation", async () => {
  const h = fixture(); let router = h.create();
  await router.select(h.input); router.emitted(h.input.key);
  router.verification(h.input.key, { id: "failed1", passed: false });
  router.edited(h.input.key, { id: "edit1", files: ["__proto__", "src/a.ts"] });
  router = h.create();
  router.verification(h.input.key, { id: "failed1", passed: false });
  expect(router.state(h.input.key)?.failures).toBe(1);
  expect(router.state(h.input.key)?.edits.__proto__).toBe(1);
  router.verification(h.input.key, { id: "failed2", passed: false });
  expect((await router.select({ ...h.input, step: 2 })).model).toBe("test/first");
  router = h.create(); router.checkpoint(h.input.key, { id: "accept", kind: "accepted" });
  expect((await router.select({ ...h.input, step: 3 })).reason).toBe("escalation:verification");
  expect(h.create().state(h.input.key)?.model).toBe("test/second");
  expect(h.create().decisions(turnId).map((item) => item.reason)).toContain("escalation-pending:verification");
});

it("preserves decision identities and turn ownership when a reused task session changes role", async () => {
  const h = fixture(), router = h.create();
  const first = await router.select(h.input);
  const nextTurn = TurnId.parse("trn_0000000000000000000000000b");
  h.db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'completed', 'Continue', 'two', ?, ?)").run(nextTurn, sessionId, at, at);
  router.bind({ key: h.input.key, sessionId, role: "frontend", model: "test/second", pinned: false, kind: "task", id: "rebind" });
  const second = await router.select({ ...h.input, turnId: nextTurn, roles: { ...h.input.roles, frontend: ["test/second"] } });
  expect(second.id).not.toBe(first.id);
  expect(h.store.decisions(turnId)).toEqual([first]);
  expect(h.store.decisions(nextTurn)).toEqual([second]);
});

it("rejects attempts to reuse a decision ID for a different turn", async () => {
  const h = fixture(), router = h.create(), first = await router.select(h.input);
  const nextTurn = TurnId.parse("trn_0000000000000000000000000b");
  h.db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'completed', 'Continue', 'two', ?, ?)").run(nextTurn, sessionId, at, at);
  expect(() => h.store.save(h.input.key, { ...router.state(h.input.key), turnId: nextTurn }, { ...first, turnId: nextTurn })).toThrow(/owner/i);
  expect(h.store.decisions(turnId)).toEqual([first]);
  expect(h.store.decisions(nextTurn)).toEqual([]);
});

it("allows role fallback only before output at a clean checkpoint and records its actual model", async () => {
  const h = fixture(), router = h.create(); await router.select(h.input);
  expect(router.fallbackChain(h.input.key)).toEqual(["test/first", "test/second"]);
  router.fallback(h.input.key, "test/second", "fallback:overloaded");
  expect(h.create().decisions(turnId).at(-1)).toMatchObject({ model: "test/second", reason: "fallback:overloaded", estimatedCost: null });
  router.emitted(h.input.key);
  expect(router.fallbackChain(h.input.key)).toEqual(["test/second"]);
  expect(() => router.fallback(h.input.key, "test/first", "fallback:network")).toThrow(/checkpoint/);
});

it("saves a selected pin and its decision in one transaction", async () => {
  const h = fixture();
  h.db.exec("CREATE TRIGGER refuse_decision BEFORE INSERT ON routing_decisions BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END;");
  await expect(h.create().select(h.input)).rejects.toThrow("fixture refusal");
  expect(h.store.load(h.input.key)).toBeUndefined();
  expect(h.store.decisions(turnId)).toEqual([]);
  h.db.exec("DROP TRIGGER refuse_decision");
  expect((await h.create().select(h.input)).reason).toBe("role-first");
});

it("updates an explicit estimate without inventing a cost for unknown input", async () => {
  const h = fixture(), router = h.create(); const decision = await router.select(h.input);
  expect(decision.estimatedCost).toBeNull();
  router.estimate(h.input.key, decision, { inputTokens: 1000, expectedOutputTokens: 100 });
  expect(h.create().decisions(turnId)).toHaveLength(1);
  expect(h.create().decisions(turnId)[0]?.estimatedCost).toBe(0.001);
});

it("does not authorize a checkpoint that an enclosing database transaction rolled back", async () => {
  const h = fixture(), router = h.create(); await router.select(h.input); router.emitted(h.input.key);
  router.verification(h.input.key, { id: "fail1", passed: false });
  router.verification(h.input.key, { id: "fail2", passed: false });
  expect(() => h.db.transaction(() => { router.checkpoint(h.input.key, { id: "accept", kind: "accepted" }); throw new Error("outer rollback"); })()).toThrow("outer rollback");
  expect(router.state(h.input.key)?.checkpoint).toBe(false);
  expect((await router.select({ ...h.input, step: 2 })).model).toBe("test/first");
});

it("fails closed on corrupted durable state instead of silently resetting a task pin", async () => {
  const h = fixture(); await h.create().select(h.input);
  h.db.prepare("UPDATE routing_state SET data = '{}' WHERE scope = ?").run(h.input.key);
  await expect(h.create().select(h.input)).rejects.toThrow();
  expect(h.store.decisions(turnId)).toHaveLength(1);
});

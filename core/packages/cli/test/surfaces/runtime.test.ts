import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Attention, SessionId, TurnId } from "@mermaide/protocol";
import { SurfaceStore } from "../../src/surfaces/store.ts";
import { SurfaceRuntime, type SurfaceCore, type SurfaceTurn } from "../../src/surfaces/runtime.ts";
import type { SurfaceInput, SurfaceMessage } from "../../src/surfaces/codecs.ts";
const session = SessionId.parse("ses_01arz3ndektsv4rrffq69g5fav"), turn = TurnId.parse("trn_01arz3ndektsv4rrffq69g5fav");
const roots: string[] = []; afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "surface-runtime-"))); roots.push(root);
  const store = new SurfaceStore(root, "a".repeat(32)), config = store.configure({ kind: "telegram", users: ["123", "124"], tokenRef: "messaging:telegram", disclose: true });
  let now = Date.parse("2026-11-09T00:00:00Z"), created = 0, submitted = 0, answered = 0, stopped = 0;
  const sent: { room: string; message: SurfaceMessage }[] = []; const calls: unknown[] = [];
  let current: SurfaceTurn = { id: turn, sessionId: session, state: "running", operationKey: null };
  let cards: Attention[] = [Attention.parse({ id: "att_" + "a".repeat(32), sessionId: session, turnId: turn, kind: "question", status: "pending", summary: "Choose a file", detail: { toolCallId: null, question: "Which file?" }, options: [{ id: "main", label: "Main" }], allowText: true, answer: null, createdAt: new Date(now).toISOString(), resolvedAt: null })];
  const core: SurfaceCore = {
    async create() { created++; calls.push({ mode: "supervised" }); return session; },
    async submit(id, prompt, operationKey) { submitted++; calls.push({ id, prompt, operationKey }); current = { ...current, operationKey }; return turn; },
    async turns() { return [current]; }, async turn() { return current; }, async attention() { return cards; },
    async answer() { answered++; cards = []; }, async stop() { stopped++; }, async result() { return "Final answer secret-canary"; },
  };
  const build = () => new SurfaceRuntime({ config, store, core, clock: () => now, redact: text => text.replaceAll("secret-canary", "[redacted]"), send: async (room, message) => { sent.push({ room, message }); } });
  const runtime = build(); let ordinal = 0;
  const input = (text: string, user = "123", room = user): SurfaceInput => ({ event: String(++ordinal), user, room, at: now, text });
  return { store, config, runtime, core, sent, calls, build, input, counts: () => ({ created, submitted, answered, stopped }), complete: () => { current = { ...current, state: "completed" }; }, cards: (value: Attention[]) => { cards = value; }, card: () => cards[0]!, advance: () => { now += 11 * 60_000; } };
}

it("admits only allowlisted users, creates supervised work once, and never stores prompts", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new outsider", "999")); expect(f.counts().created).toBe(0); expect(f.sent).toEqual([]);
  const event = f.input("new inspect project"); await f.runtime.receive(event); await f.runtime.receive(event);
  expect(f.counts()).toMatchObject({ created: 1, submitted: 1 }); expect(f.calls).toContainEqual({ mode: "supervised" });
  expect(f.calls).toContainEqual({ id: session, prompt: "inspect project", operationKey: expect.stringMatching(/^surface-[a-f0-9]{64}$/) });
  expect(readFileSync(f.store.stateFile, "utf8")).not.toContain("inspect project");
  await f.runtime.receive(f.input("say second")); expect(f.counts().submitted).toBe(1);
  await f.runtime.receive(f.input("stop", "124")); expect(f.counts().stopped).toBe(0);
  await f.runtime.receive(f.input("stop")); expect(f.counts().stopped).toBe(1);
});

it("binds buttons to the current user, room, session and complete current card", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new inspect")); await f.runtime.tick();
  const button = f.sent.flatMap(s => s.message.buttons ?? [])[0]!; expect(button.id).toMatch(/^[a-f0-9]{32}$/);
  await f.runtime.receive({ ...f.input("", "124"), action: button.id });
  await f.runtime.receive({ ...f.input("", "123", "124"), action: button.id }); expect(f.counts().answered).toBe(0);
  f.cards([Attention.parse({ ...f.card(), detail: { toolCallId: null, question: "Different question" } })]);
  await f.runtime.receive({ ...f.input(""), action: button.id }); expect(f.counts().answered).toBe(0);
  await f.runtime.tick(); const fresh = f.sent.flatMap(s => s.message.buttons ?? []).at(-1)!;
  await f.runtime.receive({ ...f.input(""), action: fresh.id }); await f.runtime.receive({ ...f.input(""), action: fresh.id }); expect(f.counts().answered).toBe(1);
});

it("rechecks configuration after asynchronous reads and refuses redacted or incomplete approvals", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new inspect"));
  f.cards([Attention.parse({ ...f.card(), detail: { toolCallId: null, question: "secret-canary" } })]); await f.runtime.tick(); expect(f.sent.flatMap(s => s.message.buttons ?? [])).toEqual([]);
  f.cards([Attention.parse({ ...f.card(), detail: { toolCallId: null, question: "x".repeat(2500) } })]); await f.runtime.tick(); expect(f.sent.flatMap(s => s.message.buttons ?? [])).toEqual([]);
  const before = f.sent.length; f.core.attention = async () => { f.store.disable("telegram"); return []; };
  await f.runtime.tick(); expect(f.sent).toHaveLength(before); await f.runtime.receive(f.input("say revoked")); expect(f.counts().submitted).toBe(1);
});

it("delivers a redacted result with its Core receipt after restart, without replaying work", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new inspect")); f.complete(); f.cards([]);
  const restarted = f.build(); await restarted.tick(); await restarted.tick();
  const results = f.sent.filter(s => s.message.text.includes("Final answer")); expect(results).toHaveLength(1);
  expect(results[0]!.message.text).toContain("[redacted]"); expect(results[0]!.message.text).toContain(turn); expect(results[0]!.message.text).toContain(session); expect(results[0]!.message.text).toContain("completed");
  expect(f.counts().submitted).toBe(1); expect(readFileSync(f.store.stateFile, "utf8")).not.toContain("Final answer");
  await restarted.receive(f.input("say next")); expect(f.counts().submitted).toBe(2);
});

it("reconciles an uncertain submission by operation key without a second model request", async () => {
  const f = fixture(); const submit = f.core.submit;
  f.core.submit = async (...args) => { await submit(...args); throw new Error("lost HTTP response"); };
  await f.runtime.receive(f.input("new inspect")); expect(f.store.state().bindings[0]!.turn).toBeNull();
  f.complete(); f.cards([]); await f.build().tick(); expect(f.counts().submitted).toBe(1); expect(f.store.state().bindings[0]!.turn).toBe(turn);
  expect(f.sent.some(s => s.message.text.includes("Final answer"))).toBe(true);
});

it("expires buttons and old messages without allowing a delayed replay", async () => {
  const f = fixture(), event = f.input("new inspect"); await f.runtime.receive(event); await f.runtime.tick();
  const button = f.sent.flatMap(s => s.message.buttons ?? [])[0]!; f.advance();
  await f.runtime.receive({ ...f.input(""), action: button.id }); await f.runtime.receive(event); expect(f.counts().answered).toBe(0); expect(f.counts().created).toBe(1);
  const cold = f.build(); await cold.receive({ ...f.input(""), action: button.id }); expect(f.counts().answered).toBe(0);
});

it("offers a fresh preview after displayed buttons expire", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new inspect")); await f.runtime.tick();
  const old = f.sent.flatMap(s => s.message.buttons ?? [])[0]!; f.advance(); await f.runtime.tick();
  const fresh = f.sent.flatMap(s => s.message.buttons ?? []).at(-1)!; expect(fresh.id).not.toBe(old.id);
  await f.runtime.receive({ ...f.input(""), action: fresh.id }); expect(f.counts().answered).toBe(1);
});

it("does not inherit old sessions when a credential reference resolves to a different bot", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new inspect")); f.complete(); f.cards([]); const sent = f.sent.length;
  const replacement = new SurfaceRuntime({ config: f.config, authority: "b".repeat(64), store: f.store, core: f.core, redact: v => v, send: async (room, message) => { f.sent.push({ room, message }); } });
  await replacement.tick(); await replacement.receive(f.input("stop")); expect(f.sent).toHaveLength(sent); expect(f.counts().stopped).toBe(0);
});

it("does not submit or answer when consent is revoked during an asynchronous Core read", async () => {
  const f = fixture(); f.core.create = async () => { f.store.disable("telegram"); return session; };
  await f.runtime.receive(f.input("new inspect")); expect(f.counts().submitted).toBe(0);
  const g = fixture(); await g.runtime.receive(g.input("new inspect")); await g.runtime.tick(); const button = g.sent.flatMap(s => s.message.buttons ?? [])[0]!;
  g.core.attention = async () => { g.store.disable("telegram"); return [g.card()]; };
  await g.runtime.receive({ ...g.input(""), action: button.id }); expect(g.counts().answered).toBe(0);
});

it("continues delivering another owner's result when the first conversation is broken", async () => {
  const f = fixture(); await f.runtime.receive(f.input("new inspect")); f.complete(); f.cards([]);
  const state = f.store.state(), good = state.bindings[0]!, missing = TurnId.parse("trn_00000000000000000000000002");
  state.bindings = [{ ...good, turn: missing }, { ...good, user: "124", room: "124" }]; f.store.save(state);
  const read = f.core.turn; f.core.turn = async id => { if (id === missing) throw new Error("Deleted turn"); return read(id); };
  await expect(f.runtime.tick()).rejects.toThrow();
  expect(f.sent.some(s => s.room === "124" && s.message.text.includes("Core receipt: completed"))).toBe(true);
  await expect(f.runtime.tick()).rejects.toThrow(); expect(f.sent.filter(s => s.room === "124" && s.message.text.includes("Core receipt: completed"))).toHaveLength(1);
});

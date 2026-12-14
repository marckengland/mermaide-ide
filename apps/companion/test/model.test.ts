import { expect, it } from "vitest";
import { CompanionSessionSnapshot, SessionId, type CompanionReply, type PhoneCommand, type PhoneState } from "@mermaide/companion";
import { CompanionModel } from "../src/model.ts";

const id = SessionId.parse("ses_00000000000000000000000001"), otherId = SessionId.parse("ses_00000000000000000000000002");
const paired: PhoneState = { state: "paired", relayUrl: "https://relay.example", routeId: "a".repeat(64), device: { name: "Phone", fingerprint: "b".repeat(16) }, error: null };
const snapshot = (sessionId = id) => CompanionSessionSnapshot.parse({ session: { id: sessionId, title: "Session", status: "idle", pinned: false, updatedAt: "2026-11-04T00:00:00.000Z" }, history: { messages: [], before: null }, attention: [], moreAttention: false });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
function fixture(reply: (command: PhoneCommand) => Promise<CompanionReply>) {
  const calls: PhoneCommand[] = [];
  const model = new CompanionModel({ request: async command => { calls.push(command); return reply(command); }, start: async () => {}, pause: async () => {}, pair: async () => {}, forget: async () => {}, close: async () => {} });
  model.link(paired); return { model, calls };
}

it("discards a late session response after selection changes and never creates another session", async () => {
  const old = deferred<CompanionReply>();
  const { model, calls } = fixture(async command => command.type === "attach" ? { type: "accepted", id: "request_0001", sessionId: command.sessionId, turnId: null } : command.type === "read_session" && command.sessionId === id ? old.promise : { type: "session", id: "request_0002", data: snapshot(otherId) });
  const first = model.select(id); await expect.poll(() => calls.some(command => command.type === "read_session" && command.sessionId === id)).toBe(true); await model.select(otherId); old.resolve({ type: "session", id: "request_0001", data: snapshot() }); await first;
  expect(model.state.session?.session.id).toBe(otherId); expect(model.state.activeSessionId).toBe(otherId);
  expect(calls.every(command => ["attach", "read_session"].includes(command.type))).toBe(true);
});

it("locks a pending reply, preserves the selected ID, and clears private data when pairing changes", async () => {
  const sent = deferred<CompanionReply>(); const { model, calls } = fixture(async command => command.type === "attach" ? { type: "accepted", id: "request_0001", sessionId: id, turnId: null } : command.type === "read_session" ? { type: "session", id: "request_0001", data: snapshot() } : sent.promise);
  await model.select(id); const first = model.reply("Private reply"); await model.reply("Duplicate tap");
  expect(calls.filter(command => command.type === "submit_reply")).toEqual([{ type: "submit_reply", sessionId: id, text: "Private reply" }]); expect(model.state.busy).toBe(true);
  model.link({ ...paired, state: "pending", routeId: "c".repeat(64) });
  sent.resolve({ type: "accepted", id: "request_0001", sessionId: id, turnId: null }); await first;
  expect(model.state.session).toBeNull(); expect(model.state.activeSessionId).toBeNull(); expect(model.state.notice).toBeNull();
});

it("does not release a newer action lock when an old workspace response finishes", async () => {
  const first = deferred<CompanionReply>(), second = deferred<CompanionReply>(); let actions = 0;
  const { model, calls } = fixture(async command => command.type === "read_session" ? { type: "session", id: "request_0001", data: snapshot() } : command.type === "attach" ? { type: "accepted", id: "request_0001", sessionId: id, turnId: null } : ++actions === 1 ? first.promise : second.promise);
  await model.select(id); const old = model.reply("Old workspace");
  model.link({ ...paired, routeId: "c".repeat(64) }); await model.select(id); const current = model.reply("Current workspace");
  first.resolve({ type: "accepted", id: "request_0001", sessionId: id, turnId: null }); await old;
  expect(model.state.busy).toBe(true); await model.reply("Duplicate current tap");
  expect(calls.filter(command => command.type === "submit_reply")).toHaveLength(2);
  second.resolve({ type: "accepted", id: "request_0002", sessionId: id, turnId: null }); await current; expect(model.state.busy).toBe(false);
});

it("confirms an action after a transport reconnect within the same paired workspace", async () => {
  const sent = deferred<CompanionReply>(); const { model } = fixture(async command => command.type === "read_session" ? { type: "session", id: "request_0001", data: snapshot() } : command.type === "attach" ? { type: "accepted", id: "request_0001", sessionId: id, turnId: null } : sent.promise);
  await model.select(id); const action = model.reply("A reply with a lost acknowledgement");
  model.link({ ...paired, state: "offline", error: "offline" }); expect(model.state.session).toBeNull(); expect(model.state.busy).toBe(true);
  model.link(paired); sent.resolve({ type: "accepted", id: "request_0001", sessionId: id, turnId: null });
  expect(await action).toBe(true); expect(model.state.notice).toBe("sent"); expect(model.state.error).toBeNull(); expect(model.state.busy).toBe(false);
});

it("answers only a current fully displayed card", async () => {
  const current = CompanionSessionSnapshot.parse({ ...snapshot(), attention: [{ reviewable: true, reviewDigest: "d".repeat(64), card: { id: "att_" + "a".repeat(32), sessionId: id, turnId: null, kind: "question", status: "pending", summary: "Choose", options: [{ id: "o1", label: "Proceed" }], allowText: true, answer: null, createdAt: "2026-11-04T00:00:00.000Z", resolvedAt: null, detail: { toolCallId: "question-fixture", question: "Choose" } } }] });
  const { model, calls } = fixture(async command => command.type === "read_session" ? { type: "session", id: "request_0001", data: current } : { type: "accepted", id: "request_0001", sessionId: id, turnId: null });
  await model.select(id); const card = current.attention[0]!;
  if (!card.reviewable) throw new Error("Missing fixture card");
  await model.answer({ ...card, reviewDigest: "e".repeat(64) }, "o1", null);
  expect(calls.some(command => command.type === "answer_attention")).toBe(false);
  await model.answer(card, "o1", null);
  expect(calls).toContainEqual({ type: "answer_attention", sessionId: id, attentionId: card.card.id, reviewDigest: card.reviewDigest, answer: { optionId: "o1", text: null } });
});

it("requires an explicit positive finite USD value before raising a displayed budget", async () => {
  const current = CompanionSessionSnapshot.parse({ ...snapshot(), attention: [{ reviewable: true, reviewDigest: "d".repeat(64), card: { id: "att_" + "a".repeat(32), sessionId: id, turnId: null, kind: "budget", status: "pending", summary: "Budget decision", allowText: true, answer: null, createdAt: "2026-11-04T00:00:00.000Z", resolvedAt: null, options: [{ id: "raise", label: "Raise the limit" }], detail: { budgetId: "daily", scope: "day", limitUsd: 1, spentUsd: 0.8, projectedUsd: null, reservedUsd: 0.1, reservationUsd: null, unresolvedCalls: 1, reason: "Unknown price" } } }] });
  const { model, calls } = fixture(async command => command.type === "read_session" ? { type: "session", id: "request_0001", data: current } : { type: "accepted", id: "request_0001", sessionId: id, turnId: null });
  await model.select(id); const card = current.attention[0]!;
  for (const value of [null, "", " ", "0", "-1", "NaN", "Infinity"]) await model.answer(card, "raise", value);
  expect(calls.some(command => command.type === "answer_attention")).toBe(false);
  await model.answer(card, "raise", "2.50"); expect(calls).toContainEqual({ type: "answer_attention", sessionId: id, attentionId: "att_" + "a".repeat(32), reviewDigest: "d".repeat(64), answer: { optionId: "raise", text: "2.50" } });
});

it("confirms push registration only from the matching acknowledgement type", async () => {
  let registered = false; const { model, calls } = fixture(async () => registered ? { type: "registered", id: "request_0001" } : { type: "accepted", id: "request_0001", sessionId: id, turnId: null });
  const device = { platform: "apns" as const, token: "f".repeat(64) };
  expect(await model.registerPush(device)).toBe(false); expect(model.state.error).toBe("unavailable");
  registered = true; expect(await model.registerPush(device)).toBe(true); expect(model.state.notice).toBe("notifications");
  expect(calls).toEqual([{ type: "register_push", registration: device }, { type: "register_push", registration: device }]);
});

it("uses typed existing-session controls and keeps failed actions visibly unconfirmed", async () => {
  const { model, calls } = fixture(async command => command.type === "read_session" ? { type: "session", id: "request_0001", data: snapshot() } : command.type === "stop" ? { type: "error", id: "request_0001", code: "unavailable" } : { type: "accepted", id: "request_0001", sessionId: id, turnId: null });
  await model.select(id); await model.openDesktop(); expect(calls).toContainEqual({ type: "attach", sessionId: id, target: "desktop" });
  await model.endSession(); expect(calls).toContainEqual({ type: "stop", sessionId: id }); expect(model.state.error).toBe("unavailable");
  expect(model.state.busy).toBe(false);
  model.link({ ...paired, state: "offline", error: "offline" }); await model.reply("Do not send");
  expect(calls.some(command => command.type === "submit_reply")).toBe(false);
});

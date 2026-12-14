import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { ClientHandshake, RelayTransport, derivePairedSecret } from "@mermaide/companion";
import { CompanionPacket, CompanionSessionSnapshot, AttentionList, CompanionPairResponse, CompanionStatus, Session, type PairingKeys, type PairingOffer, type SessionId } from "@mermaide/protocol";
import { createRelay } from "../../../../relay/src/server.ts";
import { startCore } from "./support/live-core.ts";

it.each(["allow", "deny"] as const)("answers real Core permission attention with %s, preserving execution gates", async optionId => {
  const relay = createRelay(); await relay.listen({ host: "127.0.0.1", port: 0 }); cleanups.push(() => relay.close());
  const core = await startCore(cleanups, { replies: [{ pieces: [], toolCalls: [{ id: "write-fixture", name: "write", args: { path: "src/phone.txt", content: "Written after explicit permission" } }], pauseMs: 0 }, { pieces: ["Permission handled."], pauseMs: 0 }], env: { MERMAIDE_COMPANION_LOOPBACK: "1" }, files: { ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: write, pattern: 'src/**', decision: ask }\n" } });
  const created = await core.bridge.call("createSession", { body: { model: "fake/model-1", mode: optionId === "allow" ? "supervised" : "autopilot" } }); const sessionId = Session.parse(created.ok ? created.value : undefined).id;
  const pairedResult = await core.bridge.call("pairCompanion", { body: { relayUrl: relay.listeningOrigin } }); const offer = CompanionPairResponse.parse(pairedResult.ok ? pairedResult.value : undefined).offer;
  const pending = await connect(offer, true), result = await core.bridge.call("getCompanion", {}), status = CompanionStatus.parse(result.ok ? result.value : undefined);
  expect((await core.bridge.call("confirmCompanion", { body: { routeId: offer.routeId, fingerprint: status.device!.fingerprint, approved: true } })).ok).toBe(true);
  const phone = await connect(pending.keys, false), started = await phone.request({ id: "write_000001", type: "submit_reply", sessionId, text: "Write the fixture file" });
  const cards = async () => { const result = await core.bridge.call("listAttention", { query: { session: sessionId, status: "pending" } }); return AttentionList.parse(result.ok ? result.value : undefined).attention; };
  await expect.poll(async () => (await cards()).some(card => card.kind === "permission")).toBe(true);
  expect(existsSync(join(core.workspace, "src/phone.txt"))).toBe(false); expect(core.bodies).toHaveLength(1);
  const snapshot = CompanionSessionSnapshot.parse((await phone.request({ id: "read_0000002", type: "read_session", sessionId })).data);
  const preview = snapshot.attention.find(item => item.reviewable && item.card.kind === "permission"); if (!preview?.reviewable) throw new Error("Missing reviewable permission");
  expect((await phone.request({ id: "answer_00001", type: "answer_attention", sessionId, attentionId: preview.card.id, reviewDigest: "f".repeat(64), answer: { optionId, text: null } })).code).toBe("stale");
  expect(existsSync(join(core.workspace, "src/phone.txt"))).toBe(false);
  expect((await phone.request({ id: "answer_00002", type: "answer_attention", sessionId, attentionId: preview.card.id, reviewDigest: preview.reviewDigest, answer: { optionId, text: null } })).type).toBe("accepted");
  await expect.poll(async () => { const result = await core.bridge.call("getTurn", { params: { id: started.turnId } }); return result.ok && (result.value as { state: string }).state; }).toBe(optionId === "allow" ? "awaiting_review" : "completed");
  expect(existsSync(join(core.workspace, "src/phone.txt"))).toBe(optionId === "allow");
  if (optionId === "allow") expect(readFileSync(join(core.workspace, "src/phone.txt"), "utf8")).toBe("Written after explicit permission");
  expect((await phone.request({ id: "answer_00003", type: "answer_attention", sessionId, attentionId: preview.card.id, reviewDigest: preview.reviewDigest, answer: { optionId, text: null } })).code).toBe("stale");
  expect(core.bodies).toHaveLength(2);
  if (optionId === "allow") {
    await expect.poll(async () => (await cards()).some(card => card.kind === "review")).toBe(true);
    const reviewed = CompanionSessionSnapshot.parse((await phone.request({ id: "review_00001", type: "read_session", sessionId })).data);
    const change = reviewed.attention.find(item => item.reviewable && item.card.kind === "review"); if (!change?.reviewable || !change.changes) throw new Error("Missing full review diff");
    expect(change.changes.files.some(file => file.path === "src/phone.txt" && file.hunks.some(hunk => hunk.lines.some(line => line.includes("Written after explicit permission"))))).toBe(true);
    expect((await phone.request({ id: "review_00002", type: "answer_attention", sessionId, attentionId: change.card.id, reviewDigest: change.reviewDigest, answer: { optionId: "approve", text: null } })).type).toBe("accepted");
    expect((await cards()).some(card => card.id === change.card.id)).toBe(false);
    expect(core.bodies).toHaveLength(2);
  }
}, 30_000);

it.each(["question", "budget"] as const)("answers a real Core %s card without bypassing its continuation gate", async kind => {
  const relay = createRelay(); await relay.listen({ host: "127.0.0.1", port: 0 }); cleanups.push(() => relay.close());
  const core = await startCore(cleanups, { replies: kind === "question" ? [{ pieces: [], toolCalls: [{ id: "question-fixture", name: "question", args: { question: "Which approach?", options: [{ label: "Proceed" }], allowText: true } }], pauseMs: 0 }, { pieces: ["Human answer received."], pauseMs: 0 }] : [{ pieces: ["Budget admitted explicitly."], pauseMs: 0 }], env: { MERMAIDE_COMPANION_LOOPBACK: "1" } });
  const created = await core.bridge.call("createSession", { body: { model: "fake/model-1", mode: "autopilot" } }), sessionId = Session.parse(created.ok ? created.value : undefined).id;
  if (kind === "budget") expect((await core.bridge.call("putBudget", { body: { scope: "day", timezone: "UTC", limitUsd: 0 } })).ok).toBe(true);
  const result = await core.bridge.call("pairCompanion", { body: { relayUrl: relay.listeningOrigin } }), offer = CompanionPairResponse.parse(result.ok ? result.value : undefined).offer;
  const pending = await connect(offer, true), current = await core.bridge.call("getCompanion", {}), status = CompanionStatus.parse(current.ok ? current.value : undefined);
  expect((await core.bridge.call("confirmCompanion", { body: { routeId: offer.routeId, fingerprint: status.device!.fingerprint, approved: true } })).ok).toBe(true);
  const phone = await connect(pending.keys, false), turn = await phone.request({ id: "submit_00001", type: "submit_reply", sessionId, text: "Continue only after human attention" });
  await expect.poll(async () => { const result = await core.bridge.call("listAttention", { query: { session: sessionId, status: "pending" } }); return AttentionList.parse(result.ok ? result.value : undefined).attention.some(card => card.kind === kind); }).toBe(true);
  expect(core.bodies).toHaveLength(kind === "budget" ? 0 : 1);
  const snapshot = CompanionSessionSnapshot.parse((await phone.request({ id: "read_0000003", type: "read_session", sessionId })).data), card = snapshot.attention.find(item => item.reviewable && item.card.kind === kind);
  if (!card?.reviewable) throw new Error("Missing reviewable attention");
  const answer = kind === "budget" ? { optionId: "allow_once", text: null } : { optionId: null, text: "human fixture response" };
  expect((await phone.request({ id: "answer_00004", type: "answer_attention", sessionId, attentionId: card.card.id, reviewDigest: card.reviewDigest, answer })).type).toBe("accepted");
  await expect.poll(async () => { const result = await core.bridge.call("getTurn", { params: { id: turn.turnId } }); return result.ok && (result.value as { state: string }).state; }).toBe("completed");
  expect(core.bodies).toHaveLength(kind === "budget" ? 1 : 2);
  if (kind === "question") expect(JSON.stringify(core.bodies.at(-1))).toContain("human fixture response");
}, 30_000);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function connect(input: PairingKeys | PairingOffer, bootstrap: boolean) {
  const transport = new RelayTransport({ relayUrl: input.relayUrl, routeId: input.routeId, authToken: input.relayToken, fetch, allowLoopback: true });
  const signal = AbortSignal.timeout(20_000), packets: unknown[] = [], events: unknown[] = [];
  const next = async () => { while (!packets.length) packets.push(...await transport.poll(signal)); return CompanionPacket.parse(packets.shift()); };
  await transport.send({ kind: "knock", nonce: randomBytes(32).toString("hex") }, signal);
  let packet = await next(); while (packet.kind !== "hello") packet = await next();
  const hello = packet.hello, handshake = new ClientHandshake(input, { random: randomBytes }), response = handshake.respond(hello);
  await transport.send({ kind: "phone", hello: response }, signal);
  packet = await next(); while (packet.kind !== "finish") packet = await next();
  const channel = handshake.finish(packet.finish);
  const keys: PairingKeys = { version: 1, relayUrl: input.relayUrl, routeId: input.routeId, relayToken: input.relayToken, secret: bootstrap ? derivePairedSecret(input.secret, input.routeId, hello.nonce, response.nonce) : input.secret };
  const request = async (value: { id: string; [key: string]: unknown }) => {
    await transport.send({ kind: "frame", frame: channel.seal(value) }, signal);
    for (;;) { const packet = await next(); if (packet.kind !== "frame") continue; const reply = channel.open(packet.frame) as Record<string, unknown>; if (reply.id === value.id) return reply; events.push(reply); }
  };
  const identified = await request({ id: "identify_0001", type: "identify", name: "Live fixture" });
  return { keys, request, identified, events };
}

it("attaches a real phone to the existing Core and deduplicates replies through its normal API", async () => {
  const relay = createRelay(); await relay.listen({ host: "127.0.0.1", port: 0 }); cleanups.push(() => relay.close());
  const core = await startCore(cleanups, { replies: [{ pieces: ["One real fake-provider reply."] }], env: { MERMAIDE_COMPANION_LOOPBACK: "1" } });
  const created = await core.bridge.call("createSession", { body: { title: "Same session", model: "fake/model-1" } }); if (!created.ok) throw new Error(created.error.message);
  const sessionId = Session.parse(created.value).id;
  const callPair = await core.bridge.call("pairCompanion", { body: { relayUrl: relay.listeningOrigin } }); if (!callPair.ok) throw new Error(callPair.error.message);
  const offer = CompanionPairResponse.parse(callPair.value).offer, pending = await connect(offer, true);
  expect(pending.identified.state).toBe("pending"); expect(core.bodies).toHaveLength(0);
  const result = await core.bridge.call("getCompanion", {}); if (!result.ok) throw new Error(result.error.message);
  const status = CompanionStatus.parse(result.value);
  expect((await core.bridge.call("confirmCompanion", { body: { routeId: offer.routeId, fingerprint: status.device!.fingerprint, approved: true } })).ok).toBe(true);
  const phone = await connect(pending.keys, false);
  expect((await phone.request({ id: "read_0000001", type: "read_session", sessionId })).type).toBe("session");
  expect((await phone.request({ id: "attach_00001", type: "attach", target: "desktop", sessionId })).type).toBe("accepted");
  expect(core.bodies).toHaveLength(0);
  const request = { id: "reply_000001", type: "submit_reply", sessionId, text: "Reply only once" };
  const first = await phone.request(request); expect(first.type).toBe("accepted");
  await expect.poll(async () => { const result = await core.bridge.call("getTurn", { params: { id: first.turnId } }); return result.ok && (result.value as { state: string }).state; }).toBe("completed");
  expect(await phone.request(request)).toEqual(first); expect(core.bodies).toHaveLength(1);
  const changed = await phone.request({ ...request, text: "Different request with the same ID" }); expect(changed.type).toBe("error"); expect(core.bodies).toHaveLength(1);
  expect((await phone.request({ id: "foreign_0001", type: "submit_reply", sessionId: ("ses_" + "z".repeat(26)) as SessionId, text: "Forbidden" })).code).toBe("not_found");
  expect((await core.bridge.call("handoffCompanion", { body: { sessionId } })).ok).toBe(true);
  const attached = await connect(phone.keys, false); await attached.request({ id: "attach_00002", type: "attach", target: "phone", sessionId });
  expect(attached.events).toContainEqual({ type: "handoff", sessionId });
  const listed = await core.bridge.call("listSessions", {}); expect(listed.ok && (listed.value as { sessions: unknown[] }).sessions).toHaveLength(1);
  expect((await core.bridge.call("revokeCompanion", {})).ok).toBe(true); expect(core.bodies).toHaveLength(1);
}, 30_000);

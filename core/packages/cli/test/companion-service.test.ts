import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ClientHandshake, RelayTransport, derivePairedSecret } from "@mermaide/companion";
import { CompanionPacket, Session, SessionId, TurnId, type PairingKeys, type PairingOffer } from "@mermaide/protocol";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { Egress } from "@mermaide/egress";
import { createCompanionReader, createSessionStore, migrate, openDatabase } from "@mermaide/storage";
import { createRelay } from "../../../../relay/src/server.ts";
import { CompanionService } from "../src/companion.ts";
import { CompanionStore } from "../src/companion-store.ts";
import type { CompanionRuntime } from "../src/companion-actions.ts";

it("stores push tokens in the keychain and restores generic wakeups after Core restart", async () => {
  const wakeups: unknown[] = [], f = await makeFixture({ sendWakeup: async wakeup => { wakeups.push(wakeup); } });
  const offer = await f.service.pair(f.relay.listeningOrigin), pending = await phoneConnect(offer, true);
  const token = "c".repeat(64);
  expect(await pending.send({ id: "register_0001", type: "register_push", registration: { platform: "apns", token } })).toMatchObject({ type: "error", code: "not_paired" });
  await f.service.confirm({ routeId: offer.routeId, fingerprint: f.service.status().device!.fingerprint, approved: true });
  const paired = await phoneConnect(pending.keys, false);
  expect(await paired.send({ id: "register_0002", type: "register_push", registration: { platform: "apns", token } })).toEqual({ type: "registered", id: "register_0002" });
  expect((await f.store.load())?.push).toEqual({ platform: "apns", token });
  expect(readFileSync(join(f.root, "companion", "a".repeat(32) + ".json"), "utf8")).not.toContain(token);
  await f.service.close(); const restarted = new CompanionService(f.options); await restarted.start(); cleanups.push(() => restarted.close());
  restarted.notify("attention", sessionId);
  await expect.poll(() => wakeups.length).toBe(1);
  expect(JSON.stringify(wakeups)).not.toContain("Private session");
  expect(JSON.stringify(wakeups)).not.toContain(sessionId);
  expect(f.submissions()).toBe(0);
}, 20_000);

it("disconnects during data maintenance and reloads trust before resuming", async () => {
  const f = await makeFixture(), offer = await f.service.pair(f.relay.listeningOrigin), pending = await phoneConnect(offer, true);
  await f.service.confirm({ routeId: offer.routeId, fingerprint: f.service.status().device!.fingerprint, approved: true });
  const paired = await phoneConnect(pending.keys, false); expect(f.service.status().connected).toBe(true);
  await f.service.maintenance(true); expect(f.service.status().connected).toBe(false);
  await f.store.clear(); await f.service.maintenance(false); expect(f.service.status().state).toBe("off");
  await expect(paired.send({ id: "request_0005", type: "submit_reply", sessionId, text: "old imported trust" })).rejects.toThrow();
  expect(f.submissions()).toBe(0);
}, 20_000);

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sessionId = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001");
it("recovers a full background delivery queue and preserves the next attention wakeup", async () => {
  const wakeups: unknown[] = []; let full = 0;
  const f = await makeFixture({ maxQueuedBytes: 1024, sendWakeup: async value => { wakeups.push(value); } }, async (input, init) => { const response = await fetch(input, init); if (init?.method === "POST" && response.status === 429) full++; return response; });
  const offer = await f.service.pair(f.relay.listeningOrigin), pending = await phoneConnect(offer, true);
  await f.service.confirm({ routeId: offer.routeId, fingerprint: f.service.status().device!.fingerprint, approved: true });
  const paired = await phoneConnect(pending.keys, false);
  expect(await paired.send({ id: "register_queue_01", type: "register_push", registration: { platform: "apns", token: "d".repeat(64) } })).toMatchObject({ type: "registered" });
  // The phone now stays in the background and does not drain its delivery queue.
  for (let i = 0; i < 12 && full === 0; i++) { f.service.notify("changed", sessionId); await new Promise(resolve => setTimeout(resolve, 280)); }
  expect(full).toBe(1);
  f.service.notify("attention", sessionId);
  await expect.poll(() => wakeups.length, { timeout: 6000 }).toBe(1);
  expect(JSON.stringify(wakeups)).not.toContain(sessionId);
  expect(f.submissions()).toBe(0);
}, 15000);

it("retries a generic attention wakeup after its send fails", async () => {
  const wakeups: unknown[] = []; let reject = false, failures = 0;
  const f = await makeFixture({ sendWakeup: async value => { wakeups.push(value); } }, async (input, init) => {
    if (reject && init?.method === "POST" && String(input).endsWith("/frames")) { reject = false; failures++; return new Response("Unavailable", { status: 503 }); }
    return fetch(input, init);
  });
  const offer = await f.service.pair(f.relay.listeningOrigin), pending = await phoneConnect(offer, true);
  await f.service.confirm({ routeId: offer.routeId, fingerprint: f.service.status().device!.fingerprint, approved: true });
  const paired = await phoneConnect(pending.keys, false);
  expect(await paired.send({ id: "register_retry_01", type: "register_push", registration: { platform: "apns", token: "e".repeat(64) } })).toMatchObject({ type: "registered" });
  reject = true; f.service.notify("attention", sessionId);
  await expect.poll(() => wakeups.length, { timeout: 6000 }).toBe(1);
  expect(failures).toBe(1); expect(f.submissions()).toBe(0);
}, 15000);

async function makeFixture(relayOptions: Parameters<typeof createRelay>[0] = {}, fetcher: typeof fetch = fetch) {
  const relay = createRelay(relayOptions); await relay.listen({ host: "127.0.0.1", port: 0 }); cleanups.push(() => relay.close());
  const root = mkdtempSync(join(tmpdir(), "mermaide-companion-service-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(":memory:"); migrate(db); cleanups.push(() => db.close());
  const at = "2026-11-04T00:00:00.000Z";
  createSessionStore(db).insert(Session.parse({ id: sessionId, title: "Private session", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
  const store = new CompanionStore({ dataDir: root, workspaceHash: "a".repeat(32), keychain: new Keychain({ backend: memoryBackend() }), allowLoopback: true });
  let submissions = 0;
  const runtime: CompanionRuntime = { submit: async () => { submissions++; return turnId; }, end: async () => {}, attention: async () => [], review: async () => undefined, answer: async () => {} };
  const events: unknown[] = [];
  const options = { store, workspaceHash: "a".repeat(32), reader: createCompanionReader(db), runtime: () => runtime, fetch: fetcher, allowLoopback: true, changed: (status: unknown) => { events.push(status); }, desktopHandoff: () => {} };
  const service = new CompanionService(options); await service.start(); cleanups.push(() => service.close());
  return { relay, root, store, service, options, events, submissions: () => submissions };
}

async function phoneConnect(input: PairingKeys | PairingOffer, bootstrap: boolean) {
  const transport = new RelayTransport({ relayUrl: input.relayUrl, routeId: input.routeId, authToken: input.relayToken, fetch, allowLoopback: true });
  const signal = AbortSignal.timeout(8000);
  const next = async (kind: string) => {
    for (;;) { for (const raw of await transport.poll(signal)) { const packet = CompanionPacket.parse(raw); if (packet.kind === kind) return packet; } }
  };
  await transport.send({ kind: "knock", nonce: randomBytes(32).toString("hex") }, signal);
  const hello = await next("hello"); if (hello.kind !== "hello") throw new Error("No hello");
  const handshake = new ClientHandshake(input, { random: randomBytes }), response = handshake.respond(hello.hello);
  const secret = bootstrap ? derivePairedSecret(input.secret, input.routeId, hello.hello.nonce, response.nonce) : input.secret;
  await transport.send({ kind: "phone", hello: response }, signal);
  const finish = await next("finish"); if (finish.kind !== "finish") throw new Error("No finish");
  const channel = handshake.finish(finish.finish);
  const send = async (value: unknown) => { await transport.send({ kind: "frame", frame: channel.seal(value) }, signal); const packet = await next("frame"); if (packet.kind !== "frame") throw new Error("No frame"); return channel.open(packet.frame) as Record<string, unknown>; };
  const reply = await send({ id: "identify_0001", type: "identify", name: "Test phone" });
  const keys: PairingKeys = { version: 1, relayUrl: input.relayUrl, routeId: input.routeId, relayToken: input.relayToken, secret };
  return { keys, reply, send, transport };
}

it("requires desktop confirmation before a phone can read or submit, then reconnects with its device key", async () => {
  const fixture = await makeFixture();
  const offer = await fixture.service.pair(fixture.relay.listeningOrigin), pending = await phoneConnect(offer, true);
  expect(pending.reply.state).toBe("pending");
  expect(await pending.send({ id: "request_0001", type: "list_sessions" })).toMatchObject({ type: "error", code: "not_paired" });
  expect(fixture.submissions()).toBe(0);
  const status = fixture.service.status(); expect(status.device?.name).toBe("Test phone");
  await expect(fixture.service.confirm({ routeId: offer.routeId, fingerprint: "f".repeat(16), approved: true })).rejects.toThrow(/changed|confirmation/i);
  await fixture.service.confirm({ routeId: offer.routeId, fingerprint: status.device!.fingerprint, approved: true });
  const paired = await phoneConnect(pending.keys, false); expect(paired.reply.state).toBe("paired");
  await expect(fixture.service.revoke("0".repeat(64))).rejects.toThrow(/changed/i);
  expect(fixture.service.status().state).toBe("paired");
  expect(await paired.send({ id: "request_0002", type: "list_sessions" })).toMatchObject({ type: "sessions", data: { sessions: [{ id: sessionId }] } });
  expect(await paired.send({ id: "request_0003", type: "submit_reply", sessionId, text: "hello" })).toMatchObject({ type: "accepted", turnId });
  expect(fixture.submissions()).toBe(1);
  const stored = await fixture.store.load();
  for (const secret of [offer.secret, offer.relayToken, pending.keys.secret, stored!.coreToken]) expect(JSON.stringify(fixture.events)).not.toContain(secret);
  await fixture.service.revoke(); expect(fixture.service.status().state).toBe("off"); expect(await fixture.store.load()).toBeUndefined();
  await expect(paired.send({ id: "request_0004", type: "submit_reply", sessionId, text: "after revoke" })).rejects.toThrow(); expect(fixture.submissions()).toBe(1);
}, 20_000);

it("restores an approved device after Core restart without accepting its old QR secret", async () => {
  const fixture = await makeFixture(), offer = await fixture.service.pair(fixture.relay.listeningOrigin), pending = await phoneConnect(offer, true);
  await fixture.service.confirm({ routeId: offer.routeId, fingerprint: fixture.service.status().device!.fingerprint, approved: true });
  await fixture.service.close();
  const restarted = new CompanionService(fixture.options); await restarted.start(); cleanups.push(() => restarted.close());
  const phone = await phoneConnect(pending.keys, false); expect(phone.reply.state).toBe("paired");
  expect(await phone.send({ id: "request_0001", type: "read_session", sessionId })).toMatchObject({ type: "session", data: { session: { id: sessionId } } });
  await expect(phoneConnect(offer, false)).rejects.toThrow(/authentication/i);
  expect(fixture.submissions()).toBe(0);
}, 20_000);

it("uses audited network policy before registering any external relay", async () => {
  const fixture = await makeFixture(); await fixture.service.close();
  const audit = join(fixture.root, "audit.jsonl"), egress = new Egress({ localOnly: true, auditLog: audit }); cleanups.push(() => egress.close());
  const service = new CompanionService({ ...fixture.options, fetch: async (input, init) => {
    const { body, ...rest } = init ?? {}; return egress.fetch(String(input), { ...rest, purpose: "companion", ...(typeof body === "string" ? { body } : {}) });
  } }); await service.start(); cleanups.push(() => service.close());
  await expect(service.pair("https://relay.example")).rejects.toThrow(/unavailable|blocked/i);
  expect(service.status().state).toBe("off"); expect(fixture.submissions()).toBe(0);
  const records = readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(records).toContainEqual(expect.objectContaining({ host: "relay.example", purpose: "companion", outcome: "blocked" }));
});

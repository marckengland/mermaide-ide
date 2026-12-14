import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ClientHandshake, ServerHandshake, createPairingOffer, decodePairingOffer, CompanionRequest } from "../src/index.ts";

const now = 1_794_000_000_000;
const offer = () => createPairingOffer({ relayUrl: "https://relay.example", now, random: randomBytes });
function connect(pairing = offer()) {
  const server = new ServerHandshake(pairing, randomBytes);
  const client = new ClientHandshake(pairing, { now, random: randomBytes });
  const response = client.respond(server.hello);
  const accepted = server.accept(response);
  return { pairing, core: accepted.channel, phone: client.finish(accepted.finish), server, client, response, finish: accepted.finish };
}

describe("authenticated companion channel", () => {
  it("delivers both directions while the relay sees no session plaintext", () => {
    const { core, phone } = connect();
    const prompt = "private /workspace/secret-source.ts";
    const packet = phone.seal({ id: "request_0001", type: "submit_reply", sessionId: "ses_01m6gkv210c7xda63t9xxwtxzb", text: prompt });
    expect(JSON.stringify(packet)).not.toContain(prompt);
    expect(core.open(packet)).toEqual({ id: "request_0001", type: "submit_reply", sessionId: "ses_01m6gkv210c7xda63t9xxwtxzb", text: prompt });
    const reply = core.seal({ id: "request_0001", ok: true, sessionId: "ses_01m6gkv210c7xda63t9xxwtxzb" });
    expect(phone.open(reply)).toEqual({ id: "request_0001", ok: true, sessionId: "ses_01m6gkv210c7xda63t9xxwtxzb" });
    expect(() => core.open(reply)).toThrow(/authentication|sequence/i);
  });

  it("rejects replay and reordered messages before any second action can be read", () => {
    const { core, phone } = connect();
    const first = phone.seal({ id: "request_0001", type: "list_sessions" });
    const second = phone.seal({ id: "request_0002", type: "list_sessions" });
    expect(() => core.open(second)).toThrow(/sequence/i);
    expect(core.open(first)).toEqual({ id: "request_0001", type: "list_sessions" });
    expect(() => core.open(first)).toThrow(/sequence/i);
    expect(core.open(second)).toEqual({ id: "request_0002", type: "list_sessions" });
  });

  it("rejects a changed ciphertext without consuming the valid sequence", () => {
    const { core, phone } = connect();
    const packet = phone.seal({ type: "list_sessions", id: "request_0001" });
    const body = (packet.body[0] === "0" ? "1" : "0") + packet.body.slice(1);
    expect(() => core.open({ ...packet, body })).toThrow(/authentication/i);
    expect(core.open(packet)).toEqual({ type: "list_sessions", id: "request_0001" });
  });

  it("binds route, connection, and direction to the authenticated frame", () => {
    const { core, phone } = connect();
    const packet = phone.seal({ id: "request_0001", type: "list_sessions" });
    expect(() => core.open({ ...packet, routeId: "a".repeat(64) })).toThrow(/authentication/i);
    expect(() => core.open({ ...packet, connectionId: "b".repeat(64) })).toThrow(/authentication/i);
    expect(core.open(packet)).toEqual({ id: "request_0001", type: "list_sessions" });
  });

  it("does not admit frames from a previous connection after reconnect", () => {
    const pairing = offer(), old = connect(pairing), fresh = connect(pairing);
    const packet = old.phone.seal({ id: "request_0001", type: "list_sessions" });
    expect(() => fresh.core.open(packet)).toThrow(/authentication/i);
    expect(fresh.core.open(fresh.phone.seal({ id: "request_0002", type: "list_sessions" }))).toEqual({ id: "request_0002", type: "list_sessions" });
  });

  it("rejects another device secret and forged handshake messages without revealing keys", () => {
    const pairing = offer(), server = new ServerHandshake(pairing, randomBytes);
    const wrong = new ClientHandshake({ ...pairing, secret: "b".repeat(64) }, { now, random: randomBytes });
    expect(() => wrong.respond(server.hello)).toThrow(/^Companion authentication failed\.$/);
    const client = new ClientHandshake(pairing, { now, random: randomBytes }), response = client.respond(server.hello);
    expect(() => server.accept({ ...response, auth: "0".repeat(64) })).toThrow(/^Companion authentication failed\.$/);
    const accepted = server.accept(response);
    expect(() => client.finish({ ...accepted.finish, auth: "0".repeat(64) })).toThrow(/^Companion authentication failed\.$/);
    expect(() => server.accept(response)).toThrow(/closed/i);
  });

  it("revokes an established channel and erases its ability to send or read", () => {
    const { core, phone } = connect(), pending = phone.seal({ id: "request_0001", type: "list_sessions" });
    core.close();
    expect(() => core.open(pending)).toThrow(/closed/i);
    expect(() => core.seal({ ok: true })).toThrow(/closed/i);
  });

  it("bounds encoded frames and refuses malformed versions and fields", () => {
    const { core, phone } = connect();
    expect(() => phone.seal({ text: "x".repeat(65536) })).toThrow(/large/i);
    const packet = phone.seal({ id: "request_0001", type: "list_sessions" });
    expect(() => core.open({ ...packet, version: 2 })).toThrow(/authentication/i);
    expect(() => core.open({ ...packet, body: "a".repeat(200000) })).toThrow(/authentication/i);
    expect(core.open(packet)).toEqual({ id: "request_0001", type: "list_sessions" });
  });
});

describe("pairing and remote request boundaries", () => {
  it("expires QR offers and rejects credential-bearing, cleartext, or non-origin URLs", () => {
    const pairing = offer();
    expect(decodePairingOffer(JSON.stringify(pairing), { now }).relayUrl).toBe("https://relay.example");
    expect(() => decodePairingOffer(JSON.stringify(pairing), { now: pairing.expiresAt })).toThrow(/expired/i);
    for (const relayUrl of ["http://relay.example", "https://user:password@relay.example", "https://relay.example/path", "https://relay.example?secret=x", "https://relay.example/#x"]) {
      expect(() => createPairingOffer({ relayUrl, now, random: randomBytes })).toThrow(/relay/i);
    }
    expect(createPairingOffer({ relayUrl: "http://127.0.0.1:5000", now, random: randomBytes, allowLoopback: true }).relayUrl).toBe("http://127.0.0.1:5000");
    expect(() => decodePairingOffer("x".repeat(20000), { now })).toThrow(/pairing/i);
  });

  it("accepts only the named remote actions and validates ownership identifiers", () => {
    expect(CompanionRequest.parse({ id: "request_0001", type: "list_sessions" }).type).toBe("list_sessions");
    expect(CompanionRequest.parse({ id: "request_0002", type: "attach", sessionId: "ses_01m6gkv210c7xda63t9xxwtxzb" }).type).toBe("attach");
    for (const value of [
      { id: "request_0001", type: "http", path: "/mermaide/v1/config" },
      { id: "request_0001", type: "attach", sessionId: "another-workspace" },
      { id: "request_0001", type: "list_sessions", token: "extra-authority" },
    ]) expect(CompanionRequest.safeParse(value).success).toBe(false);
  });
});

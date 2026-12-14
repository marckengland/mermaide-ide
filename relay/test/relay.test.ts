import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ClientHandshake, ServerHandshake, createPairingOffer } from "@mermaide/companion";
import { createRelay } from "../src/server.ts";

const coreToken = "a".repeat(64), phoneToken = "b".repeat(64), routeId = "c".repeat(64);
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const path = `/v1/routes/${routeId}`;
const servers: ReturnType<typeof createRelay>[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });
function relay(options: Parameters<typeof createRelay>[0] = {}) { const server = createRelay(options); servers.push(server); return server; }
async function register(server: ReturnType<typeof createRelay>, id = routeId) {
  const response = await server.inject({ method: "POST", url: "/v1/routes", payload: { routeId: id, coreToken, phoneToken } });
  expect(response.statusCode).toBe(201);
}

describe("opaque companion relay", () => {
  it("moves authenticated encrypted frames between real HTTP clients without plaintext", async () => {
    const server = relay();
    await server.listen({ host: "127.0.0.1", port: 0 });
    const base = server.listeningOrigin;
    await register(server);
    const offer = createPairingOffer({ relayUrl: "https://relay.example", now: Date.now(), random: randomBytes });
    const handshake = new ServerHandshake(offer, randomBytes), client = new ClientHandshake(offer, { random: randomBytes });
    const accepted = handshake.accept(client.respond(handshake.hello)), phone = client.finish(accepted.finish);
    const packet = accepted.channel.seal({ reply: "private workspace source" });
    const sent = await fetch(base + path + "/frames", { method: "POST", headers: { ...auth(coreToken), "content-type": "application/json" }, body: JSON.stringify({ packet }) });
    expect(sent.status).toBe(202);
    const denied = await fetch(base + path + "/frames", { headers: auth("d".repeat(64)) });
    expect(denied.status).toBe(403);
    const response = await fetch(base + path + "/frames", { headers: auth(phoneToken) }), raw = await response.text();
    expect(response.status).toBe(200);
    expect(raw).not.toContain("private workspace source");
    const received = JSON.parse(raw) as { packets: unknown[] };
    expect(phone.open(received.packets[0])).toEqual({ reply: "private workspace source" });
    const phonePacket = phone.seal({ id: "request_0001", type: "list_sessions" });
    await fetch(base + path + "/frames", { method: "POST", headers: { ...auth(phoneToken), "content-type": "application/json" }, body: JSON.stringify({ packet: phonePacket }) });
    const coreRead = await fetch(base + path + "/frames", { headers: auth(coreToken) });
    const coreBody = await coreRead.json() as { packets: unknown[] };
    expect(accepted.channel.open(coreBody.packets[0])).toEqual({ id: "request_0001", type: "list_sessions" });
  });

  it("bounds queued bytes and refuses extra routes without discarding reviewed deliveries", async () => {
    const server = relay({ maxRoutes: 1, maxQueuedBytes: 100 }); await register(server);
    const packet = { opaque: "x".repeat(60) };
    expect((await server.inject({ method: "POST", url: path + "/frames", headers: auth(coreToken), payload: { packet } })).statusCode).toBe(202);
    expect((await server.inject({ method: "POST", url: path + "/frames", headers: auth(coreToken), payload: { packet } })).statusCode).toBe(429);
    expect((await server.inject({ method: "POST", url: "/v1/routes", payload: { routeId: "d".repeat(64), coreToken, phoneToken } })).statusCode).toBe(429);
    const received = await server.inject({ method: "GET", url: path + "/frames", headers: auth(phoneToken) });
    expect(received.json()).toEqual({ packets: [packet] });
    expect((await server.inject({ method: "POST", url: path + "/frames", headers: auth(coreToken), payload: { packet: "x".repeat(70000) } })).statusCode).toBe(413);
  });

  it("expires inactive routing credentials and allows the freed capacity to be reused", async () => {
    let now = 1000;
    const server = relay({ now: () => now, maxRoutes: 1 }); await register(server);
    now += 120_001;
    expect((await server.inject({ method: "GET", url: path + "/frames", headers: auth(phoneToken) })).statusCode).toBe(404);
    await register(server, "e".repeat(64));
  });

  it("requires the owning Core credential to reset or revoke a route", async () => {
    const server = relay(); await register(server);
    expect((await server.inject({ method: "POST", url: "/v1/routes", payload: { routeId, coreToken: "d".repeat(64), phoneToken } })).statusCode).toBe(409);
    expect((await server.inject({ method: "DELETE", url: path, headers: auth(phoneToken) })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: path, headers: auth(coreToken) })).statusCode).toBe(204);
    expect((await server.inject({ method: "GET", url: path + "/frames", headers: auth(phoneToken) })).statusCode).toBe(404);
  });

  it("delivers a waiting poll once and clears cancelled polls for reconnect", async () => {
    const server = relay(); await server.listen({ host: "127.0.0.1", port: 0 }); await register(server);
    const base = server.listeningOrigin, controller = new AbortController();
    const cancelled = fetch(base + path + "/frames?waitMs=25000", { headers: auth(phoneToken), signal: controller.signal }).catch(() => null);
    await new Promise<void>(resolve => setImmediate(resolve)); controller.abort(); await cancelled;
    let delivered = 0;
    for (let attempt = 0; attempt < 30; attempt++) {
      const poll = await fetch(base + path + "/frames?waitMs=0", { headers: auth(phoneToken) });
      if (poll.status === 200) { delivered++; break; }
      expect(poll.status).toBe(409); await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(delivered).toBe(1);
    const waiting = fetch(base + path + "/frames?waitMs=1000", { headers: auth(phoneToken) });
    await fetch(base + path + "/frames", { method: "POST", headers: { ...auth(coreToken), "content-type": "application/json" }, body: JSON.stringify({ packet: { opaque: "one" } }) });
    expect(await (await waiting).json()).toEqual({ packets: [{ opaque: "one" }] });
    expect((await server.inject({ method: "GET", url: path + "/frames", headers: auth(phoneToken) })).json()).toEqual({ packets: [] });
  });

  it("allows only the phone to register a device and only Core to request a generic wakeup", async () => {
    const deliveries: unknown[] = [];
    const server = relay({ sendWakeup: async value => { deliveries.push(value); } }); await register(server);
    const registration = { platform: "apns", token: "e".repeat(64) };
    expect((await server.inject({ method: "PUT", url: path + "/push", headers: auth(coreToken), payload: registration })).statusCode).toBe(403);
    expect((await server.inject({ method: "PUT", url: path + "/push", headers: auth(phoneToken), payload: registration })).statusCode).toBe(204);
    expect((await server.inject({ method: "POST", url: path + "/frames", headers: auth(phoneToken), payload: { packet: {}, wakeup: "attention" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: path + "/frames", headers: auth(coreToken), payload: { packet: { opaque: "encrypted-session-content" }, wakeup: "attention" } })).statusCode).toBe(202);
    expect(deliveries).toEqual([{ routeId, registration, kind: "attention" }]);
    expect(JSON.stringify(deliveries)).not.toContain("encrypted-session-content");
  });

  it("continues opaque delivery if a push provider refuses the wakeup", async () => {
    const server = relay({ sendWakeup: async () => { throw new Error("provider credential must stay private"); } }); await register(server);
    await server.inject({ method: "PUT", url: path + "/push", headers: auth(phoneToken), payload: { platform: "fcm", token: "fake-device-token-0001" } });
    const result = await server.inject({ method: "POST", url: path + "/frames", headers: auth(coreToken), payload: { packet: { opaque: "available" }, wakeup: "failure" } });
    expect(result.statusCode).toBe(202); expect(result.body).not.toContain("credential");
    expect((await server.inject({ method: "GET", url: path + "/frames", headers: auth(phoneToken) })).json()).toEqual({ packets: [{ opaque: "available" }] });
  });
});

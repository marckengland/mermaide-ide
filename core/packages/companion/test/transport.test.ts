import { randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { RelayTransport, createPairingOffer, derivePairedSecret, ClientHandshake, ServerHandshake } from "../src/index.ts";
import { createRelay } from "../../../../relay/src/server.ts";

const servers: ReturnType<typeof createRelay>[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });
it("uses separate relay credentials, preserves opaque packets, and cancels pending native polls", async () => {
  const server = createRelay(); servers.push(server); const relayUrl = await server.listen({ host: "127.0.0.1", port: 0 });
  const offer = createPairingOffer({ relayUrl, now: Date.now(), random: randomBytes, allowLoopback: true }), coreToken = "a".repeat(64);
  const core = new RelayTransport({ relayUrl, routeId: offer.routeId, authToken: coreToken, fetch, allowLoopback: true });
  const phone = new RelayTransport({ relayUrl, routeId: offer.routeId, authToken: offer.relayToken, fetch, allowLoopback: true });
  await core.createRoute(coreToken, offer.relayToken);
  await core.send({ kind: "opaque", data: "not session plaintext" });
  expect(await phone.poll()).toEqual([{ kind: "opaque", data: "not session plaintext" }]);
  const controller = new AbortController(), waiting = phone.poll(controller.signal); controller.abort();
  await expect(waiting).rejects.toThrow(/cancelled/i);
  await core.removeRoute(); await expect(phone.poll()).rejects.toThrow(/unavailable|expired/i);
});

it("bounds hostile relay responses and prohibits redirecting credentials", async () => {
  const options = { relayUrl: "https://relay.example", routeId: "c".repeat(64), authToken: "a".repeat(64) };
  const huge = new RelayTransport({ ...options, fetch: async (_url, init) => { expect(init?.redirect).toBe("error"); return new Response("x".repeat(400000)); } });
  await expect(huge.poll()).rejects.toThrow(/invalid|large/i);
  const redirect = new RelayTransport({ ...options, fetch: async () => { const response = new Response('{"packets":[]}'); Object.defineProperty(response, "redirected", { value: true }); return response; } });
  await expect(redirect.poll()).rejects.toThrow(/invalid|redirect/i);
});

it("does not send a pairing secret to the relay or disclose denial response content", async () => {
  const offer = createPairingOffer({ relayUrl: "https://relay.example", now: Date.now(), random: randomBytes });
  const transport = new RelayTransport({ relayUrl: offer.relayUrl, routeId: offer.routeId, authToken: "a".repeat(64), fetch: async (_url, init) => {
    expect(String(init?.body)).not.toContain(offer.secret);
    return new Response("private credential-bearing provider diagnostic", { status: 403 });
  } });
  await expect(transport.createRoute("a".repeat(64), offer.relayToken)).rejects.toThrow(/^Companion relay access denied\.$/);
});

it("replaces a scanned QR secret with a connection-specific device secret", () => {
  const offer = createPairingOffer({ relayUrl: "https://relay.example", now: Date.now(), random: randomBytes });
  const server = new ServerHandshake(offer, randomBytes), client = new ClientHandshake(offer, { random: randomBytes }), response = client.respond(server.hello);
  const device = derivePairedSecret(offer.secret, offer.routeId, server.hello.nonce, response.nonce);
  expect(device).toMatch(/^[a-f0-9]{64}$/); expect(device).not.toBe(offer.secret);
  const keys = { version: offer.version, relayUrl: offer.relayUrl, routeId: offer.routeId, relayToken: offer.relayToken, secret: device };
  const paired = new ServerHandshake(keys, randomBytes), oldQr = new ClientHandshake(offer, { random: randomBytes });
  expect(() => oldQr.respond(paired.hello)).toThrow(/authentication/i);
  const approved = new ClientHandshake(keys, { random: randomBytes }); expect(() => paired.accept(approved.respond(paired.hello))).not.toThrow();
});

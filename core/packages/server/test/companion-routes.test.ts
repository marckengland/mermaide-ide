import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { harness } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";
import { createServer, listenLoopback } from "../src/server.ts";

it("authenticates native companion controls and keeps public status free of QR credentials", async () => {
  const h = harness({}), token = "a".repeat(43);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const status = { version: 1 as const, state: "off" as const, relayUrl: null, routeId: null, device: null, expiresAt: null, connected: false };
  const offer = { version: 1 as const, relayUrl: "https://relay.example", routeId: "b".repeat(64), relayToken: "c".repeat(64), secret: "d".repeat(64), expiresAt: Date.now() + 120_000 };
  const calls: string[] = [];
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-04T00:00:00.000Z" }, companion: {
    status: () => status, pair: async url => { calls.push(url); return offer; }, confirm: async () => { calls.push("confirm"); return status; }, revoke: async () => { calls.push("revoke"); return status; }, handoff: async id => { calls.push(id); return status; },
  } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    const call = (path: string, method = "GET", body?: unknown, authenticated = true) => fetch(base + "/mermaide/v1/companion" + path, { method, headers: { ...(authenticated ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect((await call("", "GET", undefined, false)).status).toBe(401);
    expect((await call("/pair", "POST", { relayUrl: offer.relayUrl }, false)).status).toBe(401); expect(calls).toEqual([]);
    const response = await call(""); expect(response.status).toBe(200); expect(await response.json()).toEqual(status);
    const pair = await call("/pair", "POST", { relayUrl: offer.relayUrl }); expect(pair.status).toBe(200); expect(await pair.json()).toEqual({ offer });
    expect((await call("/confirm", "POST", { routeId: offer.routeId, fingerprint: "e".repeat(16), approved: true })).status).toBe(200);
    expect((await call("/handoff", "POST", { sessionId: h.sessionId })).status).toBe(200);
    expect((await call("", "DELETE")).status).toBe(200);
    expect((await call("/confirm", "POST", { approved: true })).status).toBe(400);
    expect(calls).toEqual([offer.relayUrl, "confirm", h.sessionId, "revoke"]);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [] });
  } finally { await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

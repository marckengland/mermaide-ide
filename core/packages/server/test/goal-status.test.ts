import { expect, it } from "vitest";
import { createServer, listenLoopback } from "../src/server.ts";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { rmSync } from "node:fs";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { testCatalog } from "./support/catalog.ts";
import { harness } from "../../engine/test/support/scripted.ts";

it("reads runtime goal status without starting a turn and retains authentication", async () => {
  const h = harness({}); let reads = 0;
  const token = "a".repeat(43);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-03T00:00:00.000Z" }, goalStatus: () => { reads++; return null; } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    const inject = async (input: { method: "GET"; url: string; headers?: Record<string, string> }) => { const response = await fetch(base + input.url, { method: input.method, headers: input.headers ?? {} }); const body = await response.text(); return { statusCode: response.status, json: () => JSON.parse(body) as unknown }; };
    const url = `/mermaide/v1/sessions/${h.sessionId}/goal`;
    expect((await inject({ method: "GET", url })).statusCode).toBe(401);
    expect(reads).toBe(0);
    const result = await inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
    expect(result.statusCode).toBe(200); expect(result.json()).toEqual({ goal: null }); expect(reads).toBe(1);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [] });
  } finally { await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

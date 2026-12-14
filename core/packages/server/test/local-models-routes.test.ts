import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { LocalRecommendations, ok } from "@mermaide/protocol";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates local-model requests and validates consent before any benchmark", async () => {
  const model = new ScriptedModel([]), h = harness({ model }), token = "c".repeat(43);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  let benchmarks = 0;
  const localModels = { recommend: async () => ok({ sourceId: "a".repeat(64), hardware: { id: "h", classId: "hc", platform: "linux", arch: "x64", cpu: "Fixture", cores: 8, totalMemoryBytes: 16e9, availableMemoryBytes: 12e9, supported: true, accelerators: [] }, runtime: { id: "r", name: "ollama", version: "1", problem: null }, recommendations: [] }), benchmark: async () => { benchmarks++; return ok({ status: "failed" as const, reason: "runtime_failure" as const, measurement: null }); } };
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, localModels, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-06T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(app, 0)}/mermaide/v1/local-models/`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" }, request = { provider: "ollama", contextLength: 4096, backend: "cpu" };
    expect((await fetch(base + "recommendations", { method: "POST", body: JSON.stringify(request), headers: { "content-type": "application/json" } })).status).toBe(401);
    const response = await fetch(base + "recommendations", { method: "POST", body: JSON.stringify(request), headers }); expect(response.status).toBe(200); expect(LocalRecommendations.parse(await response.json()).recommendations).toEqual([]);
    expect((await fetch(base + "benchmark", { method: "POST", body: JSON.stringify({ ...request, modelId: "ollama/code", quantization: "Q4_K_M", sourceId: "a".repeat(64), consent: false }), headers })).status).toBe(400);
    expect(benchmarks).toBe(0);
    expect((await fetch(base + "benchmark", { method: "POST", body: JSON.stringify({ ...request, modelId: "ollama/code", quantization: "Q4_K_M", sourceId: "a".repeat(64), consent: true }), headers })).status).toBe(200);
    expect(benchmarks).toBe(1); expect(model.requests).toHaveLength(0);
  } finally { await app.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

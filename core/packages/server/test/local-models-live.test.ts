import { createServer as createPeer } from "node:http";
import { rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { LocalModelService, ProviderDirectory } from "@mermaide/providers";
import { createClient } from "@mermaide/protocol";
import { openTelemetryStore } from "@mermaide/telemetry";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("calibrates through authenticated HTTP, Egress and the real metric store without a primary-model call", async () => {
  let generated = 0; const lease = new Date(Date.now() + 60000).toISOString();
  const peer = createPeer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = request.url === "/api/ps" ? { models: generated ? [{ name: "code:tiny", digest: "fixture-digest", size: 8 * 1024 ** 2, size_vram: 0, context_length: 4096, expires_at: lease }] : [] } : request.url === "/api/version" ? { version: "fixture-1" } : request.url === "/api/tags" ? { models: [{ name: "code:tiny", digest: "fixture-digest", size: 8 * 1024 ** 2 }] } : request.url === "/api/show" ? { details: { quantization_level: "Q4_K_M" } } : request.url === "/api/generate" ? (() => { generated++; const value = JSON.parse(raw); expect(value.options.num_ctx).toBe(4096); expect(value.options.num_predict).toBe(64); return { done: true, eval_count: 64, eval_duration: 2e9, response: "live-output-not-for-storage" }; })() : undefined;
    response.writeHead(body ? 200 : 404, { "content-type": "application/json" }); response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>(resolve => peer.listen(0, "127.0.0.1", resolve)); const address = peer.address(); if (!address || typeof address === "string") throw new Error("Peer address unavailable");
  const { service: catalog, egress, dir } = testCatalog({ version: 1, providers: { ollama: { sdk: "ollama", local: true, api: `http://127.0.0.1:${address.port}/v1` } }, models: { "ollama/code:tiny": { local: true, contextWindow: 8192, localModel: { parametersBillions: 0.01, quantizations: [{ name: "Q4_K_M", weightBytes: 8 * 1024 ** 2, kvBytesPerToken: 16 }] } } } }, []);
  const transport = new Egress({ auditLog: join(dir, "local-audit.jsonl"), localOnly: true, proxy: { httpProxy: "", httpsProxy: "", noProxy: "127.0.0.1" } });
  const model = new ScriptedModel([]), h = harness({ model }), token = "c".repeat(43), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const localModels = new LocalModelService({ catalog: catalog.catalog, directory: join(dir, "measurements"), fetch: (url, options) => transport.fetch(url, options), secret: async () => undefined, hardware: async () => ({ id: "fixture-host", classId: "fixture-class", platform: "linux", arch: "x64", cpu: "Fixture CPU", cores: 8, totalMemoryBytes: 16 * 1024 ** 3, availableMemoryBytes: 12 * 1024 ** 3, supported: true, accelerators: [] }) });
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, localModels, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress: transport, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-06T00:00:00.000Z" } });
  try {
    const client = createClient({ baseUrl: `http://127.0.0.1:${await listenLoopback(app, 0)}`, token }), request = { provider: "ollama", contextLength: 4096, backend: "cpu" as const };
    const inspected = await client.call("recommendLocalModels", { body: request }); if (!inspected.ok) throw new Error(inspected.error.message); expect(generated).toBe(0);
    const result = await client.call("benchmarkLocalModel", { body: { ...request, modelId: "ollama/code:tiny", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true } }); if (!result.ok) throw new Error(result.error.message);
    expect(result.value.status).toBe("ok"); expect(result.value.measurement?.tokensPerSecond).toBe(32); expect(generated).toBe(1);
    const after = await client.call("recommendLocalModels", { body: request }); if (!after.ok) throw new Error(after.error.message); expect(after.value.recommendations[0]?.speed.provenance).toBe("measured_here"); expect(model.requests).toHaveLength(0);
    const stored = readFileSync(join(dir, "measurements", "measurements.json"), "utf8"); expect(stored).not.toContain("live-output-not-for-storage");
    const audit = readFileSync(join(dir, "local-audit.jsonl"), "utf8"); expect(audit).toContain('"purpose":"model:ollama"'); expect(audit).not.toContain("Continue the sequence");
  } finally { await app.close(); await h.engine.close(); telemetry.close(); h.db.close(); await transport.close(); await egress.close(); peer.closeAllConnections(); await new Promise<void>(resolve => peer.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

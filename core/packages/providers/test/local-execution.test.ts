import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Catalog, type LocalHardware } from "@mermaide/catalog";
import { LocalModelService } from "../src/local-models.ts";
const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const GiB = 1024 ** 3;
function fixture(sdk: "ollama" | "lmstudio" = "ollama") {
  const directory = mkdtempSync(join(tmpdir(), "mermaide-local-execution-")); roots.push(directory);
  const catalog = new Catalog({ bundled: { version: 1, providers: { [sdk]: { sdk, local: true, api: "http://127.0.0.1:11434/v1" } }, models: { [`${sdk}/code:tiny`]: { local: true, contextWindow: 8192, localModel: { parametersBillions: 0.01, quantizations: [{ name: "Q4_K_M", weightBytes: 8 * 1024 ** 2, kvBytesPerToken: 16 }] } } } } });
  const hardware: LocalHardware = { id: "host", classId: "class", platform: "linux", arch: "x64", cpu: "Fixture CPU", cores: 8, totalMemoryBytes: 16 * GiB, availableMemoryBytes: 12 * GiB, supported: true, accelerators: [{ name: "Fixture NVIDIA", backend: "cuda", memoryBytes: 8 * GiB, availableMemoryBytes: 6 * GiB, unified: false, driver: "1" }] };
  const state = { generated: 0, context: 4096, gpu: true, lease: new Date(Date.now() + 60000).toISOString(), loaded: false };
  const fetch = async (url: string | URL, options: { body?: string }) => {
    const path = new URL(url).pathname;
    if (path === "/api/version") return Response.json({ version: "1.0" });
    if (path === "/api/tags") return Response.json({ models: [{ name: "code:tiny", digest: "fixture-digest", size: 8 * 1024 ** 2 }] });
    if (path === "/api/show") return Response.json({ details: { quantization_level: "Q4_K_M" } });
    if (path === "/api/ps") return Response.json({ models: state.loaded ? [{ name: "code:tiny", digest: "fixture-digest", size: 8 * 1024 ** 2, size_vram: state.gpu ? 8 * 1024 ** 2 : 0, context_length: state.context, expires_at: state.lease }] : [] });
    if (path === "/api/v1/models") return Response.json({ models: [{ type: "llm", key: "code:tiny", format: "gguf", quantization: { name: "Q4_K_M" }, size_bytes: 8 * 1024 ** 2, loaded_instances: [{ id: "loaded-local-code", config: { context_length: state.context } }] }] });
    if (path === "/api/generate") { state.generated++; state.loaded = true; return Response.json({ done: true, eval_count: 64, eval_duration: 2e9 }); }
    if (path === "/api/v1/chat") { const body = JSON.parse(options.body!); expect(body.store).toBe(false); expect(body.integrations).toEqual([]); expect(body.max_output_tokens).toBe(64); expect(body.model).toBe("loaded-local-code"); state.generated++; return Response.json({ model_instance_id: "loaded-local-code", output: [{ type: "message", content: "not stored" }], stats: { total_output_tokens: 32, tokens_per_second: 16, time_to_first_token_seconds: 0.2 } }); }
    throw new Error("Unexpected runtime path " + path);
  };
  const service = new LocalModelService({ catalog, directory, fetch, hardware: async () => hardware, secret: async () => undefined });
  const request = { provider: sdk, backend: "cuda" as const, contextLength: 4096 };
  const inspect = async () => { const result = await service.recommend(request); if (!result.ok) throw new Error(result.error.message); return result.value; };
  const benchmark = async () => { const before = await inspect(); return service.benchmark({ ...request, modelId: `${sdk}/code:tiny`, quantization: "Q4_K_M", sourceId: before.sourceId, consent: true }); };
  return { service, request, inspect, benchmark, state };
}
it("refuses to certify GPU execution when Ollama actually used CPU", async () => {
  const h = fixture(); h.state.gpu = false; const result = await h.benchmark(); expect(result.ok).toBe(true); if (result.ok) expect(result.value.status).toBe("failed");
  expect((await h.inspect()).recommendations[0]?.speed.provenance).not.toBe("measured_here");
});
it("refuses a runtime that executed a different context", async () => {
  const h = fixture(); h.state.context = 8192; const result = await h.benchmark(); expect(result.ok).toBe(true); if (result.ok) expect(result.value.status).toBe("failed");
});
it("invalidates the loaded-instance lease even when runtime version and installed model stay unchanged", async () => {
  const h = fixture(), result = await h.benchmark(); expect(result.ok).toBe(true); if (result.ok) expect(result.value.status).toBe("ok");
  expect((await h.inspect()).recommendations[0]?.speed.provenance).toBe("measured_here");
  h.state.lease = new Date(Date.now() + 90000).toISOString();
  expect((await h.inspect()).recommendations[0]?.speed.provenance).not.toBe("measured_here");
});
it("benchmarks an exact loaded LM Studio instance but leaves unverifiable provenance unknown", async () => {
  const h = fixture("lmstudio"), before = await h.inspect(); expect(before.recommendations[0]?.installed).toBe(true);
  const result = await h.benchmark(); expect(result.ok).toBe(true); if (!result.ok) return;
  expect(result.value.status).toBe("unverified"); expect(result.value.measurement?.tokensPerSecond).toBe(16); expect(result.value.measurement?.timeToFirstTokenMs).toBe(200);
  expect((await h.inspect()).recommendations[0]?.speed.provenance).not.toBe("measured_here"); expect(h.state.generated).toBe(1);
});

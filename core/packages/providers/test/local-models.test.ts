import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Catalog, type LocalHardware } from "@mermaide/catalog";
import { LocalModelService } from "../src/local-models.ts";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const GiB = 1024 ** 3;
const hardware: LocalHardware = { id: "h", classId: "hc", platform: "linux", arch: "x64", cpu: "Fixture CPU", cores: 8, totalMemoryBytes: 16 * GiB, availableMemoryBytes: 12 * GiB, supported: true, accelerators: [] };
function setup() {
  const directory = mkdtempSync(join(tmpdir(), "mermaide-local-models-")); dirs.push(directory);
  const catalog = new Catalog({ bundled: { version: 1, providers: { ollama: { sdk: "ollama", local: true, api: "http://127.0.0.1:11434/v1" } }, models: { "ollama/code:7b": { local: true, contextWindow: 32768, localModel: { parametersBillions: 7, quantizations: [{ name: "Q4_K_M", weightBytes: 4 * GiB, kvBytesPerToken: 65536 }] } } } } });
  const calls: { path: string; body: unknown }[] = [];
  const lease = new Date(Date.now() + 60000).toISOString();
  const state = { running: false, version: "1.0", digest: "sha256:fixture", remote: false, fail: false, changedDuringGeneration: false, keyLookups: 0 };
  const fetch = async (url: string | URL, init: { body?: unknown; redirect?: string }) => {
    const path = new URL(url).pathname, body = init.body ? JSON.parse(String(init.body)) : undefined; calls.push({ path, body });
    if (path === "/api/version") return Response.json({ version: state.version });
    if (path === "/api/ps") return Response.json({ models: state.running ? [{ name: "code:7b", digest: state.digest, size: 4 * GiB, size_vram: 0, context_length: 4096, expires_at: lease }] : [] });
    if (path === "/api/tags") return Response.json({ models: [{ name: "code:7b", digest: state.digest, size: 4 * GiB }] });
    if (path === "/api/show") return Response.json({ details: { quantization_level: "Q4_K_M" }, model_info: { "general.architecture": "fixture" }, ...(state.remote ? { remote_host: "https://paid.example" } : {}) });
    if (path === "/api/generate") {
      state.running = true;
      if (state.changedDuringGeneration) state.version = "2.0";
      if (state.fail) return Response.json({ error: "out of memory private-output-canary" }, { status: 500 });
      return Response.json({ done: true, eval_count: 64, eval_duration: 2_000_000_000, response: "private-output-canary" });
    }
    throw new Error("Unexpected path " + path);
  };
  const make = () => new LocalModelService({ catalog, directory, hardware: async () => hardware, fetch, secret: async () => { state.keyLookups++; return undefined; } });
  return { service: make(), make, directory, catalog, calls, state };
}
const request = { provider: "ollama", contextLength: 4096, backend: "cpu" as const };
it("inspects local metadata without generation and persists only metrics after explicit consent", async () => {
  const h = setup(), result = await h.service.recommend(request); expect(result.ok).toBe(true); if (!result.ok) return;
  expect(h.calls.some(call => call.path.includes("generate"))).toBe(false);
  expect(result.value.recommendations[0]?.installed).toBe(true);
  const input = { ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: result.value.sourceId, consent: true as const };
  const benchmark = await h.service.benchmark(input); expect(benchmark.ok).toBe(true); if (!benchmark.ok) return;
  expect(benchmark.value.status).toBe("ok"); expect(benchmark.value.measurement?.tokensPerSecond).toBe(32); expect(benchmark.value.measurement?.timeToFirstTokenMs).toBeNull();
  expect(h.calls.filter(call => call.path === "/api/generate")).toEqual([{ path: "/api/generate", body: { model: "code:7b", prompt: "Continue the sequence with space-separated integers: 1 2 3 4 5", raw: true, stream: false, think: false, keep_alive: 60, options: { num_ctx: 4096, num_predict: 64, num_gpu: 0, temperature: 0, seed: 0 } } }]);
  const stored = readFileSync(join(h.directory, "measurements.json"), "utf8"); expect(stored).not.toContain("private-output-canary"); expect(stored).not.toContain("Continue the sequence");
  const restarted = await h.make().recommend(request); expect(restarted.ok).toBe(true); if (restarted.ok) expect(restarted.value.recommendations[0]?.speed.provenance).toBe("measured_here");
  h.state.version = "3.0";
  const changed = await h.service.recommend(request); if (!changed.ok) throw new Error(changed.error.message); expect(changed.value.recommendations[0]?.speed.provenance).not.toBe("measured_here");
});
it("refuses stale consent, uninstalled variants, remote runtimes and cloud models before inference", async () => {
  const h = setup(), inspected = await h.service.recommend(request); if (!inspected.ok) throw new Error(inspected.error.message);
  const input = { ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true as const };
  expect((await h.service.benchmark({ ...input, consent: false } as unknown as typeof input)).ok).toBe(false);
  expect((await h.service.benchmark({ ...input, quantization: "Q8_0" })).ok).toBe(false);
  h.state.remote = true; expect((await h.service.benchmark(input)).ok).toBe(false);
  h.catalog.replace("user", { version: 1, providers: { ollama: { sdk: "ollama", local: true, api: "https://paid.example/v1" } } });
  const before = h.calls.length, keys = h.state.keyLookups;
  expect((await h.service.recommend(request)).ok).toBe(false); expect(h.calls.length).toBe(before); expect(h.state.keyLookups).toBe(keys);
  expect(h.calls.filter(call => call.path === "/api/generate")).toEqual([]);
});
it("records OOM as failed without generated output or a successful fit", async () => {
  const h = setup(), inspected = await h.service.recommend(request); if (!inspected.ok) throw new Error(inspected.error.message); h.state.fail = true;
  const result = await h.service.benchmark({ ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true });
  expect(result.ok).toBe(true); if (!result.ok) return; expect(result.value.status).toBe("failed"); expect(JSON.stringify(result)).not.toContain("private-output-canary");
  const after = await h.service.recommend(request); if (!after.ok) throw new Error(after.error.message); expect(after.value.recommendations[0]?.fit).toBe("unknown"); expect(after.value.recommendations[0]?.speed.provenance).toBe("unknown");
});
it("invalidates a runtime change during inference instead of storing measured-here evidence", async () => {
  const h = setup(), inspected = await h.service.recommend(request); if (!inspected.ok) throw new Error(inspected.error.message); h.state.changedDuringGeneration = true;
  const result = await h.service.benchmark({ ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true });
  expect(result.ok).toBe(false);
  const after = await h.service.recommend(request); if (!after.ok) throw new Error(after.error.message); expect(after.value.recommendations[0]?.speed.provenance).toBe("formula_estimate");
});
it("binds displayed consent to context and backend assumptions", async () => {
  const h = setup(), inspected = await h.service.recommend(request); if (!inspected.ok) throw new Error(inspected.error.message);
  const result = await h.service.benchmark({ ...request, contextLength: 8192, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true });
  expect(result.ok).toBe(false); expect(h.calls.filter(call => call.path === "/api/generate")).toEqual([]);
});
it("invalidates catalog memory/quantization edits after the recommendation was displayed", async () => {
  const h = setup(), inspected = await h.service.recommend(request); if (!inspected.ok) throw new Error(inspected.error.message);
  const model = h.catalog.model("ollama/code:7b"); if (!model?.localModel) throw new Error("Catalog fixture missing");
  h.catalog.replace("user", { version: 1, models: { "ollama/code:7b": { localModel: { ...model.localModel, quantizations: [{ ...model.localModel.quantizations[0]!, weightBytes: 5 * GiB }] } } } });
  expect((await h.service.benchmark({ ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true })).ok).toBe(false);
  expect(h.calls.filter(call => call.path === "/api/generate")).toEqual([]);
});
it("does not resurrect a successful speed after a failed admitted run loses its runtime", async () => {
  const h = setup(), inspected = await h.service.recommend(request); if (!inspected.ok) throw new Error(inspected.error.message);
  const first = await h.service.benchmark({ ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: inspected.value.sourceId, consent: true }); expect(first.ok).toBe(true);
  const current = await h.service.recommend(request); if (!current.ok) throw new Error(current.error.message);
  h.state.fail = true; h.state.changedDuringGeneration = true;
  expect((await h.service.benchmark({ ...request, modelId: "ollama/code:7b", quantization: "Q4_K_M", sourceId: current.value.sourceId, consent: true })).ok).toBe(false);
  h.state.version = "1.0"; h.state.fail = false; h.state.changedDuringGeneration = false;
  const restarted = await h.service.recommend(request); if (!restarted.ok) throw new Error(restarted.error.message);
  expect(restarted.value.recommendations[0]?.speed.provenance).toBe("unknown");
});

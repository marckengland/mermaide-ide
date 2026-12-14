import { describe, expect, it } from "vitest";
import { recommendLocalModels, type LocalHardware, type LocalMeasurement } from "../src/local-models.ts";
import type { ResolvedModel } from "../src/catalog.ts";

const GiB = 1024 ** 3;
const cpu: LocalHardware = { id: "here", classId: "class-cpu", platform: "linux", arch: "x64", cpu: "Fixture CPU", cores: 8, totalMemoryBytes: 16 * GiB, availableMemoryBytes: 12 * GiB, supported: true, accelerators: [] };
const model: ResolvedModel = { id: "ollama/code", provider: "ollama", layer: "bundled", local: true, contextWindow: 32768, localModel: { parametersBillions: 7, quantizations: [{ name: "Q4_K_M", weightBytes: 4 * GiB, kvBytesPerToken: 65536 }] } };
const runtime = { id: "runtime-v1-config", name: "ollama", version: "1.0" };
const run = (hardware = cpu, extra: Partial<Parameters<typeof recommendLocalModels>[0]> = {}) => recommendLocalModels({ models: [model], hardware, contextLength: 4096, backend: "cpu", runtime, measurements: [], ...extra })[0]!;
const measurement = (extra: Partial<LocalMeasurement> = {}): LocalMeasurement => ({ hardwareId: cpu.id, hardwareClassId: cpu.classId, runtimeId: runtime.id, modelId: model.id, modelRevision: "catalog-revision", quantization: "Q4_K_M", contextLength: 4096, backend: "cpu", at: "2026-11-06T00:00:00.000Z", status: "ok", tokensPerSecond: 12, timeToFirstTokenMs: 100, memoryBytes: 5 * GiB, ...extra });

describe("local catalog fit", () => {
  it("accounts for weights, selected context and runtime reserve on CPU", () => {
    const row = run();
    expect(row.fit).toBe("fits"); expect(row.memoryBytes).toBeGreaterThan(4 * GiB + 4096 * 65536);
    expect(row.availableMemoryBytes).toBeLessThan(cpu.availableMemoryBytes);
    expect(row.speed.provenance).toBe("formula_estimate"); expect(row.speed.tokensPerSecond).toBeGreaterThan(0); expect(row.speed.timeToFirstTokenMs).toBeNull();
    expect(row.assumptions.length).toBeGreaterThan(0);
    expect(run({ ...cpu, availableMemoryBytes: GiB }).fit).toBe("does_not_fit");
    expect(run(cpu, { contextLength: 65536 }).fit).toBe("does_not_fit");
  });
  it("does not combine discrete GPU memory with host RAM and does not double-count unified memory", () => {
    const discrete = { ...cpu, accelerators: [{ name: "GPU", backend: "cuda" as const, memoryBytes: 8 * GiB, availableMemoryBytes: 6 * GiB, unified: false, driver: "1" }] };
    expect(run(discrete, { backend: "cuda" }).fit).toBe("fits");
    expect(run({ ...discrete, accelerators: [{ ...discrete.accelerators[0]!, availableMemoryBytes: 2 * GiB }] }, { backend: "cuda" }).fit).toBe("does_not_fit");
    const unified = { ...cpu, platform: "darwin", arch: "arm64", accelerators: [{ name: "Apple Fixture", backend: "metal" as const, memoryBytes: cpu.totalMemoryBytes, availableMemoryBytes: cpu.availableMemoryBytes, unified: true, driver: "os-1" }] };
    expect(run(unified, { backend: "metal" }).availableMemoryBytes).toBeLessThanOrEqual(cpu.availableMemoryBytes);
    expect(run({ ...unified, availableMemoryBytes: GiB }, { backend: "metal" }).fit).toBe("does_not_fit");
  });
  it("leaves unsupported hardware and unknown accelerator capacity unknown", () => {
    expect(run({ ...cpu, supported: false }).fit).toBe("unknown");
    expect(run({ ...cpu, supported: false }).speed.provenance).toBe("unknown");
    const gpu = { ...cpu, accelerators: [{ name: "unknown GPU", backend: "cuda" as const, memoryBytes: null, availableMemoryBytes: null, unified: false, driver: null }] };
    expect(run(gpu, { backend: "cuda" }).fit).toBe("unknown");
  });
});

it("uses all provenance labels without presenting stale, failed or foreign measurements as measured here", () => {
  const current = run();
  const measured = measurement({ modelRevision: current.modelRevision, memoryBytes: current.memoryBytes! });
  expect(run(cpu, { measurements: [measured] }).speed.provenance).toBe("measured_here");
  expect(run({ ...cpu, id: "another-machine" }, { measurements: [measured] }).speed.provenance).toBe("measured_matching_hardware");
  expect(run(cpu, { contextLength: 8192, measurements: [measured] }).speed.provenance).toBe("calibrated_estimate");
  for (const stale of [measurement({ ...measured, runtimeId: "changed" }), measurement({ ...measured, modelRevision: "changed" }), measurement({ ...measured, quantization: "Q8_0" }), measurement({ ...measured, backend: "cuda" })]) {
    expect(run(cpu, { measurements: [stale] }).speed.provenance).toBe("formula_estimate");
  }
  const failed = measurement({ ...measured, at: "2026-11-06T00:01:00.000Z", status: "failed", tokensPerSecond: null, timeToFirstTokenMs: null });
  expect(run(cpu, { measurements: [measured, failed] }).fit).toBe("unknown");
  expect(run(cpu, { measurements: [measured, failed] }).speed.provenance).toBe("unknown");
});
it("lets the last receipt win when two local runs have the same millisecond timestamp", () => {
  const row = run(), successful = measurement({ modelRevision: row.modelRevision }), failed = measurement({ modelRevision: row.modelRevision, status: "failed", tokensPerSecond: null, timeToFirstTokenMs: null });
  expect(run(cpu, { measurements: [successful, failed] }).speed.provenance).toBe("unknown");
});
it("keeps catalog models without quantization facts visible as unknown rather than inventing a fit", () => {
  const { localModel: _metadata, ...unknown } = model;
  const result = recommendLocalModels({ models: [unknown], hardware: cpu, contextLength: 4096, backend: "cpu", runtime, measurements: [] });
  expect(result).toHaveLength(1); expect(result[0]?.fit).toBe("unknown"); expect(result[0]?.reason).toBe("metadata"); expect(result[0]?.memoryBytes).toBeNull(); expect(result[0]?.speed.provenance).toBe("unknown");
});
it("does not approve a dedicated GPU model when system RAM cannot support the runtime", () => {
  const hardware = { ...cpu, availableMemoryBytes: 0, accelerators: [{ name: "GPU", backend: "cuda" as const, memoryBytes: 12 * GiB, availableMemoryBytes: 8 * GiB, unified: false, driver: "1" }] };
  const row = run(hardware, { backend: "cuda" }); expect(row.fit).toBe("does_not_fit"); expect(row.speed.provenance).toBe("unknown");
});

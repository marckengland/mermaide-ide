import { createHash } from "node:crypto";
import { canonicalJson, type ResolvedModel } from "./catalog.ts";

export type LocalBackend = "cpu" | "metal" | "cuda" | "rocm";
export interface LocalHardware {
  readonly id: string; readonly classId: string; readonly platform: string; readonly arch: string; readonly cpu: string; readonly cores: number;
  readonly totalMemoryBytes: number; readonly availableMemoryBytes: number; readonly supported: boolean;
  readonly accelerators: readonly { readonly name: string; readonly backend: Exclude<LocalBackend, "cpu">; readonly memoryBytes: number | null; readonly availableMemoryBytes: number | null; readonly unified: boolean; readonly driver: string | null }[];
}
export interface LocalMeasurement {
  readonly hardwareId: string; readonly hardwareClassId: string; readonly runtimeId: string; readonly modelId: string; readonly modelRevision: string;
  readonly quantization: string; readonly contextLength: number; readonly backend: LocalBackend; readonly at: string; readonly status: "ok" | "failed" | "unverified";
  readonly tokensPerSecond: number | null; readonly timeToFirstTokenMs: number | null; readonly memoryBytes: number;
}
export interface LocalRecommendation {
  readonly modelId: string; readonly modelRevision: string; readonly provider: string; readonly displayName: string; readonly quantization: string;
  readonly parametersBillions: number | null; readonly contextLength: number; readonly backend: LocalBackend; readonly runtime: { readonly id: string; readonly name: string; readonly version: string | null };
  readonly fit: "fits" | "does_not_fit" | "unknown"; readonly reason: "memory" | "context" | "hardware" | "host_memory" | "metadata" | "benchmark_failed" | null;
  readonly memoryBytes: number | null; readonly availableMemoryBytes: number | null; readonly assumptions: readonly string[];
  readonly speed: { readonly provenance: "measured_here" | "measured_matching_hardware" | "calibrated_estimate" | "formula_estimate" | "unknown"; readonly tokensPerSecond: number | null; readonly timeToFirstTokenMs: number | null };
}
const GiB = 1024 ** 3;
export function localIdentity(value: unknown): string { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }

/** A fit is an estimate for one memory pool; unified RAM and VRAM are never added together. */
export function recommendLocalModels(input: {
  readonly models: readonly ResolvedModel[]; readonly hardware: LocalHardware; readonly contextLength: number; readonly backend: LocalBackend;
  readonly runtime: LocalRecommendation["runtime"]; readonly measurements: readonly LocalMeasurement[];
}): LocalRecommendation[] {
  const { hardware, contextLength, backend, runtime } = input;
  const gpu = hardware.accelerators.find(device => device.backend === backend);
  const pool = backend === "cpu" ? hardware.availableMemoryBytes : gpu?.availableMemoryBytes === null || !gpu ? null : gpu.unified ? Math.min(hardware.availableMemoryBytes, gpu.availableMemoryBytes, hardware.totalMemoryBytes * 0.75) : gpu.availableMemoryBytes;
  const available = pool === null ? null : Math.floor(Math.max(0, pool - (backend === "cpu" || gpu?.unified ? 2 : 0.5) * GiB));
  const supported = hardware.supported && (backend === "cpu" || Boolean(gpu)) && available !== null;
  const rows: LocalRecommendation[] = [];
  for (const model of input.models) {
    if (!model.localModel) rows.push({ modelId: model.id, modelRevision: localIdentity(model), provider: model.provider, displayName: model.displayName ?? model.id, parametersBillions: null, quantization: "unknown", contextLength, backend, runtime, fit: "unknown", reason: "metadata", memoryBytes: null, availableMemoryBytes: available, assumptions: ["missing_catalog_metadata"], speed: { provenance: "unknown", tokensPerSecond: null, timeToFirstTokenMs: null } });
    for (const quant of model.localModel?.quantizations ?? []) {
    const revision = localIdentity({ model: model.id, contextWindow: model.contextWindow, metadata: model.localModel });
    const memory = Math.ceil(quant.weightBytes + contextLength * quant.kvBytesPerToken + Math.max(0.5 * GiB, quant.weightBytes * 0.1));
    let fit: LocalRecommendation["fit"] = !supported ? "unknown" : contextLength > (model.contextWindow ?? 0) ? "does_not_fit" : memory <= available! && (backend === "cpu" || gpu?.unified || hardware.availableMemoryBytes >= 2 * GiB) ? "fits" : "does_not_fit";
    let reason: LocalRecommendation["reason"] = !supported ? "hardware" : contextLength > (model.contextWindow ?? 0) ? "context" : fit === "does_not_fit" ? (backend !== "cpu" && !gpu?.unified && hardware.availableMemoryBytes < 2 * GiB ? "host_memory" : "memory") : null;
    const compatible = [...input.measurements].reverse().filter(record => record.runtimeId === runtime.id && record.modelId === model.id && record.modelRevision === revision && record.quantization === quant.name && record.backend === backend && record.hardwareClassId === hardware.classId).sort((a, b) => b.at.localeCompare(a.at));
    const exact = compatible.find(record => record.contextLength === contextLength && record.hardwareId === hardware.id);
    const matching = compatible.find(record => record.contextLength === contextLength && record.status === "ok");
    const calibrated = compatible.find(record => record.hardwareId === hardware.id && record.status === "ok");
    let speed: LocalRecommendation["speed"] = { provenance: "unknown", tokensPerSecond: null, timeToFirstTokenMs: null };
    if (exact?.status === "failed") { fit = "unknown"; reason = "benchmark_failed"; }
    else if (fit === "fits") {
      const measured = exact ?? matching;
      if (measured?.status === "ok" && measured.tokensPerSecond !== null) speed = { provenance: measured.hardwareId === hardware.id ? "measured_here" : "measured_matching_hardware", tokensPerSecond: measured.tokensPerSecond, timeToFirstTokenMs: measured.timeToFirstTokenMs };
      else if (calibrated?.tokensPerSecond && calibrated.memoryBytes > 0) speed = { provenance: "calibrated_estimate", tokensPerSecond: calibrated.tokensPerSecond * calibrated.memoryBytes / memory, timeToFirstTokenMs: null };
      else speed = { provenance: "formula_estimate", tokensPerSecond: ({ cpu: 8, metal: 40, cuda: 100, rocm: 100 }[backend] * GiB) / memory, timeToFirstTokenMs: null };
    }
    rows.push({ modelId: model.id, modelRevision: revision, provider: model.provider, displayName: model.displayName ?? model.id, parametersBillions: model.localModel!.parametersBillions, quantization: quant.name, contextLength, backend, runtime, fit, reason, memoryBytes: memory, availableMemoryBytes: available, assumptions: ["catalog_weights", "context_kv_cache", "runtime_reserve", `assumed_bandwidth_${backend}`], speed });
  }
  }
  return rows.sort((a, b) => Number(b.fit === "fits") - Number(a.fit === "fits") || (b.speed.tokensPerSecond ?? 0) - (a.speed.tokensPerSecond ?? 0) || a.modelId.localeCompare(b.modelId));
}

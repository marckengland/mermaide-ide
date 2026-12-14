import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { localIdentity, recommendLocalModels, type Catalog, type LocalHardware, type ProviderInfo } from "@mermaide/catalog";
import { LocalBenchmarkRequest, LocalBenchmarkResult, LocalMeasurementRecord, LocalModelRequest, LocalRecommendations, err, ok, type Result } from "@mermaide/protocol";
import type { EngineError } from "@mermaide/engine";
import { detectLocalHardware } from "./hardware.ts";
import { LocalRuntime, type LocalFetch, type LocalRuntimeSnapshot } from "./local-runtime.ts";

const Records = z.object({ version: z.literal(1), machineId: z.string().uuid(), records: z.array(LocalMeasurementRecord).max(256) }).strict();
type Records = z.infer<typeof Records>;
interface LocalModelServiceOptions { readonly catalog: Catalog; readonly refresh?: () => void; readonly directory: string; readonly fetch: LocalFetch; readonly secret: (provider: string, info: ProviderInfo) => Promise<string | undefined>; readonly hardware?: () => Promise<LocalHardware>; readonly clock?: () => number; readonly signal?: AbortSignal; readonly canBenchmark?: () => boolean }
export class LocalModelService {
  readonly #runtime: LocalRuntime;
  #running = false;
  private readonly options: LocalModelServiceOptions;
  constructor(options: LocalModelServiceOptions) { this.options = options; this.#runtime = new LocalRuntime(options); }
  #state(): Records {
    mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
    const file = join(this.options.directory, "measurements.json");
    try {
      const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) throw new Error("Invalid local measurement store.");
      return Records.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw new Error("Local measurement storage is unavailable.");
      const initial: Records = { version: 1, machineId: randomUUID(), records: [] };
      writeFileSync(file, JSON.stringify(initial), { flag: "wx", mode: 0o600 }); return initial;
    }
  }
  #save(record: z.infer<typeof LocalMeasurementRecord>): void {
    const state = this.#state(), next = Records.parse({ ...state, records: [...state.records, record].slice(-256) });
    const temporary = join(this.options.directory, `.measurements-${randomUUID()}.tmp`);
    writeFileSync(temporary, JSON.stringify(next), { flag: "wx", mode: 0o600 }); renameSync(temporary, join(this.options.directory, "measurements.json"));
  }
  async #inspect(input: LocalModelRequest): Promise<{ report: LocalRecommendations; runtime: LocalRuntimeSnapshot }> {
    this.#runtime.provider(input.provider); // Reject remote addresses before touching credentials or storage.
    const state = this.#state(), hardware = await (this.options.hardware?.() ?? detectLocalHardware({ machineId: state.machineId }));
    const runtime = await this.#runtime.inspect(input.provider, AbortSignal.any([AbortSignal.timeout(15000), ...(this.options.signal ? [this.options.signal] : [])]));
    const selected = this.options.catalog.models().filter(model => model.provider === input.provider).map(model => {
      const installed = runtime.models.find(entry => entry.name === model.id.slice(model.provider.length + 1) && !entry.remote);
      return !installed || !model.localModel ? model : { ...model, localModel: { ...model.localModel, quantizations: model.localModel.quantizations.map(quant => quant.name === installed.quantization ? { ...quant, weightBytes: Math.max(quant.weightBytes, installed.weightBytes) } : quant) } };
    });
    const runtimeView = { id: runtime.id, name: runtime.name, version: runtime.version };
    const recommendations = recommendLocalModels({ models: selected, hardware, contextLength: input.contextLength, backend: input.backend, runtime: runtimeView, measurements: runtime.name === "lmstudio" ? state.records.filter(record => record.status === "failed") : state.records }).map(row => {
      const artifact = runtime.models.find(entry => entry.name === row.modelId.slice(row.provider.length + 1) && entry.quantization === row.quantization && !entry.remote);
      const installed = Boolean(artifact), supportsRun = runtime.name === "ollama" ? runtime.version !== null : artifact?.loaded?.contextLength === input.contextLength;
      return { ...row, installed, canBenchmark: installed && (this.options.canBenchmark?.() ?? true) && supportsRun && hardware.supported && (row.fit === "fits" || row.reason === "benchmark_failed") };
    });
    const report = LocalRecommendations.parse({ sourceId: localIdentity({ hardware: hardware.id, runtime: runtime.id, provider: runtime.configuration, contextLength: input.contextLength, backend: input.backend, catalog: recommendations.map(row => ({ id: row.modelId, revision: row.modelRevision, quantization: row.quantization })) }), hardware, runtime: { ...runtimeView, problem: runtime.problem }, recommendations });
    return { report, runtime };
  }
  async recommend(input: LocalModelRequest): Promise<Result<LocalRecommendations, EngineError>> {
    const parsed = LocalModelRequest.safeParse(input); if (!parsed.success) return err({ kind: "invalid_input", message: "Choose a listed provider, supported backend and context length from 256 to 262144." });
    try { return ok((await this.#inspect(parsed.data)).report); }
    catch { return err({ kind: "unavailable", message: "Local-model inspection is unavailable. Check the loopback endpoint and private measurement storage." }); }
  }
  async benchmark(input: LocalBenchmarkRequest): Promise<Result<LocalBenchmarkResult, EngineError>> {
    const parsed = LocalBenchmarkRequest.safeParse(input); if (!parsed.success) return err({ kind: "invalid_input", message: "Local calibration requires explicit consent and a current recommendation." });
    if (this.#running) return err({ kind: "busy", message: "A local calibration is already running." });
    this.#running = true;
    try {
      const request = parsed.data, before = await this.#inspect(request), row = before.report.recommendations.find(entry => entry.modelId === request.modelId && entry.quantization === request.quantization);
      if (before.report.sourceId !== request.sourceId || !row?.canBenchmark) return err({ kind: "conflict", message: "The selected installed local model or its assumptions changed. Inspect recommendations again." });
      // Re-evaluate fit without an older failed measurement before spending local GPU time.
      if (row.memoryBytes === null || row.availableMemoryBytes === null || row.memoryBytes > row.availableMemoryBytes || row.contextLength > (this.options.catalog.model(row.modelId)?.contextWindow ?? 0)) return err({ kind: "conflict", message: "The selected context does not fit the current available memory." });
      const installed = before.runtime.models.find(model => model.name === row.modelId.slice(request.provider.length + 1) && model.quantization === row.quantization && !model.remote);
      const record = (status: "ok" | "failed" | "unverified", runtimeId: string, tokensPerSecond: number | null, timeToFirstTokenMs: number | null, memoryBytes = row.memoryBytes!) => {
        const value = LocalMeasurementRecord.parse({ hardwareId: before.report.hardware.id, hardwareClassId: before.report.hardware.classId, runtimeId, modelId: row.modelId, modelRevision: row.modelRevision, quantization: row.quantization, contextLength: row.contextLength, backend: row.backend, at: new Date((this.options.clock ?? Date.now)()).toISOString(), status, tokensPerSecond, timeToFirstTokenMs, memoryBytes });
        this.#save(value); return value;
      };
      let result: unknown, reason: LocalBenchmarkResult["reason"] = null, failure: LocalBenchmarkResult["measurement"] = null;
      try {
        const body = before.runtime.name === "ollama" ? { model: row.modelId.slice(request.provider.length + 1), prompt: "Continue the sequence with space-separated integers: 1 2 3 4 5", raw: true, stream: false, think: false, keep_alive: 60, options: { num_ctx: request.contextLength, num_predict: 64, num_gpu: request.backend === "cpu" ? 0 : 999, temperature: 0, seed: 0 } } : { model: installed!.loaded!.id, input: "Continue the sequence with space-separated integers: 1 2 3 4 5", system_prompt: "", stream: false, store: false, integrations: [], context_length: request.contextLength, max_output_tokens: 64, temperature: 0 };
        result = await this.#runtime.request(request.provider, before.runtime.configuration, before.runtime.name === "ollama" ? "/api/generate" : "/api/v1/chat", body, AbortSignal.any([AbortSignal.timeout(120000), ...(this.options.signal ? [this.options.signal] : [])]));
      } catch { reason = "runtime_failure"; failure = record("failed", before.runtime.id, null, null); }
      let after: typeof before;
      try { after = await this.#inspect(request); }
      catch { if (!failure) record("failed", before.runtime.id, null, null); throw new Error("Runtime could not be verified after calibration."); }
      const stable = (inspection: typeof before) => localIdentity({ hardware: inspection.report.hardware.id, runtime: inspection.runtime.baseId, models: inspection.report.recommendations.map(model => ({ id: model.modelId, revision: model.modelRevision, quantization: model.quantization })) });
      if (stable(after) !== stable(before)) {
        if (!failure) record("failed", before.runtime.id, null, null);
        return err({ kind: "conflict", message: "Hardware, runtime or model changed during calibration. No successful measurement was saved." });
      }
      const value = typeof result === "object" && result !== null ? result as Record<string, unknown> : {};
      let throughput: number | null = null, firstToken: number | null = null, memoryBytes = row.memoryBytes;
      if (!reason && before.runtime.name === "ollama") {
        const count = Number(value.eval_count), duration = Number(value.eval_duration);
        if (value.done !== true || !Number.isInteger(count) || count < 2 || count > 64 || !Number.isSafeInteger(duration) || duration <= 0 || duration > 120e9 || !Number.isFinite(count * 1e9 / duration) || count * 1e9 / duration > 1e12 || value.error) reason = "invalid_metrics";
        const actual = after.runtime.running.find(model => model.name === installed?.name && model.digest === installed.digest);
        const placement = actual && (request.backend === "cpu" ? actual.vramBytes === 0 : actual.vramBytes === actual.sizeBytes);
        if (!actual || actual.contextLength !== request.contextLength || !placement || actual.sizeBytes > row.availableMemoryBytes!) reason = "unverified_execution";
        if (!reason) { throughput = count * 1e9 / duration; memoryBytes = Math.max(memoryBytes!, actual!.sizeBytes); }
      } else if (!reason) {
        const stats = typeof value.stats === "object" && value.stats !== null ? value.stats as Record<string, unknown> : {}, count = Number(stats.total_output_tokens), rate = Number(stats.tokens_per_second);
        const ttft = stats.time_to_first_token_seconds == null ? null : Number(stats.time_to_first_token_seconds) * 1000;
        if (value.model_instance_id !== installed?.loaded?.id || !Array.isArray(value.output) || !value.output.length || value.output.some(part => typeof part !== "object" || part === null || !["message", "reasoning"].includes(String(part.type))) || !Number.isInteger(count) || count < 2 || count > 64 || !Number.isFinite(rate) || rate <= 0 || rate > 1e12 || ttft !== null && (!Number.isFinite(ttft) || ttft < 0 || ttft > 120000)) reason = "invalid_metrics";
        else { throughput = rate; firstToken = ttft; }
      }
      if (reason) {
        failure ??= record("failed", before.runtime.id, null, null);
        if (after.runtime.id !== before.runtime.id) failure = record("failed", after.runtime.id, null, null);
        return ok({ status: "failed", reason, measurement: failure });
      }
      const status = before.runtime.name === "lmstudio" ? "unverified" : "ok";
      const measurement = record(status, after.runtime.id, throughput, firstToken, memoryBytes!);
      return ok({ status, reason: status === "unverified" ? "unverified_runtime" : null, measurement });
    } catch { return err({ kind: "unavailable", message: "Local calibration could not complete. No successful measurement was saved." }); }
    finally { this.#running = false; }
  }
}

import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { LocalBenchmarkResult, LocalRecommendations, ProviderList, type LocalModelRequest } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

export function registerLocalModels(call: CoreCall): vscode.Disposable {
  const t = (message: string, ...args: (string | number)[]) => vscode.l10n.t(message, ...args);
  const previews = new Map<string, string>(); let active = false, disposed = false;
  const provider = vscode.workspace.registerTextDocumentContentProvider("mermaide-local-models", { provideTextDocumentContent: uri => previews.get(uri.toString()) ?? "" });
  const provenance = (value: string) => ({ measured_here: t("Measured here"), measured_matching_hardware: t("Measured on matching hardware"), calibrated_estimate: t("Calibrated estimate"), formula_estimate: t("Formula estimate"), unknown: t("Unknown") }[value] ?? t("Unknown"));
  const fit = (value: string, reason?: string | null) => value === "fits" ? t("Estimated to fit a fresh load") : value === "does_not_fit" ? reason === "context" ? t("Context exceeds the catalog limit") : t("Insufficient free memory for a fresh load") : t("Fit unknown");
  const memory = (value: number | null) => value === null ? t("Unknown") : t("{0} GiB", (value / 1024 ** 3).toFixed(2));
  const speed = (row: LocalRecommendations["recommendations"][number]) => row.speed.tokensPerSecond === null ? t("Unknown") : t("{0} tokens/s", row.speed.tokensPerSecond.toFixed(1));
  const safely = async (selectedProvider?: string) => {
    if (active || disposed) return;
    if (!vscode.workspace.isTrusted) { await vscode.window.showWarningMessage(t("Trust this workspace before inspecting a local model runtime.")); return; }
    active = true;
    try {
      let selected = selectedProvider;
      if (!selected) {
        const response = await call("listProviders", {}); if (disposed) return;
        if (!response.ok) throw new Error("unavailable");
        const choices = ProviderList.parse(response.value).providers.filter(item => item.local && ["ollama", "lmstudio"].includes(item.sdk));
        selected = (await vscode.window.showQuickPick(choices.map(item => ({ label: item.name, id: item.id })), { title: t("Local model runtime"), ignoreFocusOut: true }))?.id;
      }
      if (!selected || disposed) return;
      const value = await vscode.window.showInputBox({ title: t("Local model context length"), prompt: t("Fit includes this context's KV cache. Calibration uses a short synthetic prompt, not a full-context workload."), value: "4096", ignoreFocusOut: true, validateInput: value => /^\d+$/.test(value) && Number(value) >= 256 && Number(value) <= 262144 ? undefined : t("Enter a whole context length from 256 to 262144.") });
      if (value === undefined || disposed) return;
      if (!/^\d+$/.test(value) || Number(value) < 256 || Number(value) > 262144) { await vscode.window.showWarningMessage(t("Enter a whole context length from 256 to 262144.")); return; }
      let assumptions: LocalModelRequest = { provider: selected, contextLength: Number(value), backend: "cpu" };
      let response = await call("recommendLocalModels", { body: assumptions }); if (disposed) return;
      if (!response.ok) throw new Error("unavailable");
      let report = LocalRecommendations.parse(response.value);
      const backends = [...new Set(report.hardware.accelerators.map(item => item.backend))];
      const backend = await vscode.window.showQuickPick([{ id: "cpu" as const, label: t("CPU") }, ...backends.map(id => ({ id, label: id === "metal" ? t("Metal / unified memory when available") : id === "cuda" ? t("CUDA / dedicated VRAM") : t("ROCm / dedicated VRAM") }))], { title: t("Backend assumption"), ignoreFocusOut: true });
      if (!backend || disposed) return;
      if (backend.id !== assumptions.backend) {
        assumptions = { ...assumptions, backend: backend.id };
        response = await call("recommendLocalModels", { body: assumptions }); if (disposed) return;
        if (!response.ok) throw new Error("unavailable"); report = LocalRecommendations.parse(response.value);
      }
      if (!report.recommendations.length) { await vscode.window.showInformationMessage(t("No local catalog entries have quantization metadata for this provider. Add localModel metadata in models.yaml to compare it.")); return; }
      const selectedModel = await vscode.window.showQuickPick(report.recommendations.map(row => ({ id: row.modelId, label: t("{0} · {1}", row.displayName, row.quantization), description: t("{0} · {1} · {2}", fit(row.fit, row.reason), provenance(row.speed.provenance), speed(row)), detail: t("Required {0}; available after reserve {1}; context {2}.", memory(row.memoryBytes), memory(row.availableMemoryBytes), row.contextLength), row })), { title: t("Local model recommendations"), matchOnDescription: true, matchOnDetail: true, ignoreFocusOut: true });
      if (!selectedModel || disposed) return;
      const row = selectedModel.row, uri = vscode.Uri.parse(`mermaide-local-models:${randomUUID()}.txt`);
      const assumptionsText = t("Memory includes catalog weights, the full context's FP16 KV cache and a runtime reserve. Available CPU/unified memory retains 2 GiB for other work; dedicated VRAM retains 0.5 GiB. This is an estimate, not an OOM guarantee.");
      const bandwidth = row.backend === "cpu" ? 8 : row.backend === "metal" ? 40 : 100;
      previews.set(uri.toString(), [t("Local model recommendations"), t("CPU: {0}; cores: {1}", report.hardware.cpu, report.hardware.cores), t("System RAM: {0}; currently available: {1}", memory(report.hardware.totalMemoryBytes), memory(report.hardware.availableMemoryBytes)), ...report.hardware.accelerators.map(device => t("GPU: {0}; VRAM/pool: {1}; available: {2}; unified: {3}", device.name, memory(device.memoryBytes), memory(device.availableMemoryBytes), device.unified ? t("Yes") : t("No"))), t("Runtime: {0}; version: {1}", report.runtime.name, report.runtime.version ?? t("Unknown")), t("Model: {0}; quantization: {1}; parameters: {2} billion", row.modelId, row.quantization, row.parametersBillions ?? t("Unknown")), t("Backend assumption: {0}; context length: {1}", row.backend, row.contextLength), t("Fit: {0}; required: {1}; available after reserve: {2}", fit(row.fit, row.reason), memory(row.memoryBytes), memory(row.availableMemoryBytes)), t("Decode speed: {0} ({1})", speed(row), provenance(row.speed.provenance)), t("Time to first token: {0}", row.speed.timeToFirstTokenMs === null ? t("Unknown") : t("{0} ms", row.speed.timeToFirstTokenMs.toFixed(0))), row.reason === "host_memory" ? t("Dedicated-GPU execution also needs at least 2 GiB of available system RAM for loading and runtime work.") : "", assumptionsText, t("Formula estimates assume {0} GiB/s effective memory bandwidth and one weight/KV pass per output token. Calibration estimates scale a measured run by the memory footprint; neither predicts prefill latency.", bandwidth), row.installed ? t("The matching quantization is installed.") : t("This is a catalog candidate, not an installed-model claim. Mermaide will not download it."), report.runtime.problem === "unverified_runtime" ? t("This runtime can report benchmark metrics, but its engine and backend identity remain unverified. Those results keep Unknown provenance and are not reused as measured here.") : report.runtime.problem === "unreachable" ? t("The local runtime is unreachable. Only catalog estimates are available.") : "", t("Local calibration sends only a fixed synthetic prompt and stores metrics on this machine. It consumes CPU/GPU time and memory. No benchmark data is uploaded.")].filter(Boolean).join("\n\n"));
      while (previews.size > 20) previews.delete(previews.keys().next().value!);
      const document = await vscode.workspace.openTextDocument(uri); if (disposed) return;
      await vscode.window.showTextDocument(document, { preview: true, preserveFocus: true }); if (disposed) return;
      const action = await vscode.window.showQuickPick([...(row.canBenchmark ? [{ id: "benchmark", label: t("Run local calibration"), description: t("Up to 64 output tokens and 120 seconds; may load this installed model into memory") }] : []), { id: "done", label: t("Done") }], { title: t("Local model details are open in a read-only preview"), ignoreFocusOut: true });
      if (action?.id !== "benchmark" || disposed) return;
      const consent = await vscode.window.showQuickPick([{ id: "confirm", label: t("Use local compute for this calibration") }, { id: "cancel", label: t("Cancel") }], { title: t("Calibrate {0} ({1}), context {2}, backend {3}?", row.modelId, row.quantization, row.contextLength, row.backend), ignoreFocusOut: true });
      if (consent?.id !== "confirm" || disposed || !vscode.workspace.isTrusted) return;
      const result = await call("benchmarkLocalModel", { body: { ...assumptions, modelId: row.modelId, quantization: row.quantization, sourceId: report.sourceId, consent: true } });
      if (disposed) return;
      if (!result.ok) { await vscode.window.showWarningMessage(t("Calibration was refused or interrupted. Inspect recommendations again before retrying.")); return; }
      const measured = LocalBenchmarkResult.parse(result.value);
      await vscode.window.showInformationMessage(measured.status === "ok" ? t("Local calibration complete. Verified decode: {0}; time to first token: {1}. This was measured here on the verified model instance.", measured.measurement?.tokensPerSecond == null ? t("Unknown") : t("{0} tokens/s", measured.measurement.tokensPerSecond.toFixed(1)), measured.measurement?.timeToFirstTokenMs == null ? t("Unknown") : t("{0} ms", measured.measurement.timeToFirstTokenMs.toFixed(0))) : measured.status === "unverified" ? t("Local calibration complete. Runtime-reported decode: {0}; time to first token: {1}. Provenance remains Unknown; no reusable measured-here result was saved.", measured.measurement?.tokensPerSecond == null ? t("Unknown") : t("{0} tokens/s", measured.measurement.tokensPerSecond.toFixed(1)), measured.measurement?.timeToFirstTokenMs == null ? t("Unknown") : t("{0} ms", measured.measurement.timeToFirstTokenMs.toFixed(0))) : t("Local calibration failed. No successful fit or speed measurement was saved."));
    } catch { if (!disposed) await vscode.window.showWarningMessage(t("Local model recommendations are unavailable. Check the Core, loopback runtime and measurement storage, then retry.")); }
    finally { active = false; }
  };
  const command = vscode.commands.registerCommand("mermaide.localModels.open", (provider?: unknown) => safely(typeof provider === "string" ? provider : undefined));
  return { dispose: () => { disposed = true; command.dispose(); provider.dispose(); previews.clear(); } };
}

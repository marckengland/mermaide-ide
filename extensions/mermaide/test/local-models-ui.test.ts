import { afterEach, expect, it, vi } from "vitest";
import type { CoreCall } from "../src/chat/store.ts";
const control = vi.hoisted(() => ({ commands: new Map<string, (...args: unknown[]) => Promise<unknown>>(), pick: vi.fn(), input: vi.fn(), notice: vi.fn(), documents: [] as string[], providers: new Map<string, { provideTextDocumentContent(uri: { toString(): string }): string }>(), trusted: true }));
vi.mock("vscode", () => ({
  commands: { registerCommand: (id: string, run: (...args: unknown[]) => Promise<unknown>) => { control.commands.set(id, run); return { dispose() { control.commands.delete(id); } }; } },
  l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) },
  window: { showQuickPick: control.pick, showInputBox: control.input, showInformationMessage: control.notice, showWarningMessage: control.notice, showTextDocument: vi.fn(async () => undefined) },
  workspace: { get isTrusted() { return control.trusted; }, registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(uri: { toString(): string }): string }) => { control.providers.set(scheme, provider); return { dispose() { control.providers.delete(scheme); } }; }, openTextDocument: async (uri: { scheme: string; toString(): string }) => { const text = control.providers.get(uri.scheme)!.provideTextDocumentContent(uri); control.documents.push(text); return { getText: () => text }; } },
  Uri: { parse: (value: string) => ({ scheme: value.split(":")[0], toString: () => value }) },
}));
import { registerLocalModels } from "../src/local-models/ui.ts";
const hardware = { id: "h", classId: "hc", platform: "linux", arch: "x64", cpu: "Fixture CPU", cores: 8, totalMemoryBytes: 16e9, availableMemoryBytes: 12e9, supported: true, accelerators: [] };
const runtime = { id: "r", name: "ollama", version: "1" };
const row = { modelId: "ollama/code", modelRevision: "rev", provider: "ollama", displayName: "Fixture Code", parametersBillions: 7, quantization: "Q4_K_M", contextLength: 4096, backend: "cpu", runtime, fit: "fits", reason: null, memoryBytes: 5e9, availableMemoryBytes: 10e9, assumptions: ["catalog_weights", "context_kv_cache", "runtime_reserve", "assumed_bandwidth_cpu"], speed: { provenance: "formula_estimate", tokensPerSecond: 2, timeToFirstTokenMs: null }, installed: true, canBenchmark: true };
const report = { sourceId: "a".repeat(64), hardware, runtime: { ...runtime, problem: null }, recommendations: [row] };
afterEach(() => { control.commands.clear(); control.documents.length = 0; control.trusted = true; vi.resetAllMocks(); });
function fakeCore() {
  const requests: unknown[] = [];
  const call: CoreCall = async (route, input) => { requests.push([route, input]); if (route === "recommendLocalModels") return { ok: true, value: report }; if (route === "benchmarkLocalModel") return { ok: true, value: { status: "ok", reason: null, measurement: null } }; throw new Error("Unexpected route " + route); };
  return { call, requests };
}
it("shows assumptions in a read-only preview and never benchmarks without explicit confirmation", async () => {
  const h = fakeCore(); control.input.mockResolvedValue("4096"); control.pick.mockImplementation(async (items: { id?: string }[]) => items.find(item => item.id === "cpu") ?? items.find(item => item.id === "ollama/code") ?? items.find(item => item.id === "done"));
  const ui = registerLocalModels(h.call); await control.commands.get("mermaide.localModels.open")!("ollama");
  expect(control.documents.join("\n")).toContain("Formula estimate"); expect(control.documents.join("\n")).toContain("Time to first token: Unknown"); expect(control.documents.join("\n")).toContain("4096"); expect(control.documents.join("\n")).toContain("runtime reserve");
  expect(h.requests).toEqual([["recommendLocalModels", { body: { provider: "ollama", contextLength: 4096, backend: "cpu" } }]]); ui.dispose();
});
it("submits only the displayed source after a separate local-compute consent", async () => {
  const h = fakeCore(); control.input.mockResolvedValue("4096"); control.pick.mockImplementation(async (items: { id?: string }[]) => items.find(item => item.id === "cpu") ?? items.find(item => item.id === "ollama/code") ?? items.find(item => item.id === "benchmark") ?? items.find(item => item.id === "confirm"));
  const ui = registerLocalModels(h.call); await control.commands.get("mermaide.localModels.open")!("ollama");
  expect(h.requests.filter(entry => Array.isArray(entry) && entry[0] === "benchmarkLocalModel")).toEqual([["benchmarkLocalModel", { body: { provider: "ollama", contextLength: 4096, backend: "cpu", modelId: "ollama/code", quantization: "Q4_K_M", sourceId: report.sourceId, consent: true } }]]);
  expect(control.notice).toHaveBeenCalledWith(expect.stringContaining("complete")); ui.dispose();
});
it("cancelling context or declining trust never starts a local-model request", async () => {
  const h = fakeCore(), ui = registerLocalModels(h.call); control.input.mockResolvedValue(undefined);
  await control.commands.get("mermaide.localModels.open")!("ollama"); expect(h.requests).toEqual([]);
  control.trusted = false; control.input.mockResolvedValue("4096"); await control.commands.get("mermaide.localModels.open")!("ollama"); expect(h.requests).toEqual([]); ui.dispose();
});
it("shows verified throughput immediately without relying on later free-memory conditions", async () => {
  const h = fakeCore(); control.input.mockResolvedValue("4096"); control.pick.mockImplementation(async (items: { id?: string }[]) => items.find(item => item.id === "cpu") ?? items.find(item => item.id === "ollama/code") ?? items.find(item => item.id === "benchmark") ?? items.find(item => item.id === "confirm"));
  const call: CoreCall = async (route, input) => route === "benchmarkLocalModel" ? { ok: true, value: { status: "ok", reason: null, measurement: { hardwareId: "h", hardwareClassId: "hc", runtimeId: "r", modelId: "ollama/code", modelRevision: "rev", quantization: "Q4_K_M", contextLength: 4096, backend: "cpu", at: "2026-11-06T00:00:00.000Z", status: "ok", tokensPerSecond: 32, timeToFirstTokenMs: null, memoryBytes: 5e9 } } } : h.call(route, input);
  const ui = registerLocalModels(call); await control.commands.get("mermaide.localModels.open")!("ollama");
  expect(control.notice).toHaveBeenCalledWith(expect.stringContaining("32.0 tokens/s")); ui.dispose();
});

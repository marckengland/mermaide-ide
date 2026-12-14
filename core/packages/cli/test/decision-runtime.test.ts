import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { ProviderFactory } from "@mermaide/providers";
import { openBudgetStore, openDecisionStore, openTelemetryStore, priceCall } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { BudgetAdmissionController } from "../src/budget-admission.ts";
import { createDecisionRuntime } from "../src/decision-runtime.ts";

it("keeps off points free, blocks a decision before dispatch, and accounts for its actual resumed request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decision-runtime-")), bodies: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += String(chunk); bodies.push(JSON.parse(body) as unknown);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const part = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] });
    const emit = (value: unknown) => response.write("data: " + JSON.stringify(value) + "\n\n");
    emit(part({ content: '{"answers":{"q0":{"selected":"0","probabilities":{"0":0.9,"1":0.1}}}}' }));
    emit(part({}, "stop"));
    emit({ id: "c", object: "chat.completion.chunk", created: 1, model: "model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 0 } } });
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const path = join(dir, "telemetry.db"), usage = openTelemetryStore(path), budgets = openBudgetStore(path), decisions = openDecisionStore(path, { workspaceHash: "workspace" });
  const egress = new Egress({ auditLog: join(dir, "egress.jsonl") });
  const catalog = new Catalog({ bundled: { version: 1, providers: { fixture: { sdk: "openai-compatible", local: true, api: `http://127.0.0.1:${address.port}/v1` } }, models: { "fixture/model": { maxOutput: 256, contextWindow: 1000, price: { input: 1, output: 1 } } } } });
  const guard = new BudgetAdmissionController({ store: budgets, catalog: () => catalog, context: () => ({ workspaceHash: "workspace", specId: null, role: "cheap" }), pause: async () => ({ option: "stop" }) });
  const factory = new ProviderFactory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), egress, env: {}, admit: input => guard.admit(input), onUsage: record => usage.record(priceCall({ catalog, usage: record, workspaceHash: "workspace", role: "cheap" })) });
  const runtime = createDecisionRuntime({ store: decisions, factory, catalog: () => catalog, chain: () => ["fixture/model"], localOnly: () => false, redact: text => text });
  const context = (index: number) => ({ workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_" + index.toString().padStart(26, "0"), messageId: null, localOnly: false, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } });
  const input = { point: "task_role" as const, state: "An ordinary private source paragraph must remain ephemeral.", questions: { role: { type: "choice" as const, instructions: "Choose role", criteria: { frontend: null, backend: null } } } };
  try {
    expect(await runtime.decide(input, context(1))).toMatchObject({ mode: "off", reason: "off", acted: false });
    expect(bodies).toHaveLength(0);
    decisions.configure({ point: "task_role", mode: "on", expectedRevision: 0 });
    const limit = budgets.configure({ scope: "day", timezone: "UTC", limitUsd: 0 });
    expect(await runtime.decide(input, context(2))).toMatchObject({ acted: false, effective: { role: "backend" } });
    expect(bodies).toHaveLength(0);
    budgets.configure({ ...limit, limitUsd: 1, expectedRevision: limit.revision });
    expect(await runtime.decide(input, context(3))).toMatchObject({ mode: "on", acted: true, effective: { role: "frontend" } });
    expect(bodies).toHaveLength(1);
    expect(usage.view("role")).toMatchObject([{ key: "cheap", calls: 1 }]);
    expect(budgets.list()[0]).toMatchObject({ reservedUsd: 0, unresolvedCalls: 0 });
    expect(budgets.list()[0]!.spentUsd).toBeCloseTo(0.000013, 12);
    expect(JSON.stringify(decisions.list({}))).not.toContain(input.state);
    expect(decisions.list({}).records).toHaveLength(3);
  } finally {
    runtime.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await egress.close(); decisions.close(); budgets.close(); usage.close(); rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("binds workspace ownership and ORs caller and live session locality", async () => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const records: import("@mermaide/engine").DecisionLog[] = [];
  let liveLocal = false;
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { records.push(row); }, backend: () => ({ id: "cloud", identity: "cloud", local: false, run: async () => ({ model: "cloud/model", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } }) }) });
  const advise = createDecisionAdvisor(service, { workspaceHash: "bound-workspace", localOnly: () => liveLocal });
  const request = { point: "task_role" as const, state: "Task", questions: { role: { type: "choice" as const, instructions: "Choose role", criteria: { frontend: null, backend: null } } } };
  const context = { sessionId: "session", turnId: "turn", messageId: "current-prompt", signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } };
  try {
    expect(await advise(request, context)).toMatchObject({ acted: true, effective: { role: "frontend" } });
    expect(await advise(request, { ...context, localOnly: true })).toMatchObject({ acted: false, reason: "local_only", effective: { role: "backend" } });
    liveLocal = true;
    expect(await advise(request, { ...context, localOnly: false })).toMatchObject({ acted: false, reason: "local_only", effective: { role: "backend" } });
    expect(records.map(row => [row.workspaceHash, row.messageId])).toEqual([["bound-workspace", "current-prompt"], ["bound-workspace", "current-prompt"], ["bound-workspace", "current-prompt"]]);
  } finally { service.close(); }
});

it("discards cloud advice when the live source becomes local during the call", async () => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  let liveLocal = false, calls = 0;
  const records: import("@mermaide/engine").DecisionLog[] = [];
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { records.push(row); }, backend: () => ({ id: "cloud", identity: "cloud", local: false, run: async () => { calls++; liveLocal = true; return { model: "cloud/model", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } }; } }) });
  try {
    const advise = createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => liveLocal });
    expect(await advise({ point: "task_role", state: "Task", questions: { role: { type: "choice", instructions: "Choose role", criteria: { frontend: null, backend: null } } } }, { sessionId: "session", turnId: "turn", messageId: null, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } })).toMatchObject({ acted: false, reason: "local_only", effective: { role: "backend" } });
    expect(calls).toBe(1);
    expect(records).toMatchObject([{ acted: false, reason: "local_only", effective: { role: "backend" } }]);
    expect(records).toHaveLength(1);
  } finally { service.close(); }
});

it("publishes one live rejection projection after durable consumer rejection", async () => {
  const { Catalog } = await import("@mermaide/catalog");
  const { openDecisionStore } = await import("@mermaide/telemetry");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decision-rejection-live-"));
  const store = openDecisionStore(join(dir, "telemetry.db"), { workspaceHash: "workspace" });
  store.configure({ point: "task_role", mode: "on", expectedRevision: 0 });
  const records: import("@mermaide/engine").DecisionLog[] = [];
  let application: import("@mermaide/engine").DecisionApplication | undefined;
  const catalog = new Catalog({ bundled: { version: 1, providers: { fixture: { local: true } }, models: { "fixture/model": {} } } });
  const service = createDecisionRuntime({ store, catalog: () => catalog, chain: () => ["fixture/model"], localOnly: () => false, redact: text => text, onRecorded: row => { records.push(row); }, factory: { client: async () => ({ ok: true, value: { async *stream(_request, _signal, beforeDispatch) { beforeDispatch?.(); yield { type: "text-delta", text: '{"answers":{"q0":{"selected":"0","probabilities":{"0":1,"1":0}}}}' }; yield { type: "finish", reason: "stop" }; } } }) } });
  try {
    const advise = createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => false });
    const result = await advise({ point: "task_role", state: "Task", questions: { role: { type: "choice", instructions: "Choose role", criteria: { frontend: null, backend: null } } } }, { sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: null, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] }, capture: value => { application = value; } });
    expect(result.acted).toBe(true);
    expect(application).toBeDefined();
    application!.reject("cancelled"); application!.reject("cancelled");
    expect(application!.current()).toBe("cancelled");
    expect(records.map(row => row.acted)).toEqual([true, false]);
    expect(records[1]).toMatchObject({ id: result.id, effective: { role: "backend" }, reason: "cancelled" });
    expect(store.get(result.id!)?.acted).toBe(false);
  } finally { service.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("rejects retained cloud loop advice after async reminders change live locality", async () => {
  const { DecisionService, noHooks } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const { call, harness, ScriptedModel, stop, text, tool, toolCalls } = await import("../../engine/test/support/scripted.ts");
  let liveLocal = false, predicted = false;
  const rejected: string[] = [];
  const service = new DecisionService({ settings: point => ({ mode: point === "loop_suspect" ? "on" : "off" }), redact: text => text, record: () => {}, reject: (_id, reason) => { rejected.push(reason); }, backend: () => ({ id: "cloud", identity: "cloud", local: false, run: async () => { predicted = true; return { model: "cloud/model", response: { answers: { suspect: { type: "noul", noul: 0.99 } } } }; } }) });
  const h = harness({ model: new ScriptedModel([[call("read", "read"), toolCalls], [text("Done"), stop]]), tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "ok" }) })], decisions: createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => liveLocal }), hooks: { ...noHooks, reminders: async () => { await Promise.resolve(); if (predicted) liveLocal = true; return []; } } });
  try {
    h.engine.turns.submit(h.sessionId, { prompt: "Inspect" }); await h.engine.turns.whenIdle();
    expect(predicted).toBe(true); expect(liveLocal).toBe(true);
    expect(JSON.stringify(h.store.history(h.sessionId))).not.toContain("Advisory loop warning");
    expect(rejected).toEqual(["local_only"]);
  } finally { await h.engine.close(); service.close(); h.db.close(); }
});

it("checks retained binder locality without recursing through caller currency predicates", async () => {
  const { DecisionService } = await import("@mermaide/engine");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  let liveLocal = false;
  const handles: import("@mermaide/engine").DecisionApplication[] = [];
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "local", identity: "local", local: true, run: async () => ({ model: "local/model", response: { answers: { suspect: { type: "noul", noul: 0.99 } } } }) }) });
  const advise = createDecisionAdvisor(service, { workspaceHash: "workspace", localOnly: () => liveLocal });
  try {
    for (const localOnly of [false, true]) {
      await advise({ point: "loop_suspect", state: { signatures: ["one"] }, questions: { suspect: { type: "yesno", instructions: "Loop?" } } }, { sessionId: "session", turnId: "turn", messageId: null, signal: new AbortController().signal, localOnly, fallback: { suspect: false }, eligible: { suspect: [false, true] }, isCurrent: () => handles.every(handle => handle.current() === null), capture: handle => handles.push(handle) });
    }
    expect(handles).toHaveLength(2); expect(handles.map(handle => handle.current())).toEqual([null, null]);
    liveLocal = true; expect(handles.map(handle => handle.current())).toEqual(["local_only", null]);
  } finally { service.close(); }
});

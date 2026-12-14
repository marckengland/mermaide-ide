import { rmSync } from "node:fs";
import { BuiltinDecisionBackend, DecisionService, noHooks, type ToolHooks, type DecisionAdvisor, type DecisionLog, type DecisionBackend } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, expect, it } from "vitest";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel, text, stop, untilAborted } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const reply = (steer = 0.95) => ({ model: "fixture", response: { answers: { mode: { type: "choice", probabilities: { steer, queue: 1 - steer } } } } });

async function setup(options: { sourceModel?: ScriptedModel; hooks?: ToolHooks; prompt?: string; redact?: (value: string) => string; mode?: "off" | "shadow" | "on"; run?: DecisionBackend["run"]; backend?: DecisionBackend; storage?: boolean; rejectFails?: boolean; queueLimit?: number; localOnly?: boolean; remoteBackend?: boolean; afterAdvice?: () => Promise<void> } = {}) {
  const model = options.sourceModel ?? new ScriptedModel([async function* (_request, signal) { yield text("Working"); await untilAborted(signal); yield stop; }]);
  const h = harness({ model, ...(options.hooks ? { hooks: options.hooks } : {}), ...(options.queueLimit ? { limits: { maxQueuedTurnsPerSession: options.queueLimit } } : {}) }), token = "a".repeat(43), rows: DecisionLog[] = [], rejected: string[] = [];
  let mode = options.mode ?? "on", revision = 0, localOnly = options.localOnly ?? false;
  const redact = options.redact ?? ((value: string) => value.replaceAll("private-token", "[redacted]"));
  const service = new DecisionService({ settings: () => ({ mode, revision, timeoutMs: 20 }), redact, record: row => { if (options.storage === false) throw new Error("offline"); rows.push(row); }, reject: (id) => { if (options.rejectFails) throw new Error("receipt offline"); rejected.push(id); }, backend: () => options.backend ?? ({ id: "builtin", identity: "fixture", local: !options.remoteBackend, run: options.run ?? (async () => reply()) }) });
  const advisor: DecisionAdvisor = async (request, context) => { const result = await service.decide(request, { ...context, workspaceHash: "0".repeat(32), localOnly: context.localOnly ?? false }); await options.afterAdvice?.(); return result; };
  const { service: catalog, egress, dir } = testCatalog(), telemetry = openTelemetryStore(":memory:"), secrets = new Keychain({ backend: memoryBackend() });
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, decisionAdvisor: advisor, redactDecisionText: redact, autoSendLocalOnly: () => localOnly, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-18T00:00:00.000Z" } });
  cleanups.push(async () => { await app.close(); service.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const submitted = h.engine.turns.submit(h.sessionId, { prompt: options.prompt ?? "Work on release" });
  if (!submitted.ok) throw new Error(submitted.error.message);
  const turnId = submitted.value.id;
  const port = await listenLoopback(app, 0);
  const send = (input: Record<string, unknown> = {}, authenticated = true) => app.inject({ method: "POST", url: `/v1/sessions/${h.sessionId}/auto`, headers: { host: `127.0.0.1:${port}`, ...(authenticated ? { authorization: `Bearer ${token}` } : {}) }, payload: { expectedTurnId: turnId, input: { prompt: "Mention private-token", operationKey: "auto-test", ...input } } });
  return { ...h, app, send, rows, rejected, turnId, changeLocalOnly() { localOnly = true; }, changeMode(value: typeof mode) { mode = value; revision++; } };
}

it("authenticates Auto and submits one steering message to the same turn on duplicate delivery", async () => {
  let state: unknown;
  const h = await setup({ run: async request => { state = request.state; return reply(); } });
  expect((await h.send({}, false)).statusCode).toBe(401);
  const [first, duplicate] = await Promise.all([h.send(), h.send()]);
  expect(first.statusCode).toBe(201);
  expect(first.json()).toMatchObject({ kind: "steered", steer: { sessionId: h.sessionId, turnId: h.turnId, text: "Mention private-token" } });
  expect(duplicate.json()).toEqual(first.json());
  const turns = h.engine.turns.list(h.sessionId);
  expect(turns).toMatchObject({ ok: true, value: [{ id: h.turnId, steers: [{ text: "Mention private-token" }] }] });
  expect(turns.ok && turns.value[0]?.steers).toHaveLength(1);
  expect(h.rows).toHaveLength(1);
  h.changeMode("off");
  expect((await h.send()).json()).toEqual(first.json());
  expect(h.rows).toHaveLength(1);
  expect(h.rows[0]).toMatchObject({ point: "steer_or_queue", sessionId: h.sessionId, turnId: h.turnId, messageId: null, acted: true });
  expect(JSON.stringify(h.rows)).not.toContain("private-token");
  expect(JSON.stringify(state)).not.toContain("private-token");
  expect(JSON.stringify(state)).toContain("[redacted]");
  expect(JSON.stringify(state).length).toBeLessThan(8000);
  expect((await h.send({ prompt: "different" })).statusCode).toBe(409);
});

it.each(["off", "shadow", "low", "queue", "error", "timeout", "storage"] as const)("queues Auto when %s retains the deterministic fallback", async reason => {
  const h = await setup({ ...(reason === "off" || reason === "shadow" ? { mode: reason } : {}), ...(reason === "low" ? { run: async () => reply(0.6) } : {}), ...(reason === "queue" ? { run: async () => reply(0.05) } : {}), ...(reason === "error" ? { run: async () => { throw new Error("offline"); } } : {}), ...(reason === "timeout" ? { run: async () => new Promise(() => {}) } : {}), ...(reason === "storage" ? { storage: false } : {}) });
  const sent = await h.send();
  expect(sent.statusCode).toBe(201);
  expect(sent.json()).toMatchObject({ kind: "queued", turn: { sessionId: h.sessionId, prompt: "Mention private-token" } });
  const turns = h.engine.turns.list(h.sessionId);
  expect(turns.ok && turns.value).toHaveLength(2);
  expect(turns.ok && turns.value[0]?.steers).toEqual([]);
  expect((await h.send()).json()).toEqual(sent.json());
});

it("queues admitted attachments without invoking advice and preserves their provenance", async () => {
  const h = await setup({ run: async () => { throw new Error("Attachments must not use advice"); } });
  const sent = await h.send({ references: [{ type: "reference", kind: "file", source: "src/a.ts", label: "#File a.ts", text: "const a = 1" }] });
  expect(sent.statusCode).toBe(201);
  expect(sent.json()).toMatchObject({ kind: "queued", turn: { references: [{ source: "src/a.ts", label: "#File a.ts" }] } });
  expect(h.rows).toEqual([]);
});

it("cancels advice when its source turn stops and queues instead of steering a replacement", async () => {
  let entered!: () => void, finish!: () => void, observed: AbortSignal | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { finish = resolve; });
  const h = await setup({ run: async (_request, context) => { observed = context.signal; entered(); await held; context.beforeDispatch?.(); return reply(); } });
  const pending = h.send(); await started;
  h.engine.turns.interruptExternalTurn(h.turnId, "Source ended");
  const replacement = h.engine.turns.submit(h.sessionId, { prompt: "Replacement task" });
  expect(replacement.ok).toBe(true);
  finish();
  const sent = await pending;
  expect(observed?.aborted).toBe(true);
  expect(sent.statusCode).toBe(201);
  expect(sent.json()).toMatchObject({ kind: "queued", turn: { sessionId: h.sessionId } });
  expect(h.engine.turns.get(h.turnId)).toMatchObject({ ok: true, value: { steers: [] } });
  expect(h.rows[0]?.acted).toBe(false);
});


it("rechecks a retained point handle and reconciles discarded effective advice", async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { finish = resolve; });
  const h = await setup({ afterAdvice: async () => { entered(); await held; } });
  const pending = h.send(); await started; h.changeMode("off"); finish();
  expect((await pending).json()).toMatchObject({ kind: "queued" });
  expect(h.rows[0]?.acted).toBe(true);
  expect(h.rejected).toEqual([h.rows[0]?.id]);
  expect(h.engine.turns.get(h.turnId)).toMatchObject({ ok: true, value: { steers: [] } });
});

it("does not submit when a discarded effective answer cannot be reconciled", async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { finish = resolve; });
  const h = await setup({ rejectFails: true, afterAdvice: async () => { entered(); await held; } });
  const pending = h.send(); await started; h.changeMode("off"); finish();
  expect((await pending).statusCode).toBe(500);
  expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [{ steers: [] }] });
  const turns = h.engine.turns.list(h.sessionId); expect(turns.ok && turns.value).toHaveLength(1);
});

it("rejects effective queue advice if existing submission admission refuses the turn", async () => {
  const h = await setup({ queueLimit: 1, run: async () => reply(0.05) });
  expect((await h.send()).statusCode).toBe(429);
  expect(h.rows[0]?.acted).toBe(true);
  expect(h.rejected).toEqual([h.rows[0]?.id]);
});

it.each(["session", "point", "privacy"] as const)("checks live %s ownership after provider preparation before dispatch", async change => {
  let entered!: () => void, finish!: () => void, dispatched = 0;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { finish = resolve; });
  const backend = new BuiltinDecisionBackend({ identity: "fixture", local: true, open: async () => ({ model: () => "fixture", client: { async *stream(_request, signal, beforeDispatch) { entered(); await held; signal.throwIfAborted(); beforeDispatch?.(); dispatched++; yield text('{"answers":{"q0":{"selected":"1","probabilities":{"0":0.01,"1":0.99}}}}'); yield stop; } } }) });
  const h = await setup({ backend });
  const pending = h.send(); await started;
  if (change === "session") expect(h.engine.updateSession(h.sessionId, { agent: "plan" }).ok).toBe(true);
  else if (change === "point") h.changeMode("off");
  else h.changeLocalOnly();
  finish();
  expect((await pending).json()).toMatchObject({ kind: "queued" });
  expect(dispatched).toBe(0);
  expect(h.rows[0]).toMatchObject({ acted: false, reason: change === "privacy" ? "local_only" : "cancelled" });
});

it("queues an already stale expected turn without asking the advisor", async () => {
  const h = await setup();
  const sent = await h.app.inject({ method: "POST", url: `/v1/sessions/${h.sessionId}/auto`, headers: { host: `127.0.0.1:${(h.app.server.address() as { port: number }).port}`, authorization: `Bearer ${"a".repeat(43)}` }, payload: { expectedTurnId: null, input: { prompt: "Another task", operationKey: "stale-test" } } });
  expect(sent.statusCode).toBe(201);
  expect(sent.json()).toMatchObject({ kind: "queued" });
  expect(h.rows).toEqual([]);
});


it("keeps an initially local source away from a remote decision backend", async () => {
  let calls = 0;
  const h = await setup({ localOnly: true, remoteBackend: true, run: async () => { calls++; return reply(); } });
  expect((await h.send()).json()).toMatchObject({ kind: "queued" });
  expect(calls).toBe(0);
  expect(h.rows[0]).toMatchObject({ acted: false, reason: "local_only" });
});

it("reconciles a retained answer when source privacy becomes local-only", async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { finish = resolve; });
  const h = await setup({ afterAdvice: async () => { entered(); await held; } });
  const pending = h.send(); await started; h.changeLocalOnly(); finish();
  expect((await pending).json()).toMatchObject({ kind: "queued" });
  expect(h.rejected).toEqual([h.rows[0]?.id]);
  expect(h.engine.turns.get(h.turnId)).toMatchObject({ ok: true, value: { steers: [] } });
});


it("cancels Auto immediately when a stopped source model ignores its abort signal", async () => {
  let entered!: () => void, releaseSource!: () => void, observed: AbortSignal | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { releaseSource = resolve; });
  const sourceModel = new ScriptedModel([async function* () { yield text("Working"); await held; yield stop; }]);
  const h = await setup({ sourceModel, run: async (_request, context) => { observed = context.signal; entered(); await untilAborted(context.signal); return reply(); } });
  try {
    const pending = h.send(); await started;
    expect(h.engine.turns.abort(h.turnId).ok).toBe(true);
    expect(observed?.aborted).toBe(true);
    expect((await pending).json()).toMatchObject({ kind: "queued" });
    expect(h.engine.turns.get(h.turnId)).toMatchObject({ ok: true, value: { steers: [] } });
  } finally { releaseSource(); }
});


it("cancels inference and leaves no submitted message after its HTTP caller disconnects", async () => {
  let entered!: () => void, observed: AbortSignal | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = await setup({ run: async (_request, context) => { observed = context.signal; entered(); await untilAborted(context.signal); return reply(); } });
  const port = (h.app.server.address() as { port: number }).port, request = new AbortController();
  const pending = fetch(`http://127.0.0.1:${port}/v1/sessions/${h.sessionId}/auto`, { method: "POST", headers: { authorization: `Bearer ${"a".repeat(43)}`, "content-type": "application/json" }, body: JSON.stringify({ expectedTurnId: h.turnId, input: { prompt: "Disconnected update", operationKey: "disconnect-test" } }), signal: request.signal }).catch(() => null);
  await started; request.abort(); await pending;
  await expect.poll(() => observed?.aborted).toBe(true);
  const turns = h.engine.turns.list(h.sessionId);
  expect(turns.ok && turns.value).toHaveLength(1);
  expect(turns.ok && turns.value[0]?.steers).toEqual([]);
});

it("cancels pending Auto inference during Core server shutdown", async () => {
  let entered!: () => void, observed: AbortSignal | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = await setup({ run: async (_request, context) => { observed = context.signal; entered(); await untilAborted(context.signal); return reply(); } });
  const pending = h.send(); await started;
  await h.app.close();
  expect(observed?.aborted).toBe(true);
  expect((await pending).statusCode).toBe(503);
  const turns = h.engine.turns.list(h.sessionId);
  expect(turns.ok && turns.value).toHaveLength(1);
  expect(turns.ok && turns.value[0]?.steers).toEqual([]);
});

it("queues a fresh draft before a submit hook with unknown applicability", async () => {
  const submitted: string[] = [];
  const h = await setup({ hooks: { ...noHooks, userPromptSubmit: async ({ prompt }) => {
    submitted.push(prompt);
    return { decision: "block", reason: "Approved replacement", cause: { hooks: ["fixture"], depth: 1 } };
  } } });
  const sent = await h.send({ prompt: "Withheld draft" });
  expect(sent.json()).toMatchObject({ kind: "queued" });
  expect(h.rows).toHaveLength(0);
  expect(submitted).toEqual(["Work on release"]);
});

it("rechecks newly applicable submit hooks before sending an Auto draft to a provider", async () => {
  const opened = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let requiresHook = false, dispatched = 0;
  const backend = new BuiltinDecisionBackend({ identity: "fixture", local: true, open: async () => {
    opened.resolve(); await resume.promise;
    return { model: () => "fixture", client: { async *stream(_request, _signal, beforeDispatch) {
      beforeDispatch?.(); dispatched++; yield text('{"answers":{"q0":{"selected":"1","probabilities":{"0":0,"1":1}}}}'); yield stop;
    } } };
  } });
  const h = await setup({ backend, hooks: { ...noHooks, userPromptSubmit: async () => ({ decision: "continue" }), requiresPromptAdmission: () => requiresHook } });
  const pending = h.send(); await opened.promise; requiresHook = true; resume.resolve();
  expect((await pending).json()).toMatchObject({ kind: "queued" });
  expect(dispatched).toBe(0);
});

it("classifies redacted draft and admitted running excerpts after the blocking hook is removed", async () => {
  const canary = 'fixture-left"\nfixture-right', states: unknown[] = [];
  let requiresHook = true;
  const h = await setup({ prompt: "Private original", redact: value => value.replaceAll(canary, "[redacted]"),
    hooks: { ...noHooks, requiresPromptAdmission: () => requiresHook,
      userPromptSubmit: async () => ({ decision: "block", reason: "Approved replacement".padEnd(840, "x") + canary + "tail", cause: { hooks: ["fixture"], depth: 1 } }) },
    run: async request => { states.push(request.state); return reply(); },
  });
  await expect.poll(() => h.store.admittedPrompt(h.turnId)).toContain("Approved replacement");
  requiresHook = false;
  expect((await h.send({ prompt: "Explicit draft".padEnd(3992, "x") + canary })).json()).toMatchObject({ kind: "steered" });
  expect(states).toHaveLength(1);
  expect(states[0]).toContain("Approved replacement"); expect(states[0]).toContain("Explicit draft");
  expect(states[0]).not.toMatch(/Private original|fixture-l|fixture-right/);
});

it("queues and reconciles an accepted steer if a draft gains a submit hook before application", async () => {
  let requiresHook = false;
  const h = await setup({ hooks: { ...noHooks, requiresPromptAdmission: () => requiresHook, userPromptSubmit: async () => ({ decision: "continue" }) }, afterAdvice: async () => { requiresHook = true; } });
  expect((await h.send()).json()).toMatchObject({ kind: "queued" });
  expect(h.rows[0]?.acted).toBe(true);
  expect(h.rejected).toEqual([h.rows[0]!.id]);
});

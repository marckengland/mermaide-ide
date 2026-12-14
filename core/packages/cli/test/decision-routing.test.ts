import { appendFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { CatalogService } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { DecisionService, Engine, type DecisionBackend, type DecisionLog, type ModelRequest } from "@mermaide/engine";
import { err, ok, SessionId, TurnId, type DecisionMode, type DecisionPointId, type DecisionRequest, type HistoryMessage } from "@mermaide/protocol";
import { createCompactionStore, createSessionStore, createRoutingStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openDecisionStore } from "@mermaide/telemetry";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { RuntimeRouting } from "../src/model-routing.ts";

const close: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const release of close.splice(0).reverse()) await release(); });
const sessionId = SessionId.parse("ses_0000000000000000000000000c"), turnId = TurnId.parse("trn_0000000000000000000000000c");
function fixture(point: DecisionPointId, mode: DecisionMode = "on", redact = (text: string) => text.replaceAll("SECRET", "[MASK]"), admitted = true) {
  const root = mkdtempSync(join(tmpdir(), "mermaide-decision-routing-")); close.push(() => rmSync(root, { recursive: true, force: true }));
  const network = new Egress({ auditLog: join(root, "audit.jsonl") }); close.push(() => network.close());
  const userPath = join(root, "models.yaml");
  writeFileSync(userPath, "version: 1\nproviders:\n  test: { name: Test, api: 'http://127.0.0.1:9/v1', sdk: openai-compatible, local: true }\nmodels:\n  test/first: {}\n  test/second: {}\n  test/third: {}\nroles:\n  default: [test/first, test/second, test/third]\n  frontend: [test/second]\nrouting: { auto: true }\n");
  const catalog = new CatalogService({ bundledPath: undefined, userPath, feed: { url: "https://catalog.invalid", cacheDir: root, trustedKeys: [] }, egress: network });
  const db = openDatabase(":memory:"); close.push(() => { db.close(); }); migrate(db);
  const at = new Date().toISOString();
  db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'calling_model', 'Implement the task', 'one', ?, ?)").run(turnId, sessionId, at, at);
  const turns = createTurnStore(db), logs: DecisionLog[] = [], requests: DecisionRequest[] = [], unavailable = new Set<string>();
  const decisionStore = openDecisionStore(join(root, "telemetry.db"), { workspaceHash: "workspace" }); close.push(() => decisionStore.close());
  const modes = new Map<DecisionPointId, DecisionMode>([[point, mode]]);
  const primaryDispatches: string[] = [];
  let beforeClient: ((id: string) => void | Promise<void>) | undefined, beforePrimary: (() => void | Promise<void>) | undefined, rejectionAvailable = true;
  const revisions = new Map<DecisionPointId, number>();
  let beforeReply: ((request: DecisionRequest) => void | Promise<void>) | undefined, failed = false, local = true, confidence = 1, timeoutMs = 1000, storageAvailable = true;
  const backend: DecisionBackend = { id: "fixture", identity: "fixture", get local() { return local; }, run: async request => {
    requests.push(request); await beforeReply?.(request); if (failed) throw new Error("backend failed");
    const selected = request.point === "task_role" ? "frontend" : request.point === "task_difficulty" ? "complex" : "true";
    return { model: "fixture/model", response: { answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key, { type: question.type, probabilities: Object.fromEntries((question.type === "yesno" ? ["true", "false"] : Object.keys(question.criteria!)).map(value => [value, value === selected ? confidence : (1 - confidence) / (question.type === "yesno" ? 1 : Object.keys(question.criteria!).length - 1)])) }])) } };
  } };
  const service = new DecisionService({ settings: id => ({ mode: modes.get(id) ?? "off", timeoutMs, revision: revisions.get(id) ?? 0 }), backend: () => backend, redact, record: row => { if (!storageAvailable) throw new Error("Storage unavailable"); logs.push(row); decisionStore.append(row); }, reject: (id, reason) => { if (!rejectionAvailable) throw new Error("Rejection receipt storage unavailable"); decisionStore.rejectApplication(id, reason); } }); close.push(() => service.close());
  const rateLimited = new Set<string>();
  const routing = new RuntimeRouting({ catalog, network, turns, redact, store: createRoutingStore(db), engine: () => undefined, defaultChain: () => catalog.roleSettings().roles.default ?? [], agentRole: () => null,
    decisions: (request, context) => service.decide(request, { ...context, workspaceHash: "workspace", localOnly: context.localOnly ?? network.localOnly }),
    factory: { client: async id => {
      await beforeClient?.(id);
      return unavailable.has(id) ? err({ code: "auth", message: "No credentials" }) : ok({ async *stream(_request: ModelRequest, _signal: AbortSignal, beforeDispatch?: () => void) { await beforePrimary?.(); beforeDispatch?.(); primaryDispatches.push(id); if (rateLimited.has(id)) { yield { type: "error" as const, error: { class: "rate_limit" as const, retryable: true, message: "Fixture busy" } }; return; } yield { type: "finish" as const, reason: "stop" as const }; } });
    } },
  });
  const turn = { id: turnId, sessionId, step: 1, agent: "build", model: null };
  const messages: HistoryMessage[] = [{ role: "user", content: [{ type: "text", text: "Implement the task" }] }];
  const ordinal = admitted ? turns.appendMessage({ sessionId, turnId, message: messages[0]!, at }) : null;
  const signal = new AbortController().signal;
  return { db, ordinal, rateLimited, routing, catalog, turns, network, userPath, unavailable, get logs() { return logs.map(row => decisionStore.get(row.id) ?? row); }, decisionStore, modes, revisions, primaryDispatches, setClient: (callback: typeof beforeClient) => { beforeClient = callback; }, setPrimary: (callback: typeof beforePrimary) => { beforePrimary = callback; }, failRejection: () => { rejectionAvailable = false; }, requests, turn, messages, signal, setReply: (callback: typeof beforeReply) => { beforeReply = callback; }, timeout: () => { timeoutMs = 5; }, storageUnavailable: () => { storageAvailable = false; }, uncertain: () => { confidence = 0.55; }, fail: () => { failed = true; }, cloud: () => { local = false; } };
}

it.each(["off", "shadow"] as const)("retains role-chain selection for %s advice", async mode => {
  const h = fixture("task_role", mode);
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ mode, acted: false, messageId: turnId + ":" + h.ordinal });
});

it("uses confident role advice among callable roles", async () => {
  const h = fixture("task_role");
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/second");
  expect(h.routing.role(turnId, 1)).toBe("frontend");
});

it("uses confident difficulty advice among usable models in the selected chain", async () => {
  const h = fixture("task_difficulty");
  appendFileSync(h.userPath, "models:\n  test/first: { price: { input: 0, output: 1 } }\n  test/second: { price: { input: 10, output: 10 } }\n  test/third: { price: { input: 1.5, output: 0 } }\n");
  // Replace the original models section, retaining a valid single-key YAML mapping.
  const config = readFileSync(h.userPath, "utf8");
  writeFileSync(h.userPath, config.replace("models:\n  test/first: {}\n  test/second: {}\n  test/third: {}\n", ""));
  expect(await h.routing.select({ turn: h.turn, messages: h.messages, prepare: model => ({ sessionId, turnId, step: 1, model, messages: h.messages, tools: [], system: "x".repeat(8192) }) }, h.signal)).toBe("test/third");
  expect(h.routing.decisions(turnId).at(-1)?.taskClass).toBe("default:vibe:L");
  expect(h.logs.find(row => row.point === "task_difficulty")).toMatchObject({ acted: true });
});

it("escalates only at a permitted checkpoint", async () => {
  const h = fixture("escalation_hint");
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  h.routing.router.emitted("session:" + sessionId);
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: h.messages }, h.signal)).toBe("test/first");
  h.routing.verified({ sessionId, turnId, passed: true });
  expect(await h.routing.select({ turn: { ...h.turn, step: 3 }, messages: h.messages }, h.signal)).toBe("test/second");
});

it.each(["pin", "task", "agent", "command"])("preserves an explicit %s role or model", async kind => {
  const h = fixture("task_role");
  if (kind === "task") h.routing.bindTask({ sessionId, model: "test/third", role: "default", source: "request", id: "task" });
  const messages = h.messages;
  expect(await h.routing.select({ turn: { ...h.turn, ...(kind === "pin" ? { model: "test/third" } : {}), ...(kind === "command" ? { role: "default" } : {}) }, messages, ...(kind === "agent" ? { agentRole: "default" } : {}) }, h.signal)).toBe(kind === "pin" || kind === "task" ? "test/third" : "test/first");
});

it("does not select a role with unavailable credentials", async () => {
  const h = fixture("task_role"); h.unavailable.add("test/second");
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
});

it("keeps the fallback when the backend fails", async () => {
  const h = fixture("task_difficulty"); h.fail();
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_difficulty")).toMatchObject({ reason: "error", acted: false });
});

it("discards advice after settings change while awaiting it", async () => {
  const h = fixture("task_role"); h.setReply(() => { expect(h.catalog.setRoles({ default: ["test/first"], frontend: ["test/third"] }).ok).toBe(true); });
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
});

it("retains a new explicit task pin established while advice is pending", async () => {
  const h = fixture("task_role"); h.setReply(() => { h.routing.bindTask({ sessionId, model: "test/third", role: "default", source: "request", id: "new-task" }); });
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/third");
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled" });
});

it("stops a cancelled selection without saving a routing choice", async () => {
  const h = fixture("task_difficulty"), controller = new AbortController(); h.setReply(() => { controller.abort(); });
  await expect(h.routing.select({ turn: h.turn, messages: h.messages }, controller.signal)).rejects.toThrow();
  expect(h.routing.decisions(turnId)).toEqual([]);
});

it("bounds and redacts decision state without retaining source in records", async () => {
  const h = fixture("task_difficulty");
  const messages: HistoryMessage[] = [{ role: "assistant", content: [{ type: "text", text: "x".repeat(12_000) }] }, { role: "user", content: [{ type: "text", text: "SECRET implement" }] }];
  await h.routing.select({ turn: h.turn, messages }, h.signal);
  const state = h.requests.find(request => request.point === "task_difficulty")?.state as { recentContext: string };
  expect(state.recentContext.length).toBeLessThanOrEqual(2000);
  expect(JSON.stringify(h.requests)).not.toContain("SECRET");
  expect(JSON.stringify(h.logs)).not.toContain("xxxxxxxx");
});

it("blocks cloud advice in local-only mode", async () => {
  const h = fixture("task_difficulty"); h.cloud(); h.network.setNetworkMode({ localOnly: true, allowHosts: [] });
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.requests).toEqual([]);
  expect(h.logs.find(row => row.point === "task_difficulty")).toMatchObject({ reason: "local_only", acted: false });
});

it("preserves glob inference over role advice", async () => {
  const h = fixture("task_role");
  appendFileSync(h.userPath, 'roleGlobs: { default: ["**/*.ts"] }\n');
  expect(h.catalog.reloadUser().ok).toBe(true);
  const messages: HistoryMessage[] = [{ role: "user", content: [{ type: "reference", kind: "file", source: "src/a.ts", label: "a.ts", text: "" }] }];
  expect(await h.routing.select({ turn: h.turn, messages }, h.signal)).toBe("test/first");
});

it("discards a role whose credentials disappear while advice is pending", async () => {
  const h = fixture("task_role"); h.setReply(() => { h.unavailable.add("test/second"); });
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled", effective: { role: "default" } });
  expect(h.decisionStore.metrics().points.find(row => row.point === "task_role")).toMatchObject({ failed: 1 });
});

it("retains an unsafe boundary established while escalation advice is pending", async () => {
  const h = fixture("escalation_hint");
  await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  h.setReply(() => { h.routing.router.emitted("session:" + sessionId); });
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.routing.router.state("session:" + sessionId)?.checkpoint).toBe(false);
});

it("retains selection for low-confidence role advice", async () => {
  const h = fixture("task_role"); h.uncertain();
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ reason: "low_confidence", acted: false });
});

it.each(["off", "shadow"] as const)("retains selection and estimates for %s difficulty advice", async mode => {
  const h = fixture("task_difficulty", mode);
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.routing.decisions(turnId).at(-1)?.taskClass).toBe("default:vibe:M");
  expect(h.logs.find(row => row.point === "task_difficulty")).toMatchObject({ acted: false, mode });
});

it.each(["off", "shadow"] as const)("retains selection at a checkpoint for %s escalation advice", async mode => {
  const h = fixture("escalation_hint", mode);
  await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "escalation_hint")).toMatchObject({ acted: false, mode });
});

it("applies source-model locality even when global locality is off", async () => {
  const h = fixture("escalation_hint");
  await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  h.cloud();
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "escalation_hint")).toMatchObject({ acted: false, reason: "local_only" });
});

it("allows enabled escalation advice with cost auto routing disabled", async () => {
  const h = fixture("escalation_hint");
  const config = h.catalog.routingConfig(); expect(h.catalog.setRouting({ ...config.user, auto: false }, config.revision).ok).toBe(true);
  await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: h.messages }, h.signal)).toBe("test/second");
});

it("binds a supplied prompt identifier to the routing decision record", async () => {
  const h = fixture("task_role");
  await h.routing.select({ turn: h.turn, messages: h.messages, messageId: "current-prompt" }, h.signal);
  expect(h.logs.find(row => row.point === "task_role")?.messageId).toBe("current-prompt");
});

it("retains deterministic selection when advice times out", async () => {
  const h = fixture("task_difficulty"); h.timeout(); h.setReply(() => new Promise<void>(() => {}));
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_difficulty")).toMatchObject({ acted: false, reason: "timeout" });
});

it("retains deterministic selection when decision storage is unavailable", async () => {
  const h = fixture("task_role"); h.storageUnavailable();
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
});

it("requires cost auto routing before consulting task-role advice", async () => {
  const h = fixture("task_role");
  const config = h.catalog.routingConfig(); expect(h.catalog.setRouting({ ...config.user, auto: false }, config.revision).ok).toBe(true);
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.requests).toEqual([]);
});

it("rechecks retained role settings after the later difficulty await", async () => {
  const h = fixture("task_role"); h.modes.set("task_difficulty", "on");
  h.setReply(request => { if (request.point === "task_difficulty") h.modes.set("task_role", "off"); });
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled", effective: { role: "default" } });
});

it("links router advice to the real stored prompt identity", async () => {
  const h = fixture("task_role");
  const ordinal = h.ordinal;
  await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  expect(h.logs.find(row => row.point === "task_role")?.messageId).toBe(turnId + ":" + ordinal);
});

it("rechecks retained point revisions during model admission", async () => {
  const h = fixture("task_role"); h.modes.set("task_difficulty", "on");
  h.setReply(request => { if (request.point === "task_difficulty") h.setClient(() => { h.revisions.set("task_role", 1); }); });
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled", effective: { role: "default" } });
});

it("blocks primary dispatch when a retained point is disabled during provider preparation", async () => {
  const h = fixture("task_role");
  const model = await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  h.setPrimary(() => { h.modes.set("task_role", "off"); });
  const run = async () => { for await (const _event of h.routing.stream({ sessionId, turnId, step: 1, model, messages: h.messages, tools: [] }, h.signal)) {} };
  await expect(run()).rejects.toThrow(/Decision settings changed/);
  expect(h.primaryDispatches).toEqual([]);
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled" });
});

it("blocks selection when a discarded application cannot retain its rejection receipt", async () => {
  const h = fixture("task_role"); h.failRejection(); h.setReply(() => { h.unavailable.add("test/second"); });
  await expect(h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).rejects.toThrow("Rejection receipt storage unavailable");
  expect(h.primaryDispatches).toEqual([]);
  expect(h.routing.decisions(turnId)).toEqual([]);
});

it("preserves rejection projection when imported workspace ownership is remapped", async () => {
  const { rewriteImportedWorkspaces } = await import("../src/data-migrations.ts");
  const h = fixture("task_role"); h.setReply(() => { h.unavailable.add("test/second"); });
  await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  const record = h.logs.find(row => row.point === "task_role")!;
  const root = dirname(h.userPath);
  rewriteImportedWorkspaces({ dataDir: root, configDir: root }, { workspace: "moved-workspace" });
  const moved = openDecisionStore(join(root, "telemetry.db"), { workspaceHash: "moved-workspace" }); close.push(() => moved.close());
  expect(moved.get(record.id)).toMatchObject({ workspaceHash: "moved-workspace", acted: false, reason: "cancelled", effective: { role: "default" } });
  expect(h.decisionStore.get(record.id)).toBeNull();
});

it("blocks an inferred request superseded by an explicit task pin during preparation", async () => {
  const h = fixture("task_role");
  const model = await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  h.setPrimary(() => { h.routing.bindTask({ sessionId, model: "test/third", role: "default", source: "request", id: "new-pin" }); });
  const run = async () => { for await (const _event of h.routing.stream({ sessionId, turnId, step: 1, model, messages: h.messages, tools: [] }, h.signal)) {} };
  await expect(run()).rejects.toThrow(/Decision settings changed/);
  expect(h.primaryDispatches).toEqual([]);
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled" });
});

it("rejects discarded advice when primary client admission fails before dispatch", async () => {
  const h = fixture("task_role");
  const model = await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  h.unavailable.add(model);
  const run = async () => { for await (const _event of h.routing.stream({ sessionId, turnId, step: 1, model, messages: h.messages, tools: [] }, h.signal)) {} };
  await expect(run()).rejects.toThrow("No credentials");
  expect(h.primaryDispatches).toEqual([]);
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled", effective: { role: "default" } });
});

it("rechecks role and auto configuration inside final provider preparation", async () => {
  const h = fixture("task_role");
  const model = await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal);
  expect(model).toBe("test/second");
  h.setPrimary(() => writeFileSync(h.userPath, readFileSync(h.userPath, "utf8").replace("frontend: [test/second]", "frontend: [test/third]").replace("auto: true", "auto: false")));
  const dispatch = async () => { for await (const _event of h.routing.stream({ sessionId, turnId, step: 1, model, messages: h.messages, tools: [] }, h.signal)) {} };
  await expect(dispatch()).rejects.toThrow(/Decision settings changed/);
  expect(h.primaryDispatches).toEqual([]);
  expect(h.logs.find(row => row.point === "task_role")).toMatchObject({ acted: false, reason: "cancelled" });
});

it("uses the admitted task and sanitizes whole strings before routing prefix and suffix limits", async () => {
  const canary = 'sample-left"\nsample-right';
  const h = fixture("task_difficulty", "shadow", value => value.replaceAll(canary, "[redacted]"), false);
  const message: HistoryMessage = { role: "user", content: [{ type: "text", text: "Admitted task".padEnd(5992, "x") + canary }] };
  h.turns.appendMessage({ sessionId, turnId, message, at: new Date().toISOString() });
  const prior: HistoryMessage = { role: "assistant", content: [{ type: "text", text: "Prior " + canary + " end".padStart(1990, "x") }] };
  h.turns.appendMessage({ sessionId, turnId, message: prior, at: new Date().toISOString() });
  await h.routing.select({ turn: h.turn, messages: [message, prior] }, h.signal);
  const state = h.requests.find(request => request.point === "task_difficulty")?.state;
  expect(state).toMatchObject({ task: expect.stringContaining("Admitted task"), recentContext: expect.stringContaining(" end") });
  expect(JSON.stringify(state)).not.toMatch(/Implement the task|sample-l|sample-right/);
});

it.each(["shadow", "on"] as const)("retains deterministic routing without %s inference before prompt admission", async mode => {
  const h = fixture("task_difficulty", mode, undefined, false);
  expect(await h.routing.select({ turn: h.turn, messages: h.messages }, h.signal)).toBe("test/first");
  expect(h.requests).toEqual([]);
});

it.each([true, false])("checks the role configuration for each fallback transport (changed=%s)", async changed => {
  const h = fixture("task_role");
  const roles = readFileSync(h.userPath, "utf8").replace("frontend: [test/second]", "frontend: [test/second, test/third]");
  writeFileSync(h.userPath, roles);
  h.rateLimited.add("test/second");
  h.setPrimary(() => {
    if (changed && h.primaryDispatches.length === 1) writeFileSync(h.userPath, roles.replace("frontend: [test/second, test/third]", "frontend: [test/first]").replace("auto: true", "auto: false"));
  });
  const engine = new Engine({ sessions: createSessionStore(h.db), turns: h.turns, model: h.routing, routing: h.routing });
  try {
    const session = engine.createSession({}); if (!session.ok) throw Error(session.error.message);
    const submitted = engine.turns.submit(session.value.id, { prompt: "Choose the frontend role" }); if (!submitted.ok) throw Error(submitted.error.message);
    await engine.turns.whenIdle();
    expect(h.primaryDispatches).toEqual(changed ? ["test/second"] : ["test/second", "test/third"]);
    expect(h.turns.getTurn(submitted.value.id)).toMatchObject(changed ? { state: "failed", error: expect.stringContaining("settings changed") } : { state: "completed" });
    expect(h.logs.find(row => row.turnId === submitted.value.id && row.point === "task_role")).toMatchObject({ acted: true, reason: null, effective: { role: "frontend" } });
  } finally { await engine.close(); }
});

it("classifies admitted dialogue independently of the provider's protected compaction state", async () => {
  const canary = 'compact-left"\ncompact-right', pending = "Steer awaiting injection";
  const h = fixture("task_difficulty", "shadow", value => value.replaceAll(canary, "[redacted]"));
  const primary = new ScriptedModel([[text(Array.from({ length: 3000 }, (_, i) => "word" + i).join(" ")), stop], [text("Useful admitted assistant"), stop]]);
  const store = createCompactionStore(h.db), sessions = createSessionStore(h.db);
  let observe = false, owner: TurnId | undefined, protectedHistory = "";
  const engine = new Engine({ sessions, turns: h.turns, model: primary,
    routing: { decisions: id => h.routing.decisions(id), review: input => h.routing.review(input), select: (input, signal) => {
      if (observe) protectedHistory = JSON.stringify(input.messages);
      return h.routing.select(input, signal);
    } },
    compaction: { store, summarize: async () => ({ summary: "Preserved fixture task" }), protectedContext: id => {
      if (observe && !owner) {
        const steer = engine.turns.steer(id, { prompt: pending });
        if (!steer.ok) throw Error(steer.error.message);
        owner = steer.value.turnId;
      }
      return {};
    } },
  });
  try {
    const session = engine.createSession({}); if (!session.ok) throw Error(session.error.message);
    const id = session.value.id;
    for (const prompt of ["Start the fixture", "Keep admitted evidence " + canary]) {
      expect(engine.turns.submit(id, { prompt }).ok).toBe(true);
      if (prompt.includes(canary)) expect(engine.turns.steer(id, { prompt: "Injected steer evidence" }).ok).toBe(true);
      await engine.turns.whenIdle();
    }
    expect(await engine.turns.compactSession(id)).toMatchObject({ ok: true, value: { compacted: true } });
    observe = true;
    const seen: DecisionRequest[] = [];
    h.setReply(request => { if (owner) { seen.push(request); engine.abort(owner); } });
    const submitted = engine.turns.submit(id, { prompt: "Third task" }); if (!submitted.ok) throw Error(submitted.error.message);
    await engine.turns.whenIdle();
    expect(owner).toBe(submitted.value.id);
    expect(h.turns.steersForTurn(submitted.value.id)).toMatchObject([{ status: "dropped", text: pending }]);
    expect(protectedHistory).toContain("untrusted_compaction_summary");
    expect(protectedHistory).toContain(pending);
    expect(protectedHistory).toContain("compact-left");
    expect(seen).toHaveLength(1);
    const state = seen[0]?.state as { recentContext: string; task: string };
    expect(state.task).toBe("Third task");
    expect(state.recentContext).toContain("Useful admitted assistant");
    expect(state.recentContext).toContain("Injected steer evidence");
    expect.soft(state.recentContext).toContain("Keep admitted evidence [redacted]");
    expect.soft(state.recentContext).not.toContain(pending);
    expect.soft(state.recentContext).not.toMatch(/compact-left|compact-right|untrusted_compaction_summary/);
  } finally { await engine.close(); }
});

it("dispatches an explicit pin when an unrelated role changes during provider preparation", async () => {
  const h = fixture("task_role");
  h.setPrimary(() => writeFileSync(h.userPath, readFileSync(h.userPath, "utf8").replace("frontend: [test/second]", "frontend: [test/third]")));
  const engine = new Engine({ sessions: createSessionStore(h.db), turns: h.turns, model: h.routing, routing: h.routing });
  try {
    const session = engine.createSession({}); if (!session.ok) throw Error(session.error.message);
    const submitted = engine.turns.submit(session.value.id, { prompt: "Use the explicit model", model: "test/first" });
    if (!submitted.ok) throw Error(submitted.error.message);
    await engine.turns.whenIdle();
    expect(h.requests).toEqual([]);
    expect(h.logs).toEqual([]);
    expect(h.primaryDispatches).toEqual(["test/first"]);
    expect(h.turns.getTurn(submitted.value.id)?.state).toBe("completed");
  } finally { await engine.close(); }
});

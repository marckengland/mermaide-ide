import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogService } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { ProviderFailure, type ModelClient, type ModelEvent, type ModelRequest } from "@mermaide/engine";
import { ok, SessionId, TurnId } from "@mermaide/protocol";
import { createRoutingStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { RuntimeRouting } from "../src/model-routing.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const sessionId = SessionId.parse("ses_0000000000000000000000000a"), turnId = TurnId.parse("trn_0000000000000000000000000a");
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mermaide-router-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const network = new Egress({ auditLog: join(root, "audit.jsonl") }); cleanups.push(() => network.close());
  const userPath = join(root, "models.yaml");
  writeFileSync(userPath, "version: 1\nproviders:\n  test: { name: Test, api: 'http://127.0.0.1:9/v1', sdk: openai-compatible }\nmodels:\n  test/first: {}\n  test/second: {}\nroles:\n  default: [test/first, test/second]\n");
  const catalog = new CatalogService({ bundledPath: undefined, userPath, feed: { url: "https://catalog.invalid", cacheDir: root, trustedKeys: [] }, egress: network });
  const db = openDatabase(":memory:"); cleanups.push(() => { db.close(); }); migrate(db);
  const at = new Date().toISOString();
  db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'calling_model', 'Implement', 'one', ?, ?)").run(turnId, sessionId, at, at);
  const turns = createTurnStore(db), store = createRoutingStore(db), clients = new Map<string, ModelClient>();
  const calls: string[] = [];
  for (const id of ["test/first", "test/second"]) clients.set(id, { async *stream() { calls.push(id); yield { type: "text-delta", text: "done" }; yield { type: "finish", reason: "stop" }; } });
  const routing = new RuntimeRouting({ catalog, network, turns, store, engine: () => undefined, defaultChain: () => ["test/first", "test/second"], agentRole: () => null, factory: { client: async (id) => ok(clients.get(id)!) } });
  const turn = { id: turnId, sessionId, step: 1, agent: "build", model: null };
  const request: ModelRequest = { sessionId, turnId, step: 1, messages: [], tools: [] };
  return { routing, clients, calls, turn, request, turns, db, catalog, network, root };
}
const drain = async (source: AsyncIterable<ModelEvent>) => { const events: ModelEvent[] = []; for await (const event of source) events.push(event); return events; };

it("blocks an explicitly nonlocal provider in local-only mode even when its host is allowlisted", async () => {
  const h = fixture();
  writeFileSync(join(h.root, "models.yaml"), "version: 1\nproviders:\n  cloud: { name: Cloud, api: 'https://cloud.example/v1', sdk: openai-compatible, local: false }\nmodels:\n  cloud/model: { local: false }\nroles:\n  default: [cloud/model]\n");
  h.catalog.reloadUser();
  expect(h.catalog.catalog.model("cloud/model")).toBeDefined();
  h.network.setNetworkMode({ localOnly: true, allowHosts: ["cloud.example"] });
  h.clients.set("cloud/model", { async *stream() { yield { type: "finish", reason: "stop" }; } });
  await expect(h.routing.select({ turn: { ...h.turn, model: "cloud/model" }, messages: [] }, new AbortController().signal)).rejects.toThrow(/unavailable|local-only/i);
  expect(h.calls).toEqual([]);
});

it("queues a budget-requested cheap role only for the next ordinary turn", async () => {
  const h = fixture(), signal = new AbortController().signal;
  expect(h.catalog.setRoles({ default: ["test/first", "test/second"], cheap: ["test/second"] }).ok).toBe(true);
  expect(await h.routing.select({ turn: h.turn, messages: [] }, signal)).toBe("test/first");
  expect(await h.routing.queueCheaper(sessionId, turnId)).toBeNull();
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: [] }, signal)).toBe("test/first");
  const next = TurnId.parse("trn_0000000000000000000000000b"), at = new Date().toISOString();
  h.db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'calling_model', 'Next', 'two', ?, ?)").run(next, sessionId, at, at);
  expect(await h.routing.select({ turn: { ...h.turn, id: next }, messages: [] }, signal)).toBe("test/second");
  expect(h.routing.role(next, 1)).toBe("cheap");
  expect(await h.routing.select({ turn: { ...h.turn, id: next, step: 2 }, messages: [] }, signal)).toBe("test/second");
});

it("does not let a budget choice bypass a model pin or a task run lock", async () => {
  const h = fixture(), signal = new AbortController().signal;
  expect(h.catalog.setRoles({ default: ["test/first"], cheap: ["test/second"] }).ok).toBe(true);
  await h.routing.select({ turn: { ...h.turn, model: "test/first" }, messages: [] }, signal);
  expect(await h.routing.queueCheaper(sessionId, turnId)).toMatch(/pin/i);
  h.routing.bindTask({ sessionId, model: "test/first", role: "default", source: "role", id: "task" });
  expect(await h.routing.queueCheaper(sessionId, turnId)).toMatch(/task|run/i);
});

it("records a real pre-output fallback and pins its actual destination for subsequent model steps", async () => {
  const h = fixture();
  h.clients.set("test/first", { async *stream() { h.calls.push("test/first"); throw new ProviderFailure({ class: "server", retryable: true, message: "fixture failure" }); } });
  await h.routing.select({ turn: h.turn, messages: [] }, new AbortController().signal);
  await drain(h.routing.stream(h.request, new AbortController().signal));
  expect(h.calls).toEqual(["test/first", "test/second"]);
  expect(h.routing.decisions(turnId).at(-1)).toMatchObject({ model: "test/second", reason: "fallback:server" });
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: [] }, new AbortController().signal)).toBe("test/second");
});

it("never tries another model after output, even when the provider then fails", async () => {
  const h = fixture();
  h.clients.set("test/first", { async *stream() { h.calls.push("test/first"); yield { type: "text-delta", text: "partial" }; throw new ProviderFailure({ class: "network", retryable: true, message: "fixture disconnect" }); } });
  await h.routing.select({ turn: h.turn, messages: [] }, new AbortController().signal);
  await expect(drain(h.routing.stream(h.request, new AbortController().signal))).rejects.toThrow("fixture disconnect");
  expect(h.calls).toEqual(["test/first"]);
});

it("allows a bound task to escalate at acceptance while ignoring its original inferred request model", async () => {
  const h = fixture(); h.routing.bindTask({ sessionId, model: "test/first", role: "default", source: "role", id: "start" });
  const turn = { ...h.turn, model: "test/first" };
  await h.routing.select({ turn, messages: [] }, new AbortController().signal);
  h.routing.router.emitted("session:" + sessionId);
  h.routing.router.verification("session:" + sessionId, { id: "fail1", passed: false });
  h.routing.router.verification("session:" + sessionId, { id: "fail2", passed: false });
  expect(await h.routing.select({ turn: { ...turn, step: 2 }, messages: [] }, new AbortController().signal)).toBe("test/first");
  h.routing.review({ sessionId, turnId, decision: "accepted" });
  expect(await h.routing.select({ turn: { ...turn, step: 3 }, messages: [] }, new AbortController().signal)).toBe("test/second");
});

it("reconciles journaled edits before selecting after a missing feedback delivery", async () => {
  const h = fixture(); await h.routing.select({ turn: h.turn, messages: [] }, new AbortController().signal);
  const at = new Date().toISOString();
  h.turns.insertToolCalls(Array.from({ length: 4 }, (_, position) => ({
    id: "journal-" + position, turnId, step: 1, position, providerCallId: "journal-" + position, name: "write", args: { path: "src/a.ts" }, effect: "side-effect" as const, idempotencyKey: "journal-" + position, status: "completed" as const, output: "done", isError: false, editedFiles: ["src/a.ts"], createdAt: at, startedAt: at, endedAt: at,
  })));
  expect(await h.routing.select({ turn: { ...h.turn, step: 2 }, messages: [] }, new AbortController().signal)).toBe("test/first");
  expect(h.routing.router.state("session:" + sessionId)).toMatchObject({ checkpoint: false, pending: "repeated-edits", edits: { "src/a.ts": 4 } });
  await h.routing.select({ turn: { ...h.turn, step: 3 }, messages: [] }, new AbortController().signal);
  expect(h.routing.router.state("session:" + sessionId)?.edits["src/a.ts"]).toBe(4);
});

it("refuses to resume an older unpinned turn without durable routing state", async () => {
  const h = fixture();
  await expect(h.routing.select({ turn: { ...h.turn, step: 2 }, messages: [] }, new AbortController().signal)).rejects.toThrow("no durable model pin");
});

it("does not grant a checkpoint to newer work from a stale passing verification", async () => {
  const h = fixture(); await h.routing.select({ turn: h.turn, messages: [] }, new AbortController().signal);
  h.routing.router.emitted("session:" + sessionId);
  h.routing.verified({ sessionId, turnId: TurnId.parse("trn_0000000000000000000000000b"), passed: true });
  expect(h.routing.router.state("session:" + sessionId)?.checkpoint).toBe(false);
  h.routing.verified({ sessionId, turnId, passed: true });
  expect(h.routing.router.state("session:" + sessionId)?.checkpoint).toBe(true);
});

it("does not count acceptance of an older turn as a failure or as a checkpoint for newer edits", async () => {
  const h = fixture(); await h.routing.select({ turn: h.turn, messages: [] }, new AbortController().signal);
  h.routing.router.emitted("session:" + sessionId);
  h.routing.review({ sessionId, turnId: TurnId.parse("trn_0000000000000000000000000b"), decision: "accepted" });
  expect(h.routing.router.state("session:" + sessionId)).toMatchObject({ failures: 0, checkpoint: false });
});

import { rmSync } from "node:fs";
import { join } from "node:path";
import { DecisionService } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openDecisionStore, openTelemetryStore } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates decision settings, scopes records, and binds feedback to its message and revision", async () => {
  const h = harness({}), token = "a".repeat(43), hash = "0".repeat(32);
  const { service: catalog, egress, dir } = testCatalog();
  const secrets = new Keychain({ backend: memoryBackend() }), path = join(dir, "telemetry.db");
  const telemetry = openTelemetryStore(path), decisions = openDecisionStore(path, { workspaceHash: hash });
  const other = openDecisionStore(path, { workspaceHash: "other-workspace" });
  const models = (store: typeof decisions) => new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: row => store.append(row), backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => ({ model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.9, backend: 0.1 } } } } }) }) });
  const ownService = models(decisions), foreignService = models(other);
  const context = { workspaceHash: hash, sessionId: h.sessionId, turnId: "trn_00000000000000000000000001", messageId: "trn_00000000000000000000000001:1", localOnly: false, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } };
  const input = { point: "task_role" as const, state: "Do not retain this ordinary private source paragraph.", questions: { role: { type: "choice" as const, instructions: "Choose role", criteria: { frontend: null, backend: null } } } };
  const own = await ownService.decide(input, context), foreign = await foreignService.decide(input, { ...context, workspaceHash: "other-workspace" });
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, decisions, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: hash, pid: 1, startedAt: "2026-11-03T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    const call = (path: string, method = "GET", body?: unknown) => fetch(base + "/mermaide/v1/decisions" + path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect((await fetch(base + "/mermaide/v1/decisions/settings")).status).toBe(401);
    const initial = await call("/settings"); expect(initial.status).toBe(200);
    const settings = await initial.json() as { points: unknown[]; settings: { mode: string; revision: number }[] };
    expect(settings.points).toHaveLength(15);
    expect(settings.settings.every(point => point.mode === "off" && point.revision === 0)).toBe(true);
    const update = { point: "task_role", mode: "shadow", timeoutMs: 2000, expectedRevision: 0 };
    expect((await call("/settings", "PUT", update)).status).toBe(200);
    expect((await call("/settings", "PUT", update)).status).toBe(409);
    expect((await call("/settings", "PUT", { point: "compaction_keep", mode: "on", expectedRevision: 0 })).status).toBe(400);
    const page = await call(""); expect(page.status).toBe(200);
    const body = await page.text(); expect(body).not.toContain(input.state);
    const records = JSON.parse(body) as { records: { id: string }[] };
    expect(records.records.map(record => record.id)).toEqual([own.id]);
    const feedback = { sessionId: h.sessionId, messageId: context.messageId, questionId: "role", verdict: false, expectedRevision: 0 };
    expect((await call(`/${own.id}/feedback`, "POST", { ...feedback, messageId: "trn_00000000000000000000000002:1" })).status).toBe(400);
    expect((await call(`/${foreign.id}/feedback`, "POST", feedback)).status).toBe(404);
    expect((await call(`/${own.id}/feedback`, "POST", feedback)).status).toBe(200);
    expect((await call(`/${own.id}/feedback`, "POST", feedback)).status).toBe(409);
    expect((await call("/invalid/feedback", "POST", feedback)).status).toBe(404);
    expect((await call(`/${own.id}/feedback`, "POST", { ...feedback, source: "outcome", expectedRevision: 1 })).status).toBe(400);
    expect((await call("/metrics")).status).toBe(200);
    expect((await call("", "POST", {})).status).toBe(404);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [] });
  } finally {
    await server.close(); ownService.close(); foreignService.close(); await h.engine.close(); await egress.close(); decisions.close(); other.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a decision store bound to another workspace", async () => {
  const h = harness({}), token = "a".repeat(43);
  const { service: catalog, egress, dir } = testCatalog();
  const secrets = new Keychain({ backend: memoryBackend() }), path = join(dir, "telemetry.db"), telemetry = openTelemetryStore(path), decisions = openDecisionStore(path, { workspaceHash: "other-workspace" });
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, decisions, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-03T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    for (const path of ["", "/settings", "/metrics"]) expect((await fetch(base + "/mermaide/v1/decisions" + path, { headers: { authorization: `Bearer ${token}` } })).status).toBe(503);
  } finally { await server.close(); await h.engine.close(); await egress.close(); decisions.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

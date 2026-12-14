import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("fences primary work during a reviewed merge and rejects an unrelated resume request", async () => {
  const h = harness({}), token = "a".repeat(43);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  let release = () => {}, entered = () => {};
  const held = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const unused = async (): Promise<never> => { throw new Error("Unexpected worktree operation"); };
  const worktrees = { inventory: unused, configure: unused, prepare: unused, complete: unused, review: unused, remove: unused, merge: async () => { entered(); await held; return { commit: "a".repeat(40), retained: true, cleanupReason: null }; } };
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, worktrees, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-04T00:00:00.000Z" } });
  let pending: Promise<Response> | undefined;
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    const call = (method: string, url: string, body: unknown) => fetch(base + url, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    pending = call("POST", `/mermaide/v1/worktrees/wt_${"a".repeat(32)}/merge`, { reviewHash: "1".repeat(64), mode: "merge", keep: true, reviewed: true });
    expect(await Promise.race([started.then(() => true), pending.then(() => false)])).toBe(true);
    expect(h.engine.turns.dataMaintenance).toBe(true);
    expect((await call("POST", "/v1/sessions", { title: "Blocked during merge" })).status).toBe(503);
    expect((await call("PUT", "/mermaide/v1/storage/maintenance", { active: false })).status).toBe(409);
    expect(h.engine.turns.dataMaintenance).toBe(true);
    release(); expect((await pending).status).toBe(200);
    expect(h.engine.turns.dataMaintenance).toBe(false);
    expect((await call("POST", "/v1/sessions", { title: "After merge" })).status).toBe(201);
  } finally { release(); await pending?.catch(() => undefined); await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

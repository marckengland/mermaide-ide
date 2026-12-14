import { expect, it } from "vitest";
import { createServer, listenLoopback } from "../src/server.ts";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openBudgetStore, openTelemetryStore } from "@mermaide/telemetry";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { testCatalog } from "./support/catalog.ts";
import { harness } from "../../engine/test/support/scripted.ts";

it("authenticates budget controls, validates ownership and rejects stale updates", async () => {
  const h = harness({});
  const token = "a".repeat(43), hash = "0".repeat(32);
  const { service: catalog, egress, dir } = testCatalog();
  const secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(join(dir, "telemetry.db")), budgets = openBudgetStore(join(dir, "telemetry.db"));
  budgets.configure({ scope: "session", workspaceHash: "other-workspace", scopeRef: "other-session", limitUsd: 10 });
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, budgets, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: hash, pid: 1, startedAt: "2026-11-03T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    const call = (method: string, body?: unknown) => fetch(base + "/mermaide/v1/budgets", { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect((await fetch(base + "/mermaide/v1/budgets")).status).toBe(401);
    expect(await (await call("GET")).json()).toEqual({ limits: [] });
    const created = await call("PUT", { scope: "day", timezone: "UTC", limitUsd: 1 });
    expect(created.status).toBe(200);
    const response = await created.json() as { limit: { id: string; revision: number } };
    expect(response.limit.revision).toBe(1);
    const update = { id: response.limit.id, expectedRevision: 1, scope: "day", timezone: "UTC", limitUsd: 2 };
    expect((await call("PUT", update)).status).toBe(200);
    expect((await call("PUT", update)).status).toBe(409);
    expect((await call("PUT", { scope: "session", scopeRef: "ses_00000000000000000000000099", limitUsd: 1 })).status).toBe(404);
    expect((await call("PUT", { scope: "day", workspaceHash: "other-workspace", limitUsd: 1 })).status).toBe(400);
    expect((await call("PUT", { scope: "month", timezone: "not/a/timezone", limitUsd: 1 })).status).toBe(400);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [] });
  } finally {
    await server.close(); await h.engine.close(); await egress.close(); budgets.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

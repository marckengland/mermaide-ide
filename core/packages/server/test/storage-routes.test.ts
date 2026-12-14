import { StorageReport } from "@mermaide/protocol";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates metadata-only storage settings, rejects stale or path-bearing writes, and fences native maintenance", async () => {
  const h = harness({}), token = "a".repeat(43), { service: catalog, egress, dir } = testCatalog();
  const roots = { configDir: join(dir, "config"), dataDir: join(dir, "config", "data") }; mkdirSync(roots.dataDir, { recursive: true });
  const telemetry = openTelemetryStore(join(dir, "telemetry.db")), secrets = new Keychain({ backend: memoryBackend() });
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, storage: roots, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-03T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect((await fetch(base + "/mermaide/v1/storage")).status).toBe(401);
    const read = await fetch(base + "/mermaide/v1/storage", { headers }); expect(read.status, await read.clone().text()).toBe(200); const report = StorageReport.parse(await read.json()); expect(report.summary.categories).toHaveLength(7); expect("entries" in report.summary).toBe(false); expect(report.retention.sessionsDays).toBe(180);
    const put = (body: unknown) => fetch(base + "/mermaide/v1/storage/retention", { method: "PUT", headers, body: JSON.stringify(body) });
    expect((await put({ expectedRevision: 0, patch: { sessionsDays: 30 } })).status).toBe(200);
    expect((await put({ expectedRevision: 0, patch: { sessionsDays: 2 } })).status).toBe(409);
    expect((await put({ expectedRevision: 1, patch: { dataDir: "/outside" } })).status).toBe(400);
    const pause = await fetch(base + "/mermaide/v1/storage/maintenance", { method: "PUT", headers, body: '{"active":true}' }); expect(pause.status).toBe(200); expect(h.engine.turns.dataMaintenance).toBe(true);
    expect((await put({ expectedRevision: 1, patch: { sessionsDays: 2 } })).status).toBe(503);
    expect((await fetch(base + "/mermaide/v1/storage/maintenance", { method: "PUT", headers, body: '{"active":false}' })).status).toBe(200);
    expect(h.engine.turns.dataMaintenance).toBe(false);
  } finally { await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

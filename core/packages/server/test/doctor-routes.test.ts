import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { DoctorReport, SupportPreview, SupportDownload, routes, ok, err } from "@mermaide/protocol";
import { createServer, listenLoopback } from "../src/server.ts";
import { DoctorLogs } from "../../cli/src/doctor/logs.ts";
import { DoctorSupport } from "../../cli/src/doctor/support.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";
it("authenticates reports and requires the reviewed support digest without model calls", async () => {
  const model = new ScriptedModel([]), h = harness({ model }), token = "c".repeat(43), root = mkdtempSync(join(tmpdir(), "mermaide-doctor-api-"));
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const report = DoctorReport.parse({ version: 1, at: "2026-11-06T03:00:00.000Z", complete: true, checks: [{ id: "graph", category: "graph", label: "Graph", status: "warn", code: "unavailable", fix: "Install the graph component." }] });
  const support = new DoctorSupport({ report: async () => report, configuration: () => ({ connectors: [], hooks: { count: 0, problems: 0 }, mcp: [], kinds: {} }), logs: new DoctorLogs({ root: join(root, "logs") }) });
  const doctor = {
    report: async () => ok(report), prepare: async () => ok(await support.prepare()),
    download: async (id: string, digest: string) => {
      try { return ok(support.download(id, digest)); }
      catch { return err({ kind: "invalid_input" as const, message: "Review a current preview." }); }
    },
  };
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, doctor, diagnosticsOnly: true, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-06T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(app, 0)}/mermaide/v1/doctor`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect((await fetch(base)).status).toBe(401);
    expect((await fetch(new URL(routes.createSession.path, base), { method: "POST", headers, body: JSON.stringify({ title: "Doctor must not create this session" }) })).status).toBe(503);
    expect(DoctorReport.parse(await (await fetch(base, { headers })).json())).toEqual(report);
    const prepared = await fetch(base + "/support", { method: "POST", headers, body: "{}" }); expect(prepared.status).toBe(200); const preview = SupportPreview.parse(await prepared.json());
    expect((await fetch(base + "/support/" + preview.id, { method: "POST", headers, body: JSON.stringify({ digest: "0".repeat(64) }) })).status).toBe(400);
    const download = await fetch(base + "/support/" + preview.id, { method: "POST", headers, body: JSON.stringify({ digest: preview.digest }) }); expect(download.status).toBe(200); expect(SupportDownload.parse(await download.json()).fileName).toBe("mermaide-support.zip");
    expect(model.requests).toHaveLength(0);
  } finally { await app.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
});

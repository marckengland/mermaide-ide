import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { createResearchStore } from "@mermaide/storage";
import { ResearchSources, TurnId } from "@mermaide/protocol";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates read-only source history, keeps sessions separate and makes no model request", async () => {
  const model = new ScriptedModel([]), h = harness({ model }), token = "c".repeat(43), turnId = TurnId.parse("trn_00000000000000000000000000");
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const research = createResearchStore(h.db, { redact: text => text.replaceAll("private-canary", "[redacted]") });
  h.db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'research', 'fp', ?, ?)").run(turnId, h.sessionId, "2026-11-06T00:00:00.000Z", "2026-11-06T00:00:00.000Z");
  research.record({ sessionId: h.sessionId, turnId }, { url: "https://example.test/guide?token=private-canary", title: "private-canary Guide", kind: "page" });
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, research, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-06T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(app, 0)}/mermaide/v1/sessions/`, url = base + h.sessionId + "/sources", headers = { authorization: `Bearer ${token}` };
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers }); expect(response.status).toBe(200);
    const value = ResearchSources.parse(await response.json()); expect(value.sources).toHaveLength(1); expect(JSON.stringify(value)).not.toContain("private-canary");
    const other = h.engine.createSession({ title: "Other" }); if (!other.ok) throw new Error(other.error.message);
    expect(ResearchSources.parse(await (await fetch(base + other.value.id + "/sources", { headers })).json()).sources).toEqual([]);
    expect((await fetch(base + "ses_00000000000000000000000009/sources", { headers })).status).toBe(404);
    h.db.prepare("UPDATE turns SET reverted_by='rewind' WHERE id=?").run(turnId);
    expect(ResearchSources.parse(await (await fetch(url, { headers })).json()).sources).toEqual([]);
    expect((await fetch(url, { headers, method: "POST" })).status).toBe(404);
    expect(model.requests).toHaveLength(0);
  } finally { await app.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

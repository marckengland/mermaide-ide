import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { createArtifactStore } from "@mermaide/storage";
import { ArtifactResult } from "@mermaide/protocol";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates immutable artifacts, binds reads to the session and makes no model call", async () => {
  const model = new ScriptedModel([]), h = harness({ model }), token = "c".repeat(43);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const artifacts = createArtifactStore(h.db, { redact: text => text.replaceAll("private-canary", "[redacted]") });
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, artifacts, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-05T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(app, 0)}/mermaide/v1/sessions/`, url = base + h.sessionId + "/artifacts";
    const send = (path: string, body?: unknown) => fetch(path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect((await fetch(url)).status).toBe(401);
    const request = { kind: "document", title: "Report", content: "# private-canary\nOutput", operationKey: "api-artifact" };
    const response = await send(url, request); expect(response.status).toBe(200); const saved = ArtifactResult.parse(await response.json()).artifact;
    expect(ArtifactResult.parse(await (await send(url, request)).json()).artifact.id).toBe(saved.id);
    expect((await send(url, { ...request, content: "Changed" })).status).toBe(409);
    expect(await (await send(url)).json()).toMatchObject({ artifacts: [{ id: saved.id }] });
    const read = await send(url + "/" + saved.id); expect(read.status).toBe(200); expect(JSON.stringify(await read.json())).not.toContain("private-canary");
    const other = h.engine.createSession({ title: "Another session" }); if (!other.ok) throw new Error(other.error.message);
    expect((await send(base + other.value.id + "/artifacts/" + saved.id)).status).toBe(404);
    expect((await send(url, { ...request, operationKey: "bad-image", kind: "image", content: "not PNG" })).status).toBe(400);
    expect(model.requests).toHaveLength(0);
  } finally { await app.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

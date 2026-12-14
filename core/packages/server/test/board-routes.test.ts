import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates the workspace board and validates queue and execution-bound stop", async () => {
  const model = new ScriptedModel([]), h = harness({ model }), token = "b".repeat(43), epoch = randomUUID();
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  let queues = 0, stops = 0;
  const snapshot = { epoch, revision: 0, cards: [], candidates: [], problem: null };
  const board = { snapshot: async () => snapshot, queue: async () => { queues++; return snapshot; }, stop: async () => { stops++; throw Object.assign(new Error("No such execution in this workspace."), { code: "not_found" }); } };
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, board, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-04T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}/mermaide/v1/board`;
    const post = (suffix: string, body: unknown) => fetch(base + suffix, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await fetch(base)).status).toBe(401);
    expect(await (await fetch(base, { headers: { authorization: `Bearer ${token}` } })).json()).toEqual(snapshot);
    expect((await post("/queue", { spec: "demo", root: ".kiro/specs", tasks: ["1.1"], independent: false })).status).toBe(400);
    expect((await post("/queue", { spec: "demo", root: ".kiro/specs", tasks: ["1.1"], independent: true, workspace: "/foreign" })).status).toBe(400);
    expect(queues).toBe(0);
    expect((await post("/queue", { spec: "demo", root: ".kiro/specs", tasks: ["1.1"], independent: true })).status).toBe(200);
    expect(queues).toBe(1);
    expect((await post("/bd_" + "a".repeat(32) + "/stop", { operationKey: "not-an-execution" })).status).toBe(400);
    expect(stops).toBe(0);
    expect((await post("/bd_" + "a".repeat(32) + "/stop", { operationKey: randomUUID() })).status).toBe(404);
    expect(stops).toBe(1);
    expect(model.requests).toHaveLength(0);
  } finally { await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

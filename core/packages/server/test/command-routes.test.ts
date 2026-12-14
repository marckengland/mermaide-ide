import { Engine, createBuiltinCommands } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, ok, type CommandOutput } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates command discovery and shares draft and session dispatch without throwaway sessions", async () => {
  const db = openDatabase(":memory:"); migrate(db); const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db) });
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  const output: CommandOutput = { kind: "output", text: "Recorded usage", format: "text" };
  const commands = createBuiltinCommands({ engine, createSpec: () => { throw new Error("unused"); }, setup: async () => { throw new Error("unused"); }, review: async () => { throw new Error("unused"); }, models: async () => ok({ layers: [], models: [] }), usage: async () => ok(output), mcp: async () => ok(output), compact: async () => ok(output), goal: async () => ok(output) });
  const token = "test-token-0123456789-abcdefghijklmnopqrstuv";
  const app = createServer({ engine, commands, token, version: "1", catalog, secrets, telemetry, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-02T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`, client = createClient({ baseUrl: base, token });
    expect((await fetch(`${base}/mermaide/v1/commands`)).status).toBe(401);
    expect((await fetch(`${base}/mermaide/v1/commands`, { headers: { authorization: `Bearer ${token}`, origin: "https://untrusted.invalid" } })).status).toBe(403);
    const list = await client.call("listCommands", {}); expect(list).toMatchObject({ ok: true, value: { commands: expect.arrayContaining([expect.objectContaining({ name: "spec", source: "builtin" })]) } });
    const usage = await client.call("executeGlobalCommand", { body: { command: "usage" } }); expect(usage).toMatchObject({ ok: true, value: output }); expect(engine.listSessions()).toEqual([]);
    const created = await client.call("executeGlobalCommand", { body: { command: "new", selection: { agent: "plan" } } });
    if (!created.ok || created.value.kind !== "session") throw new Error("session missing");
    const id = created.value.session.id; expect(created.value.session.agent).toBe("plan");
    const changed = await client.call("executeCommand", { params: { id }, body: { command: "agent", arguments: "build", operationKey: "shared" } });
    expect(changed).toMatchObject({ ok: true, value: { kind: "session", session: { agent: "build" } } });
    expect(await client.call("executeGlobalCommand", { body: { sessionId: id, command: "agent", arguments: "build", operationKey: "shared" } })).toEqual(changed);
    expect((await fetch(`${base}/mermaide/v1/commands`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ command: "new", arbitrary: true }) })).status).toBe(400);
  } finally { await app.close(); await engine.close(); await egress.close(); telemetry.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

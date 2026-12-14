import { expect, it } from "vitest";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { ok, type CommandOutput } from "@mermaide/protocol";
import * as engineModule from "../src/index.ts";

it("runs shared global and session commands through real session authority and deduplicates mutations", async () => {
  expect(engineModule).toHaveProperty("createBuiltinCommands");
  const db = openDatabase(":memory:"); migrate(db); const engine = new engineModule.Engine({ sessions: createSessionStore(db), turns: createTurnStore(db) });
  const output: CommandOutput = { kind: "output", text: "Real adapter result", format: "text" };
  const commands = engineModule.createBuiltinCommands({ engine, createSpec: () => { throw new Error("unused"); }, setup: async () => { throw new Error("unused"); }, review: async () => { throw new Error("unused"); }, models: async () => ok({ layers: [], models: [] }), usage: async () => ok(output), mcp: async () => ok(output), compact: async () => ok(output), goal: async () => ok(output) });
  try {
    expect(commands.list()).toHaveLength(15);
    const created = await commands.execute(null, { command: "new", selection: { agent: "plan", model: "fake/model", mode: "supervised" }, operationKey: "same-new" });
    expect(created).toMatchObject({ ok: true, value: { kind: "session", session: { agent: "plan", model: "fake/model", mode: "supervised" }, turn: null } });
    expect(await commands.execute(null, { command: "new", selection: { agent: "plan", model: "fake/model", mode: "supervised" }, operationKey: "same-new" })).toEqual(created);
    expect(await commands.execute(null, { command: "new", arguments: "different", operationKey: "same-new" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    if (!created.ok || created.value.kind !== "session") throw new Error("session missing");
    const id = created.value.session.id;
    expect(await commands.execute(id, { command: "model", arguments: "fake/other" })).toMatchObject({ ok: true, value: { kind: "session", session: { model: "fake/other" } } });
    expect(engine.getSession(id)).toMatchObject({ ok: true, value: { model: "fake/other" } });
    expect(await commands.execute(id, { command: "agent", arguments: "build" })).toMatchObject({ ok: true, value: { session: { agent: "build" } } });
    expect(await commands.execute(null, { command: "agent" })).toMatchObject({ ok: true, value: { kind: "output", text: expect.stringContaining("build") } });
    expect(await commands.execute(id, { command: "export", arguments: "json" })).toMatchObject({ ok: true, value: { kind: "export", export: { mediaType: "application/json" } } });
    expect(await commands.execute(null, { command: "compact" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(await commands.execute(null, { command: "spec" })).toMatchObject({ ok: true, value: { kind: "output", text: expect.stringContaining("/spec") } });
  } finally { await engine.close(); db.close(); }
});

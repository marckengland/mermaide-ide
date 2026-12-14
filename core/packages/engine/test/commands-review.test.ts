import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { ok, type CommandOutput } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { createBuiltinCommands, Engine } from "../src/index.ts";
import { ScriptedModel, call, stop, text, toolCalls } from "./support/scripted.ts";

it("starts a separate read-only review without accepting its parent's pending Supervised changes", async () => {
  const db = openDatabase(":memory:"); migrate(db);
  const model = new ScriptedModel([[call("change", "edit_once"), toolCalls], [text("Changes ready for review."), stop], [text("Review findings."), stop]]);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [{ name: "edit_once", description: "Fixture change", effect: "side-effect", timeoutMs: 1000, inputSchema: { type: "object" }, run: async () => ({ output: "Changed x.ts", editedFiles: ["x.ts"] }) }] });
  const output: CommandOutput = { kind: "output", text: "fixture", format: "text" };
  const commands = createBuiltinCommands({ engine, createSpec: () => { throw new Error("unused"); }, setup: async () => { throw new Error("unused"); }, models: async () => ok({ layers: [], models: [] }), usage: async () => ok(output), mcp: async () => ok(output), compact: async () => ok(output), goal: async () => ok(output),
    review: async (_parent, instructions, selection) => { const created = engine.createSession({ ...selection, agent: "review", mode: "autopilot" }); if (!created.ok) return created; const submitted = engine.turns.submit(created.value.id, { prompt: instructions, agent: "review" }); return submitted.ok ? ok({ kind: "session", session: created.value, turn: submitted.value }) : submitted; },
  });
  try {
    const parent = engine.createSession({ mode: "supervised" }); if (!parent.ok) throw new Error("parent missing");
    const editing = engine.turns.submit(parent.value.id, { prompt: "Make one change." }); if (!editing.ok) throw new Error("turn missing");
    await engine.turns.whenIdle(); expect(engine.turns.get(editing.value.id)).toMatchObject({ ok: true, value: { state: "awaiting_review" } });
    const reviewed = await commands.execute(parent.value.id, { command: "review", arguments: "Review without approving my changes." });
    expect(reviewed).toMatchObject({ ok: true, value: { kind: "session", session: { agent: "review" }, turn: { agent: "review" } } });
    if (!reviewed.ok || reviewed.value.kind !== "session") throw new Error("review missing");
    expect(reviewed.value.session.id).not.toBe(parent.value.id); await engine.turns.whenIdle();
    expect(engine.turns.get(editing.value.id)).toMatchObject({ ok: true, value: { state: "awaiting_review" } });
    expect(model.requests.at(-1)?.tools.some((tool) => tool.name === "edit_once")).toBe(false);
  } finally { await engine.close(); db.close(); }
});

import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SpecEngine } from "@mermaide/specs";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { ok, type BuiltinCommandName, type CommandOutput } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { createBuiltinCommands, Engine } from "../src/index.ts";
import { ScriptedModel, stop, text } from "./support/scripted.ts";

it("executes all fifteen definitions using real workflow/session authority and explicit runtime ports", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "command-workflows-"))), db = openDatabase(":memory:"); migrate(db);
  const model = new ScriptedModel(Array.from({ length: 8 }, () => [text("Completed the requested read-only work."), stop]));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, checkpoints: { unavailable: "Fixture has no file changes" } });
  const specs = new SpecEngine({ workspace, host: engine }), runtime: string[] = [], executed = new Set<BuiltinCommandName>();
  const report = (name: string): CommandOutput => { runtime.push(name); return { kind: "output", text: name, format: "text" }; };
  const commands = createBuiltinCommands({ engine,
    createSpec: (request, selection) => { expect(selection.agent).toBe("plan"); expect(request.model).toBe("fake/model"); return specs.create(request); },
    setup: async (selection) => engine.startProjectSetup({ root: workspace, targets: [ { document: "product", path: ".mermaide/steering/product.md", exists: false, connector: null }, { document: "tech", path: ".mermaide/steering/tech.md", exists: false, connector: null }, { document: "structure", path: ".mermaide/steering/structure.md", exists: false, connector: null }, { document: "agents", path: "AGENTS.md", exists: false, connector: null } ], request: { model: selection.model, effort: selection.effort } }),
    review: async (_id, instructions, selection) => { const created = engine.createSession({ ...selection, agent: "review", mode: "autopilot" }); if (!created.ok) return created; const turn = engine.turns.submit(created.value.id, { prompt: instructions || "Review only", agent: "review" }); return turn.ok ? ok({ kind: "session", session: created.value, turn: turn.value }) : turn; },
    models: async () => ok({ layers: ["user"], models: [{ id: "fake/model", displayName: "Fixture model", provider: "fake", layer: "user", hasSchedule: false, hasCliffs: false }] }),
    usage: async (id) => ok(report(`usage:${id ?? "all"}`)), mcp: async () => ok(report("mcp")), compact: async (id) => ok(report(`compact:${id}`)), goal: async (id, objective) => ok(report(`goal:${id}:${objective}`)),
  });
  try {
    const created = await commands.execute(null, { command: "new", selection: { model: "fake/model", agent: "plan" } }); executed.add("new");
    if (!created.ok || created.value.kind !== "session") throw new Error("session missing");
    const id = created.value.session.id;
    const execute = async (command: BuiltinCommandName, args = "") => { executed.add(command); const result = await commands.execute(id, { command, arguments: args }); expect(result.ok, JSON.stringify(result)).toBe(true); await engine.turns.whenIdle(); await specs.idle(); return result; };
    for (const command of ["spec", "plan", "bugfix"] as const) {
      const result = await execute(command, `${command}-example Handle the requested workflow.`);
      expect(result).toMatchObject({ value: { kind: "session", session: { agent: command === "spec" ? "spec-requirements" : command } } });
      expect(JSON.parse(readFileSync(path.join(workspace, ".mermaide/specs", `${command}-example`, "spec.json"), "utf8")).workflow).toBe(command === "spec" ? "requirements-first" : command);
    }
    expect(await execute("init")).toMatchObject({ value: { kind: "session", session: { agent: "project-setup", model: "fake/model", mode: "supervised" } } });
    expect(await execute("model")).toMatchObject({ value: { kind: "output", text: expect.stringContaining("Fixture model") } });
    await execute("agent"); await execute("compact"); await execute("goal", "Preserve task IDs"); await execute("context"); await execute("usage"); await execute("mcp"); await execute("export");
    const reviewed = await execute("review", "Review only, do not edit.");
    expect(reviewed).toMatchObject({ value: { kind: "session", session: { agent: "review" }, turn: { agent: "review" } } });
    await execute("rewind");
    expect([...executed].sort()).toEqual(commands.list().map((definition) => definition.name).sort());
    expect(runtime).toEqual([`compact:${id}`, `goal:${id}:Preserve task IDs`, `usage:${id}`, "mcp"]);
  } finally { specs.close(); await engine.close(); db.close(); rmSync(workspace, { recursive: true, force: true }); }
});

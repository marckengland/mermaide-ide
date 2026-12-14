import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine } from "@mermaide/engine";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { expect, it } from "vitest";
import { SpecEngine } from "../src/engine.ts";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";

it("keeps selected model and effort on the first turn of each command-created workflow", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "spec-effort-"))), db = openDatabase(":memory:"); migrate(db);
  const model = new ScriptedModel(Array.from({ length: 4 }, () => [text("Draft response."), stop]));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model }), specs = new SpecEngine({ workspace, host: engine });
  try {
    for (const [name, workflow, agent] of [["feature", "requirements-first", "spec-requirements"], ["planned", "plan", "plan"], ["fixed", "bugfix", "bugfix"]] as const) {
      const result = specs.create({ name, workflow, prompt: "Prepare the workflow draft.", model: "fake/chosen", effort: "high" });
      expect(result).toMatchObject({ ok: true, value: { session: { model: "fake/chosen", effort: "high", agent }, turn: { model: "fake/chosen", effort: "high", agent } } });
      await engine.turns.whenIdle(); await specs.idle();
      expect(model.requests.at(-1)).toMatchObject({ model: "fake/chosen", effort: "high" });
    }
    expect(specs.create({ name: "deferred", workflow: "plan" }).ok).toBe(true);
    const started = specs.start({ id: "deferred", root: ".mermaide/specs" }, "plan", { prompt: "Start the saved workflow.", model: "fake/chosen", effort: "low" });
    expect(started).toMatchObject({ ok: true, value: { session: { effort: "low", agent: "plan" }, turn: { effort: "low", agent: "plan" } } });
    await engine.turns.whenIdle(); await specs.idle();
    expect(model.requests.at(-1)).toMatchObject({ model: "fake/chosen", effort: "low" });
  } finally { specs.close(); await engine.close(); db.close(); rmSync(workspace, { recursive: true, force: true }); }
});

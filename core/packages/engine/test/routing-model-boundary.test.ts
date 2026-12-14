import { expect, it } from "vitest";
import type { RoutingDecision } from "@mermaide/protocol";
import { defaultPromptLibrary, PromptBuilder } from "../src/index.ts";
import { harness, ScriptedModel, stop, text } from "./support/scripted.ts";

it("resolves the effective model before prompt and context construction while keeping user pins separate", async () => {
  const decisions: RoutingDecision[] = [], families: (string | null)[] = [], windows: (string | null)[] = [];
  const model = new ScriptedModel([[text("Done"), stop]]);
  const h = harness({ model, prompt: new PromptBuilder({ library: defaultPromptLibrary(), family: (id) => { families.push(id); return "openai"; } }), contextBudget: (id) => { windows.push(id); return { model: id, window: 100000, expectedOutputTokens: 4096 }; }, routing: {
    select: async ({ turn }) => { decisions.push({ id: "one", sessionId: turn.sessionId, turnId: turn.id, step: turn.step, model: "test/frontend", role: "frontend", reason: "role-first", alternatives: [], estimatedCost: null, at: new Date().toISOString() }); return "test/frontend"; },
    decisions: () => decisions,
    review: () => {},
  } });
  try {
    const result = h.engine.turns.submit(h.sessionId, { prompt: "Build the frontend", agent: "spec-task-exec" });
    if (!result.ok) throw new Error(result.error.message);
    const turn = await h.engine.whenEnded(result.value.id, AbortSignal.timeout(5000));
    expect(turn?.state).toBe("completed");
    expect(model.requests[0]?.model).toBe("test/frontend");
    expect(families).toContain("test/frontend");
    expect(windows.at(-1)).toBe("test/frontend");
    expect(turn?.model).toBeNull();
    expect(turn?.routing).toEqual(decisions);
    const session = h.engine.getSession(h.sessionId);
    expect(session.ok && session.value.model).toBeNull();
  } finally { await h.engine.close(); h.db.close(); }
});

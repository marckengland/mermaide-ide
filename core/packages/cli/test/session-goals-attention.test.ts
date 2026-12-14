import { expect, it } from "vitest";
import { harness, ScriptedModel, call, text, stop, tool, toolCalls } from "../../engine/test/support/scripted.ts";
import { SessionGoals } from "../src/session-goals.ts";

it("reports a goal as running after the user's permission decision resumes its turn", async () => {
  let begin!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; }), resume = new Promise<void>((resolve) => { release = resolve; });
  const model = new ScriptedModel([[call("fixture-write", "write", {}), toolCalls], async function* () { begin(); await resume; yield text("Done."); yield stop; }]);
  const h = harness({ model, tools: [tool({ name: "write", effect: "idempotent", run: async () => ({ output: "Written." }) })], policy: { decide: () => "ask" } });
  const goals = new SessionGoals({ engine: h.engine, verify: async () => ({ passed: true, results: [] }), evaluate: async () => ({ met: true, reason: "Verified.", next_step: "" }) });
  try {
    await goals.command(h.sessionId, "Finish the fixture task."); await h.engine.turns.whenIdle();
    expect(goals.publicState(h.sessionId)?.status).toBe("waiting");
    const cards = h.engine.turns.listAttention({}); if (!cards.ok || !cards.value[0]) throw new Error("Missing fixture permission card.");
    expect(await h.engine.turns.answerAttention(cards.value[0].id, { optionId: "allow" })).toMatchObject({ ok: true });
    await started;
    expect(goals.publicState(h.sessionId)?.status).toBe("running");
    release(); await goals.idle(); expect(goals.publicState(h.sessionId)?.status).toBe("met");
  } finally { release(); await goals.close(); await h.engine.close(); h.db.close(); }
});

import { expect, it } from "vitest";
import { SessionGoal } from "@mermaide/protocol";
import { harness, ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { SessionGoals } from "../src/session-goals.ts";

it("publishes redacted bounded goal state while keeping the existing evaluator's objective", async () => {
  const secret = "fixture-private-goal\nsecond-private-line", states: unknown[] = [];
  const model = new ScriptedModel([[text("Done."), stop]]);
  const h = harness({ model });
  const goals = new SessionGoals({ engine: h.engine, redact: (value) => value.replaceAll(secret, "[redacted]"), changed: (state) => states.push(state), verify: async () => ({ passed: true, results: [] }), evaluate: async (input) => { expect(input.objective).toContain(secret); return { met: true, reason: `Verified ${secret}`, next_step: "" }; } });
  try {
    const result = await goals.command(h.sessionId, `Finish ${secret}`); expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.text).not.toContain("fixture-private-goal");
    await goals.idle();
    expect(states.length).toBeGreaterThanOrEqual(3);
    expect(states.every((state) => SessionGoal.safeParse(state).success)).toBe(true);
    expect(JSON.stringify(states)).not.toContain("fixture-private-goal");
    expect(states.at(-1)).toMatchObject({ status: "met", turns: 1, sessionId: h.sessionId });
    expect(model.requests).toHaveLength(1);
    expect((await goals.command(h.sessionId, "status"))).toMatchObject({ ok: true, value: { text: expect.not.stringContaining("fixture-private-goal") } });
  } finally { await goals.close(); await h.engine.close(); h.db.close(); }
});

it("rejects malformed goal event identities and invented completion states", () => {
  expect(SessionGoal.safeParse({ status: "completed", sessionId: "anything", objective: "x", turns: 0, reason: "x", turnId: null }).success).toBe(false);
});

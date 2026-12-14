import { expect, it } from "vitest";
import { harness, ScriptedModel } from "./support/scripted.ts";

it("only fences an idle Core and rejects fresh turns until native maintenance releases it", async () => {
  const model = new ScriptedModel([[{ type: "text-delta", text: "done" }, { type: "finish", reason: "stop" }]]), h = harness({ model });
  try {
    const acquired = h.engine.turns.setDataMaintenance(true); expect(acquired).toEqual({ ok: true, value: { active: true } });
    const refused = h.engine.turns.submit(h.sessionId, { prompt: "do not dispatch" }); expect(refused.ok).toBe(false); if (!refused.ok) expect(refused.error.kind).toBe("unavailable"); expect(model.requests).toHaveLength(0);
    expect(h.engine.turns.setDataMaintenance(false)).toEqual({ ok: true, value: { active: false } });
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "now allowed" }); expect(submitted.ok).toBe(true);
    expect(h.engine.turns.setDataMaintenance(true).ok).toBe(false);
    await h.engine.turns.whenIdle(); expect(model.requests).toHaveLength(1);
  } finally { await h.engine.close(); h.db.close(); }
});

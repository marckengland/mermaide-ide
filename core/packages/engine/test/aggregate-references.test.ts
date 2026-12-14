import { describe, expect, it } from "vitest";
import { harness, ScriptedModel, stop, text } from "./support/scripted.ts";

describe("aggregate reference admission (FT2)", () => {
  it.each(["git-diff", "problems"] as const)("refuses excluded paths in external %s references before storing a turn", async (kind) => {
    const model = new ScriptedModel([[text("Done"), stop]]);
    const h = harness({ model, exclusion: { check: (action) => action.target === "private.txt" ? { excluded: true, reason: "excluded by .mermaideignore" } : { excluded: false } } });
    try {
      const rejected = h.engine.turns.submit(h.sessionId, { prompt: "Review", references: [{ type: "reference", kind, label: `#${kind}`, source: "workspace", text: "PRIVATE_CONTENT", paths: ["public.txt", "private.txt"] }] });
      expect(rejected).toMatchObject({ ok: false, error: { kind: "invalid_input", message: expect.stringContaining("excluded by .mermaideignore") } });
      expect(h.store.listTurns(h.sessionId)).toEqual([]);
      expect(model.requests).toHaveLength(0);
      const allowed = h.engine.turns.submit(h.sessionId, { prompt: "Review", references: [{ type: "reference", kind, label: `#${kind}`, source: "workspace", text: "PUBLIC_CONTENT", paths: ["public.txt"] }] });
      expect(allowed.ok).toBe(true);
      if (!allowed.ok) throw new Error(allowed.error.message);
      await h.engine.turns.whenIdle();
      expect(JSON.stringify(model.requests)).toContain("PUBLIC_CONTENT");
    } finally {
      await h.engine.close();
      h.db.close();
    }
  });

  it.each(["git-diff", "problems"] as const)("fails closed when an external %s reference has no path provenance", async (kind) => {
    const h = harness({ model: new ScriptedModel([[text("Done"), stop]]) });
    try {
      expect(h.engine.turns.submit(h.sessionId, { prompt: "Review", references: [{ type: "reference", kind, label: `#${kind}`, source: "workspace", text: "unattributed content" }] })).toMatchObject({ ok: false, error: { kind: "invalid_input", message: expect.stringContaining("paths") } });
    } finally {
      await h.engine.close();
      h.db.close();
    }
  });
});

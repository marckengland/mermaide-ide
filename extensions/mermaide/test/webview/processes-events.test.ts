import { describe, expect, it } from "vitest";
import { ProcessesModel } from "../../src/processes/model.ts";

describe("Processes view event refresh", () => {
  it("reloads the native tree when Core publishes processes.changed", async () => {
    let count = 0;
    const model = new ProcessesModel({ list: async () => { count++; return []; }, output: async () => { throw new Error("unused"); }, stop: async () => {}, keep: async () => {}, endSession: async () => {} });
    try {
      await model.refresh(); expect(count).toBe(1);
      const changed = new Promise<void>((resolve) => { const subscription = model.onChange(() => { subscription.dispose(); resolve(); }); });
      model.handle({ type: "processes.changed" });
      expect(count).toBe(2); await changed;
    } finally { model.dispose(); }
  });
});

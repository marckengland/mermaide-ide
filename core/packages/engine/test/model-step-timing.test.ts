// The overhead measurement's seam (R41.4, task 3.10): each model step's time, split into the
// provider's part and Mermaide's.
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { ModelEvent, ModelRequest, ModelStepTiming } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, tool, toolCalls, untilAborted } from "./support/scripted.ts";

/** A provider that takes `ms` before streaming `events`. */
const slow =
  (ms: number, events: readonly ModelEvent[]) =>
  async function* (_request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    await sleep(ms, undefined, { signal }).catch(() => undefined);
    for (const event of events) {
      if (signal.aborted) return;
      yield event;
    }
  };

describe("model step timing", () => {
  it("reports each step with the provider's time left out of the overhead", async () => {
    const timings: ModelStepTiming[] = [];
    const h = harness({
      model: new ScriptedModel([slow(80, [call("c1", "look"), toolCalls]), slow(40, [{ type: "text-delta", text: "done" }, stop])]),
      tools: [tool({ name: "look", effect: "read-only", run: async () => ({ output: "ok" }) })],
      onModelStep: (timing) => timings.push(timing),
    });
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!submitted.ok) throw new Error(submitted.error.message);
    const ended = await h.engine.whenEnded(submitted.value.id, AbortSignal.timeout(10_000));
    expect(ended?.state).toBe("completed");
    // The step is reported right after it's saved, so just after the turn's end is announced.
    await vi.waitFor(() => expect(timings).toHaveLength(2));
    expect(timings.map((timing) => [timing.turnId, timing.step])).toEqual([
      [submitted.value.id, 1],
      [submitted.value.id, 2],
    ]);
    const [first, second] = timings;
    expect(first?.providerMs).toBeGreaterThanOrEqual(75);
    expect(second?.providerMs).toBeGreaterThanOrEqual(35);
    for (const timing of timings) {
      expect(timing.overheadMs).toBeGreaterThanOrEqual(0);
      expect(timing.overheadMs).toBeCloseTo(timing.totalMs - timing.providerMs, 6);
      // Mermaide's part is a few ms of SQLite and bookkeeping, never the provider's wait.
      expect(timing.overheadMs).toBeLessThan(timing.providerMs);
    }
    h.db.close();
  });

  it("doesn't report a step that was aborted, and a throwing listener doesn't break the turn", async () => {
    const timings: ModelStepTiming[] = [];
    const h = harness({
      model: new ScriptedModel([
        async function* (_request, signal) {
          await untilAborted(signal);
          yield* [];
        },
        [{ type: "text-delta", text: "hi" }, stop],
      ]),
      onModelStep: (timing) => {
        timings.push(timing);
        throw new Error("listener bug");
      },
    });
    const first = h.engine.turns.submit(h.sessionId, { prompt: "hang" });
    if (!first.ok) throw new Error(first.error.message);
    await sleep(20);
    h.engine.abort(first.value.id);
    expect((await h.engine.whenEnded(first.value.id, AbortSignal.timeout(10_000)))?.state).toBe("interrupted");
    expect(timings).toEqual([]);
    const second = h.engine.turns.submit(h.sessionId, { prompt: "again" });
    if (!second.ok) throw new Error(second.error.message);
    expect((await h.engine.whenEnded(second.value.id, AbortSignal.timeout(10_000)))?.state).toBe("completed");
    await vi.waitFor(() => expect(timings).toHaveLength(1));
    await sleep(20);
    expect(timings.map((timing) => timing.turnId)).toEqual([second.value.id]);
    h.db.close();
  });
});

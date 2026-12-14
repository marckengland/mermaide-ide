// Task 3.4: the loop guards (R2.7). The read-only churn breaker and Gemini's three tiers each
// warn the model once, then stop the turn with a typed stop and a summary for the chat's card.
// Runs the real engine on SQLite with scripted models.
import type { EventEnvelope, TurnId } from "@mermaide/protocol";
import { describe, expect, it } from "vitest";
import { churnReminder, LOOP_CALL_NOT_RUN, LOOP_CHECK_STEP, LOOP_CONFIRM_STEP, type LoopCheckModel, type ModelEvent, type ModelRequest } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, type Harness } from "./support/scripted.ts";

function submit(h: Harness, prompt: string): TurnId {
  const result = h.engine.turns.submit(h.sessionId, { prompt });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.id;
}
const turnOf = (h: Harness, id: TurnId) => {
  const result = h.engine.turns.get(id);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const statusOf = (h: Harness) => {
  const result = h.engine.getSession(h.sessionId);
  if (!result.ok) throw new Error(result.error.message);
  return result.value.status;
};
const collect = (h: Harness): EventEnvelope[] => {
  const seen: EventEnvelope[] = [];
  h.engine.events.subscribe((event) => seen.push(event));
  return seen;
};
const dataOf = (event: EventEnvelope): Record<string, unknown> => (typeof event.data === "object" && event.data !== null ? Object.fromEntries(Object.entries(event.data)) : {});
const notices = (seen: readonly EventEnvelope[], kind: string): string[] =>
  seen.flatMap((event) => {
    const data = dataOf(event);
    return event.type === "turn.notice" && data.kind === kind && typeof data.message === "string" ? [data.message] : [];
  });
/** The text parts of the last message a model request ended with. */
const lastTexts = (request: ModelRequest | undefined): string[] => (request?.messages.at(-1)?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : []));

const reads: string[] = [];
const readTool = tool({
  name: "read",
  effect: "read-only",
  run: async (args) => {
    reads.push(JSON.stringify(args));
    return { output: `contents of ${JSON.stringify(args)}` };
  },
});
const writes: string[] = [];
const editTool = tool({
  name: "edit",
  effect: "side-effect",
  run: async (args) => {
    writes.push(JSON.stringify(args));
    const path = typeof args === "object" && args !== null && "path" in args && typeof args.path === "string" ? args.path : "file";
    return { output: "edited", editedFiles: [path] };
  },
});
const distinctReads = (count: number, from = 0): ModelEvent[][] => Array.from({ length: count }, (_, n) => [call(`r${n + from}`, "read", { path: `f${n + from}.ts` }), toolCalls]);

describe("read-only churn breaker", () => {
  it("reminds the model at 15 read-only calls in a row, then stops at 30 with a summary card", async () => {
    reads.length = 0;
    const model = new ScriptedModel(distinctReads(31));
    const h = harness({ model, tools: [readTool] });
    const seen = collect(h);
    const id = submit(h, "Find the bug");
    await h.engine.turns.whenIdle();

    // The reminder went out once, after the 15th call's result.
    expect(lastTexts(model.requests[15])).toEqual([churnReminder(15)]);
    expect(model.requests.flatMap((request) => lastTexts(request)).filter((part) => part === churnReminder(15))).toHaveLength(1);
    expect(notices(seen, "loop_warning")).toEqual(["The agent made 15 read-only calls in a row, so it was reminded to act or answer."]);

    // The 30th call never ran, and the turn reports why it stopped.
    expect(model.requests).toHaveLength(30);
    expect(reads).toHaveLength(29);
    const turn = turnOf(h, id);
    expect(turn).toMatchObject({ state: "failed", error: "Stopped: 30 read-only calls without progress." });
    expect(turn.stop).toEqual({
      kind: "loop_guard",
      guard: "read_only_churn",
      readOnlyStreak: 30,
      tool: null,
      detail: "30 read-only tool calls in a row",
      summary: { modelCalls: 30, toolCalls: 29, readOnlyCalls: 29, tools: [{ name: "read", calls: 29 }], editedFiles: [], editedFileCount: 0 },
    });
    expect(statusOf(h)).toBe("failed");
    const final = seen.filter((event) => event.type === "turn.state").at(-1);
    expect(final && dataOf(final)).toMatchObject({ to: "failed", reason: "Stopped: 30 read-only calls without progress.", stop: turn.stop });
    // History stays paired: the last step's tool results are saved, and nothing is left open.
    expect(h.store.history(h.sessionId).at(-1)?.role).toBe("user");
  });

  it("doesn't fire on repeated reads with edits in between, or once the user steers", async () => {
    reads.length = 0;
    writes.length = 0;
    const steps: ModelEvent[][] = [];
    // The same read again and again, but each followed by a different edit: progress, not a loop.
    for (let n = 0; n < 20; n++) steps.push([call(`r${n}`, "read", { path: "a.ts" }), toolCalls], [call(`e${n}`, "edit", { path: "a.ts", content: `v${n}` }), toolCalls]);
    steps.push([text("Done."), stop]);
    const model = new ScriptedModel(steps);
    const h = harness({ model, tools: [readTool, editTool], loopGuards: { readOnlyLimit: 3 } });
    const seen = collect(h);
    const id = submit(h, "Refactor a.ts step by step");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "completed", stop: null });
    expect(notices(seen, "loop_warning")).toEqual([]);
    expect([reads.length, writes.length]).toEqual([20, 20]);

    // Two read-only calls, a steering message, then two more: the streak started over at the steer.
    const steered = new ScriptedModel([...distinctReads(2), ...distinctReads(3, 2), [text("ok"), stop]]);
    const g = harness({ model: steered, tools: [readTool], loopGuards: { readOnlyLimit: 3 } });
    const seenSteered = collect(g);
    let sent = false;
    g.engine.events.subscribe((event) => {
      const data = dataOf(event);
      if (!sent && event.type === "turn.tool_call" && data.status === "completed") {
        sent = true;
        g.engine.turns.steer(g.sessionId, { prompt: "Also look at the tests" });
      }
    });
    submit(g, "Look around");
    await g.engine.turns.whenIdle();
    // The steer lands after the 1st read, so the streak starts over: the reminder comes after the 4th read, not the 3rd.
    expect(notices(seenSteered, "loop_warning")).toHaveLength(1);
    expect(lastTexts(steered.requests[4])).toContain(churnReminder(3));
  });
});

describe("repeated tool-call cycles", () => {
  it("warns on the 5th identical call without running it, then stops on the next", async () => {
    writes.length = 0;
    const model = new ScriptedModel(Array.from({ length: 7 }, (_, n) => [call(`w${n}`, "edit", { path: "a.ts", content: "same" }), toolCalls]));
    const h = harness({ model, tools: [editTool] });
    const seen = collect(h);
    const id = submit(h, "Fix a.ts");
    await h.engine.turns.whenIdle();

    // The 5th call is held back, and the model gets Gemini's feedback after its result.
    expect(writes).toHaveLength(4);
    const held = h.store.toolCallsForTurn(id).find((record) => record.step === 5);
    expect(held).toMatchObject({ status: "denied", output: LOOP_CALL_NOT_RUN, isError: true });
    const warning = lastTexts(model.requests[5]);
    expect(warning).toHaveLength(1);
    expect(warning[0]).toMatch(/^System: Potential loop detected\. Details: Repeated tool call: edit with arguments \{"content":"same","path":"a\.ts"\}\./);
    expect(notices(seen, "loop_warning")).toEqual(["The agent repeated the same tool calls (edit), so they didn't run again and it was warned."]);

    expect(model.requests).toHaveLength(6);
    expect(turnOf(h, id)).toMatchObject({
      state: "failed",
      error: "Stopped: the agent kept repeating the same tool calls (edit).",
      stop: { kind: "loop_guard", guard: "tool_cycle", tool: "edit", readOnlyStreak: null, summary: { modelCalls: 6, toolCalls: 5, editedFiles: ["a.ts"], editedFileCount: 1 } },
    });
  });
});

describe("repeated streamed text", () => {
  it("cuts off a chanting stream and warns, then stops when it chants again", async () => {
    const chant = "I have verified the file. I will now mark the task as complete.\n";
    const model = new ScriptedModel([Array.from({ length: 40 }, () => text(chant)), Array.from({ length: 40 }, () => text(chant))]);
    const h = harness({ model });
    const seen = collect(h);
    const id = submit(h, "Finish up");
    await h.engine.turns.whenIdle();

    const deltas = seen.filter((event) => event.type === "turn.delta" && dataOf(event).step === 1);
    expect(deltas.length).toBeLessThan(40);
    const warning = lastTexts(model.requests[1]);
    expect(warning[0]).toMatch(/^System: Potential loop detected\. Details: Repeating content detected: /);
    // What streamed before the cut-off stays in history, before the warning.
    expect(model.requests[1]?.messages.at(-2)).toMatchObject({ role: "assistant", content: [{ type: "text" }] });
    expect(notices(seen, "loop_warning")).toEqual(["The agent kept repeating the same text, so it was cut off and warned."]);
    expect(model.requests).toHaveLength(2);
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: "Stopped: the agent kept repeating the same text.", stop: { guard: "repeated_text", tool: null } });
  });
});

describe("periodic model check", () => {
  const runner = (confidence: number) => {
    const seen: Parameters<LoopCheckModel>[0][] = [];
    const check: LoopCheckModel = async (input) => {
      seen.push(input);
      return { kind: "replied", text: JSON.stringify({ unproductive_state_confidence: confidence, unproductive_state_analysis: `Reading the same module over and over (${input.pass})` }) };
    };
    return { seen, check };
  };

  it("checks after 30 model calls with the cheap pass and the turn's model, warns once, then stops", async () => {
    const { seen: checks, check } = runner(0.95);
    const model = new ScriptedModel(distinctReads(45));
    const h = harness({ model, tools: [readTool], loopGuards: { readOnlyLimit: 0 }, loopCheck: check });
    const seen = collect(h);
    const id = submit(h, "Understand the codebase");
    await h.engine.turns.whenIdle();

    // Checked at the 30th tool boundary (warn) and 10 later (stop), each double-checked.
    expect(checks.map((input) => [input.pass, input.request.step])).toEqual([
      ["check", LOOP_CHECK_STEP],
      ["confirm", LOOP_CONFIRM_STEP],
      ["check", LOOP_CHECK_STEP],
      ["confirm", LOOP_CONFIRM_STEP],
    ]);
    expect(checks[0]).toMatchObject({ sessionId: h.sessionId, turnId: id, model: null, request: { tools: [], system: expect.stringContaining("diagnostic agent") } });
    const sent = checks[0]?.request.messages[0]?.content[0];
    expect(sent?.type === "text" ? sent.text : "").toContain("<original_user_request>\nUnderstand the codebase\n</original_user_request>");
    expect(lastTexts(model.requests[30])[0]).toBe(
      "System: Potential loop detected. Details: Reading the same module over and over (confirm). Please take a step back and confirm you're making forward progress. If not, take a step back, analyze your previous actions and rethink how you're approaching the problem. Avoid repeating the same tool calls or responses without new results. If the loop continues, Mermaide will stop this turn.",
    );
    expect(notices(seen, "loop_warning")).toEqual(["A loop check found the agent going in circles, so it was warned."]);
    expect(model.requests).toHaveLength(40);
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: "Stopped: a loop check found the agent going in circles.", stop: { guard: "model_check", detail: "Reading the same module over and over (confirm)" } });
  });

  it("follows the settings: off with modelCheck false, and every guard off with enabled false", async () => {
    const { seen: checks, check } = runner(0.99);
    const quiet = new ScriptedModel([...distinctReads(35), [text("Done."), stop]]);
    const h = harness({ model: quiet, tools: [readTool], loopGuards: { readOnlyLimit: 0, modelCheck: false }, loopCheck: check });
    const id = submit(h, "Read everything");
    await h.engine.turns.whenIdle();
    expect(checks).toHaveLength(0);
    expect(turnOf(h, id).state).toBe("completed");

    writes.length = 0;
    const repeating = new ScriptedModel([...Array.from({ length: 8 }, (_, n) => [call(`w${n}`, "edit", { path: "a.ts", content: "same" }), toolCalls]), [text("Done."), stop]]);
    const g = harness({ model: repeating, tools: [editTool], loopGuards: { enabled: false }, loopCheck: check });
    const seen = collect(g);
    const other = submit(g, "Fix a.ts");
    await g.engine.turns.whenIdle();
    expect(writes).toHaveLength(8);
    expect(notices(seen, "loop_warning")).toEqual([]);
    expect(turnOf(g, other)).toMatchObject({ state: "completed", stop: null });
  });

  it("skips the check without a model to run it, and keeps going when the check fails", async () => {
    const failing: LoopCheckModel = async () => ({ kind: "unavailable" });
    const model = new ScriptedModel([...distinctReads(32), [text("Done."), stop]]);
    const h = harness({ model, tools: [readTool], loopGuards: { readOnlyLimit: 0 }, loopCheck: failing });
    const id = submit(h, "Read everything");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "completed", stop: null });
  });
});

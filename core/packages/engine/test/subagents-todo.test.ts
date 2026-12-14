// The engine's own core tools (task 3.9): `task` starts a subagent in an isolated child session
// (R9.2) and `todo` keeps the session's list. Real SQLite and the real turn engine; the model is
// scripted, one script per model call, parent and child alike.
import type { EventEnvelope, SessionId } from "@mermaide/protocol";
import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, untilAborted } from "./support/scripted.ts";

const readTool = tool({ name: "look", effect: "read-only", run: () => Promise.resolve({ output: "looked" }) });
const editTool = tool({ name: "edit", effect: "side-effect", permissions: () => [], run: () => Promise.resolve({ output: "edited x.txt", editedFiles: ["x.txt"] }) });
const toolNames = (request: ModelRequest | undefined) => request?.tools.map((spec) => spec.name).sort();

async function run(h: ReturnType<typeof harness>, prompt: string, sessionId: SessionId = h.sessionId) {
  const submitted = h.engine.turns.submit(sessionId, { prompt });
  if (!submitted.ok) throw new Error(submitted.error.message);
  await h.engine.turns.whenIdle();
  return submitted.value.id;
}

describe("the task tool (subagents, R9.2)", () => {
  it("runs a subagent in its own session with only its prompt, and returns its final report", async () => {
    const model = new ScriptedModel([
      [call("t1", "task", { description: "Find the parser", prompt: "Where is the parser defined?", agent: "context-gatherer" }), toolCalls],
      [call("l1", "look", {}), toolCalls],
      [text("The parser is in src/parse.ts:12."), stop],
      [text("It's in src/parse.ts."), stop],
    ]);
    // One session slot: the child still runs while its parent waits for it.
    const h = harness({ model, tools: [readTool, editTool], subagents: true, limits: { maxConcurrentSessions: 1 } });
    const parentTurn = await run(h, "Find the parser and tell me");
    expect(h.engine.turns.get(parentTurn)).toMatchObject({ ok: true, value: { state: "completed" } });

    const [taskCall] = h.store.toolCallsForTurn(parentTurn);
    expect(taskCall).toMatchObject({ name: "task", effect: "read-only", status: "completed" });
    expect(taskCall?.output).toContain("The parser is in src/parse.ts:12.");
    const child = h.engine.listSessions().find((session) => session.parent !== null);
    expect(child).toMatchObject({ title: "Find the parser", agent: "context-gatherer", mode: "autopilot", parent: { sessionId: h.sessionId, toolCallId: taskCall?.id } });
    expect(taskCall?.output).toContain(`session ${child?.id}`);

    // Isolation: the child's first request holds its prompt and nothing from the parent.
    const childRequest = model.requests[1];
    expect(childRequest?.sessionId).toBe(child?.id);
    expect(childRequest?.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Where is the parser defined?" }] }]);
    // A read-only subagent gets read-only tools (and `task`, whose calls it can't use for editing agents).
    expect(toolNames(childRequest)).toEqual(["look", "task"]);
    expect(JSON.stringify(model.requests[3]?.messages)).not.toContain("looked");
  });

  it("keeps a read-only agent's subagents read-only", async () => {
    const model = new ScriptedModel([
      [call("t1", "task", { description: "Edit it", prompt: "Change x.txt", agent: "general" }), toolCalls],
      [text("I can't edit from plan mode."), stop],
    ]);
    const h = harness({ model, tools: [readTool, editTool], subagents: true });
    expect(h.engine.updateSession(h.sessionId, { agent: "plan" }).ok).toBe(true);
    const turn = await run(h, "Make the change");
    expect(h.store.toolCallsForTurn(turn)[0]).toMatchObject({ name: "task", effect: "side-effect", status: "denied", output: expect.stringContaining("The plan agent can only use read-only tools") });
    expect(h.engine.listSessions().filter((session) => session.parent !== null)).toEqual([]);
    // The plan agent is offered `task` (for read-only subagents), never `edit`.
    expect(toolNames(model.requests[0])).toEqual(["look", "task"]);
  });

  it("reports an editing subagent's files to the parent turn, so its review covers them", async () => {
    const model = new ScriptedModel([
      [call("t1", "task", { description: "Edit x", prompt: "Change x.txt" }), toolCalls],
      [call("e1", "edit", {}), call("t2", "task", { description: "Nested", prompt: "go deeper" }), toolCalls],
      [text("Changed x.txt."), stop],
      [text("Done."), stop],
    ]);
    const h = harness({ model, tools: [readTool, editTool], subagents: true, mode: "supervised" });
    const turn = await run(h, "Change x");
    expect(h.engine.turns.get(turn)).toMatchObject({ ok: true, value: { state: "awaiting_review" } });
    expect(h.store.toolCallsForTurn(turn)[0]).toMatchObject({ name: "task", effect: "side-effect", status: "completed", editedFiles: ["x.txt"] });
    expect(h.engine.turns.editedFiles(turn)).toEqual(["x.txt"]);
    // Depth 1: the subagent couldn't start one of its own.
    const child = h.engine.listSessions().find((session) => session.parent !== null);
    const [childTurn] = child ? h.store.listTurns(child.id) : [];
    const nested = childTurn ? h.store.toolCallsForTurn(childTurn.id).find((record) => record.name === "task") : undefined;
    expect(nested).toMatchObject({ status: "failed", output: "A subagent can't start subagents. Do the work yourself." });
  });

  it("aborts the subagent's turn when the parent's turn is aborted", async () => {
    let childStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (childStarted = resolve));
    const model = new ScriptedModel([
      [call("t1", "task", { description: "Slow", prompt: "Take your time" }), toolCalls],
      async function* (_request, signal) {
        childStarted();
        await untilAborted(signal);
        yield text("");
      },
    ]);
    const h = harness({ model, tools: [readTool], subagents: true });
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Delegate" });
    if (!submitted.ok) throw new Error(submitted.error.message);
    await started;
    expect(h.engine.turns.abort(submitted.value.id).ok).toBe(true);
    await h.engine.turns.whenIdle();
    const child = h.engine.listSessions().find((session) => session.parent !== null);
    const [childTurn] = child ? h.store.listTurns(child.id) : [];
    expect(childTurn?.state).toBe("interrupted");
    expect(h.engine.turns.get(submitted.value.id)).toMatchObject({ ok: true, value: { state: "interrupted" } });
  });
});

describe("the todo tool", () => {
  it("replaces the session's list, stores it, and announces it", async () => {
    const model = new ScriptedModel([
      [call("d1", "todo", { todos: [{ content: "Read the parser", status: "completed" }, { content: "Fix the bug", status: "in_progress" }, { content: "Add a test", status: "pending" }] }), toolCalls],
      [call("d2", "todo", { todos: [{ id: "a", content: "Only this", status: "pending" }], extra: 1 }), toolCalls],
      [text("Planned."), stop],
    ]);
    const t = harness({ model, withTodos: true });
    const seen: EventEnvelope[] = [];
    t.engine.events.subscribe((event) => seen.push(event));
    // The plan agent (read-only) can keep a list too.
    expect(t.engine.updateSession(t.sessionId, { agent: "plan" }).ok).toBe(true);
    const turn = await run(t, "Plan it");
    const calls = t.store.toolCallsForTurn(turn);
    expect(calls.map((record) => [record.name, record.status])).toEqual([
      ["todo", "completed"],
      ["todo", "failed"],
    ]);
    expect(calls[0]?.output).toContain("[x] 1. Read the parser\n[~] 2. Fix the bug\n[ ] 3. Add a test");
    expect(calls[0]?.output).toContain("(1 of 3 done)");
    const list = t.engine.getTodos(t.sessionId);
    expect(list).toMatchObject({ ok: true, value: { sessionId: t.sessionId, items: [{ id: "1", content: "Read the parser", status: "completed" }, { id: "2" }, { id: "3" }] } });
    expect(seen.filter((event) => event.type === "session.todos").map((event) => event.data)).toEqual([list.ok ? list.value : null]);
  });

  it("is unavailable without a todo store", () => {
    const h = harness({});
    expect(h.engine.getTodos(h.sessionId)).toMatchObject({ ok: false, error: { kind: "unavailable" } });
  });
});

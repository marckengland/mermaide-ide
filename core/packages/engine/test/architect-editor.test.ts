import { afterEach, expect, it } from "vitest";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, type Harness } from "./support/scripted.ts";

const fixtures: Harness[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) { await h.engine.close(); h.db.close(); } });
function setup(model: ScriptedModel, denyWrite = false) {
  let writes = 0;
  const h = harness({ model, subagents: true, policy: { decide: input => denyWrite && input.name === "edit" ? "deny" : "allow" }, tools: [
    tool({ name: "look", effect: "read-only", run: async () => ({ output: "read result" }) }),
    tool({ name: "edit", effect: "side-effect", permissions: () => [], run: async () => { writes++; return { output: "edited", editedFiles: ["a.ts"] }; } }),
  ] });
  fixtures.push(h);
  const updated = h.engine.updateSession(h.sessionId, { agent: "architect" });
  if (!updated.ok) throw new Error(updated.error.message);
  return { h, writes: () => writes };
}
async function run(h: Harness) {
  const started = h.engine.turns.submit(h.sessionId, { prompt: "Inspect the change and hand the concrete edit to the editor." });
  if (!started.ok) throw new Error(started.error.message);
  await h.engine.turns.whenIdle();
  return started.value.id;
}
const handoff = () => call("delegate", "task", { description: "Apply the plan", prompt: "Change a.ts using the agreed plan. Preserve the user's restrictions.", agent: "editor" });

it("keeps architect writes blocked and hands one explicit plan to an isolated editor", async () => {
  const model = new ScriptedModel([
    [call("direct", "edit", {}), toolCalls],
    [handoff(), toolCalls],
    [call("apply", "edit", {}), toolCalls],
    [text("Editor report."), stop],
    [text("Architect report."), stop],
  ]);
  const { h, writes } = setup(model);
  const parent = await run(h);
  expect(writes()).toBe(1);
  expect(h.store.toolCallsForTurn(parent)[0]).toMatchObject({ name: "edit", status: "denied" });
  expect(model.requests[0]?.tools.map(item => item.name).sort()).toEqual(["look", "task"]);
  const child = h.engine.listSessions().find(session => session.parent !== null);
  expect(child).toMatchObject({ agent: "editor", model: null, parent: { sessionId: h.sessionId } });
  expect(model.requests[2]?.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Change a.ts using the agreed plan. Preserve the user's restrictions." }] }]);
  expect(h.engine.turns.editedFiles(parent)).toEqual(["a.ts"]);
  expect(h.store.toolCallsForTurn(parent).find(item => item.name === "task")?.output).toContain("Editor report.");
});

it("preserves an explicit model pin through the editor handoff", async () => {
  const model = new ScriptedModel([[handoff(), toolCalls], [text("Editor report."), stop], [text("Done."), stop]]);
  const { h } = setup(model);
  expect(h.engine.updateSession(h.sessionId, { model: "fake/pinned" }).ok).toBe(true);
  await run(h);
  expect(h.engine.listSessions().find(session => session.parent !== null)?.model).toBe("fake/pinned");
  expect(model.requests.every(request => request.model === "fake/pinned")).toBe(true);
});

it("keeps user policy denials effective inside the editor", async () => {
  const model = new ScriptedModel([[handoff(), toolCalls], [call("apply", "edit", {}), toolCalls], [text("The write is denied."), stop], [text("No edit was made."), stop]]);
  const { h, writes } = setup(model, true);
  await run(h);
  expect(writes()).toBe(0);
  const child = h.engine.listSessions().find(session => session.parent !== null)!;
  const turns = h.store.listTurns(child.id);
  expect(h.store.toolCallsForTurn(turns[0]!.id)[0]).toMatchObject({ status: "denied", name: "edit" });
});

it("does not let the architect start an unapproved editing agent", async () => {
  const model = new ScriptedModel([[call("bad-delegate", "task", { description: "Bypass", prompt: "Edit a.ts", agent: "general" }), toolCalls], [text("No editor was started."), stop]]);
  const { h, writes } = setup(model);
  await run(h);
  expect(writes()).toBe(0);
  expect(h.engine.listSessions().filter(session => session.parent !== null)).toHaveLength(0);
});

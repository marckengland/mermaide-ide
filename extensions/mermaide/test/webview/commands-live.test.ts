import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { CommandList, CommandResult, Session, Turn } from "@mermaide/protocol";
import { startCore, until, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function command(core: LiveCore, sessionId: string | null, name: string, args = "", operationKey?: string) {
  const result = await core.bridge.call("executeGlobalCommand", { body: { ...(sessionId ? { sessionId } : {}), command: name, arguments: args, ...(operationKey ? { operationKey } : {}) } });
  if (!result.ok) throw new Error(result.error.message);
  return CommandResult.parse(result.value);
}

it("dispatches shared built-ins through the real Core without creating duplicate draft sessions", async () => {
  const core = await startCore(cleanups, { replies: [] });
  const listed = await core.bridge.call("listCommands", {}); if (!listed.ok) throw new Error(listed.error.message);
  expect(CommandList.parse(listed.value).commands.map((entry) => entry.name).sort()).toEqual(["agent", "bugfix", "compact", "context", "export", "goal", "init", "mcp", "model", "new", "plan", "review", "rewind", "spec", "usage"]);
  expect(await command(core, null, "usage")).toMatchObject({ kind: "output", format: "json" });
  const created = await command(core, null, "new", "Shared command session", "new-session-once");
  const retried = await command(core, null, "new", "Shared command session", "new-session-once");
  expect(created.kind).toBe("session"); expect(retried).toEqual(created);
  const sessions = await core.bridge.call("listSessions", {}); if (!sessions.ok) throw new Error(sessions.error.message);
  expect((sessions.value as { sessions: unknown[] }).sessions).toHaveLength(1);
  if (created.kind !== "session") throw new Error("No session was created.");
  expect(await command(core, created.session.id, "model", "fake/thinker")).toMatchObject({ kind: "session", session: { model: "fake/thinker" } });
  expect(await command(core, created.session.id, "agent", "plan")).toMatchObject({ kind: "session", session: { agent: "plan" } });
  expect(await command(core, created.session.id, "export", "json")).toMatchObject({ kind: "export" });
});

it("continues a real goal through the cheap role until verified completion", async () => {
  const core = await startCore(cleanups, {
    replies: [{ pieces: ["First answer."] }, { pieces: [JSON.stringify({ met: false, reason: "One detail remains.", next_step: "Add the final detail." })] }, { pieces: ["Final answer with the detail."] }, { pieces: [JSON.stringify({ met: true, reason: "The goal is met.", next_step: "" })] }],
    models: (api) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }\nmodels:\n  fake/work: {}\n  fake/cheap: {}\nroles:\n  default: [fake/work]\n  cheap: [fake/cheap]\n`,
  });
  const created = await core.bridge.call("createSession", { body: { title: "Goal fixture", model: "fake/work" } }); if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  await command(core, session.id, "goal", "Answer with both requested details.");
  let state: { status?: string; turns?: number } = {};
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await command(core, session.id, "goal", "status");
    if (result.kind !== "output") throw new Error("No goal state.");
    state = JSON.parse(result.text) as typeof state;
    if (state.status === "met" || state.status === "blocked" || state.status === "stopped") break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  expect(state).toMatchObject({ status: "met", turns: 2 });
  expect(core.bodies.map((body) => (body as { model: string }).model)).toEqual(["work", "cheap", "work", "cheap"]);
});

it("manually compacts completed conversation history through the production summarize role", async () => {
  const long = Array.from({ length: 200 }, (_, index) => createHash("sha256").update(String(index)).digest("hex")).join("\n");
  const core = await startCore(cleanups, { replies: [{ pieces: [long] }, { pieces: [long] }, { pieces: [JSON.stringify({ summary: "The user asked for two fixture answers; preserve the read-only constraint." })] }], models: (api) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }\nmodels:\n  fake/work: {}\n  fake/summary: { contextWindow: 200000, maxOutput: 1000 }\nroles:\n  default: [fake/work]\n  summarize: [fake/summary]\n` });
  const created = await core.bridge.call("createSession", { body: { title: "Manual compaction fixture", model: "fake/work" } }); if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  for (const prompt of ["Give the first fixture answer; do not edit files.", "Give the second fixture answer."]) {
    const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt } }); if (!submitted.ok) throw new Error(submitted.error.message);
    const turn = Turn.parse(submitted.value); let completed = false;
    const stop = core.bridge.onEvent((event) => { const data = event.data as { turnId?: string; to?: string }; if (event.type === "turn.state" && data.turnId === turn.id && data.to === "completed") completed = true; });
    await until(() => completed, "the compaction fixture turn to complete"); stop();
  }
  expect(await command(core, session.id, "compact")).toMatchObject({ kind: "output", text: expect.stringContaining("Conversation compacted;") });
  expect(core.bodies.map((body) => (body as { model: string }).model)).toEqual(["work", "work", "summary"]);
}, 20_000);

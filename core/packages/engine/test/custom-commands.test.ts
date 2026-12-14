import { expect, it } from "vitest";
import { CommandInvocation, CommandList, ok } from "@mermaide/protocol";
import { createBuiltinCommands } from "../src/commands.ts";
import type { ModelRoutingPort } from "../src/router.ts";
import { harness, ScriptedModel, stop, text, untilAborted } from "./support/scripted.ts";
import { fixture } from "../../policy/test/support.ts";
import { join } from "node:path";

it("lists custom provenance and deduplicates custom execution across registry reload", async () => {
  expect(CommandInvocation.safeParse({ command: "explain" }).success).toBe(true);
  const h = harness({ model: new ScriptedModel([[text("Done"), stop]]) });
  let count = 0, template = "Original", available = true;
  const definition = { name: "explain", description: "Explain work", source: "workspace (mermaide)", usage: "/explain [arguments]", requiresSession: false };
  const output = async () => ok({ kind: "output" as const, text: "unused", format: "text" as const });
  const commands = createBuiltinCommands({ engine: h.engine, createSpec: () => { throw new Error("unused"); }, setup: async () => { throw new Error("unused"); }, review: async () => { throw new Error("unused"); }, models: async () => ok({ layers: [], models: [] }), usage: output, mcp: output, compact: output, goal: output,
    custom: { list: () => available ? [definition] : [], execute: async () => { count++; return ok({ kind: "output", text: template, format: "text" }); } },
  });
  try {
    expect(CommandList.parse({ commands: commands.list() }).commands).toHaveLength(16);
    expect(commands.list().find(command => command.name === "explain")).toEqual(definition);
    const first = await commands.execute(h.sessionId, { command: "explain", arguments: "$&", operationKey: "retry" });
    expect(first).toMatchObject({ ok: true, value: { text: "Original" } });
    template = "Changed"; available = false;
    expect(await commands.execute(h.sessionId, { command: "explain", arguments: "$&", operationKey: "retry" })).toEqual(first);
    expect(count).toBe(1);
    expect(await commands.execute(h.sessionId, { command: "explain", arguments: "different", operationKey: "retry" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(await commands.execute(h.sessionId, { command: "explain" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(count).toBe(1);
  } finally { await h.engine.close(); h.db.close(); }
});

it("preserves a turn role through restart and includes it in operation-key ownership", async () => {
  const { workspace } = await fixture(), path = join(workspace, "command-role.db");
  let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
  const roles: (string | null | undefined)[] = [];
  const routing = { select: async (input: { agentRole?: string | null }) => { roles.push(input.agentRole); return "fake/reviewer"; }, decisions: () => [], review: () => {} };
  const first = harness({ path, routing, model: new ScriptedModel([async function* (_request, signal) { entered(); await untilAborted(signal); }]) });
  const submitted = first.engine.turns.submit(first.sessionId, { prompt: "Explain", role: "review", operationKey: "command-role" });
  expect(submitted.ok).toBe(true); if (!submitted.ok) { await first.engine.close(); first.db.close(); throw new Error(submitted.error.message); }
  await ready;
  expect(first.store.getTurn(submitted.value.id)).toMatchObject({ role: "review" });
  expect(first.engine.turns.submit(first.sessionId, { prompt: "Explain", role: "backend", operationKey: "command-role" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
  await first.engine.close(); first.db.close();
  const model = new ScriptedModel([[text("Recovered"), stop]]), second = harness({ path, sessionId: first.sessionId, routing, model });
  try {
    second.engine.turns.recover(); await second.engine.turns.whenIdle();
    expect(second.store.getTurn(submitted.value.id)).toMatchObject({ role: "review" });
    expect(roles).toEqual(["review", "review"]);
    expect(model.requests).toHaveLength(1); expect(model.requests[0]?.model).toBe("fake/reviewer");
    expect(second.engine.turns.get(submitted.value.id)).toMatchObject({ ok: true, value: { state: "completed" } });
  } finally { await second.engine.close(); second.db.close(); }
});

it("recovers a queued command with its role and explicit model before its first routing decision", async () => {
  const { workspace } = await fixture(), path = join(workspace, "queued-command-role.db");
  let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
  const first = harness({ path, model: new ScriptedModel([async function* (_request, signal) { entered(); await untilAborted(signal); }]) });
  expect(first.engine.turns.submit(first.sessionId, { prompt: "Hold the queue" }).ok).toBe(true); await ready;
  const queued = first.engine.turns.submit(first.sessionId, { prompt: "Queued command", role: "review", model: "fake/pinned" });
  expect(queued).toMatchObject({ ok: true, value: { state: "queued", step: 0 } }); if (!queued.ok) throw new Error(queued.error.message);
  await first.engine.close(); first.db.close();
  const selected: { id: string; role: string | null | undefined; model: string | null }[] = [];
  const routing: ModelRoutingPort = { select: async input => { selected.push({ id: input.turn.id, role: input.agentRole, model: input.turn.model }); return input.turn.model ?? "fake/ordinary"; }, decisions: () => [], review: () => {} };
  const model = new ScriptedModel([[text("Recovered"), stop], [text("Queued complete"), stop]]), second = harness({ path, sessionId: first.sessionId, routing, model });
  try {
    expect(second.store.getTurn(queued.value.id)).toMatchObject({ state: "queued", step: 0, role: "review", model: "fake/pinned" });
    second.engine.turns.recover(); await second.engine.turns.whenIdle();
    expect(selected.filter(entry => entry.id === queued.value.id)).toEqual([{ id: queued.value.id, role: "review", model: "fake/pinned" }]);
    expect(model.requests.find(request => request.turnId === queued.value.id)?.model).toBe("fake/pinned");
    expect(second.engine.turns.get(queued.value.id)).toMatchObject({ ok: true, value: { state: "completed" } });
  } finally { await second.engine.close(); second.db.close(); }
});

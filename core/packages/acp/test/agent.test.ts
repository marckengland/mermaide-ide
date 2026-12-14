import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent as sdkAgent, client as sdkClient } from "@agentclientprotocol/sdk";
import { Session, Turn, ok, type CoreClient, type EventEnvelope } from "@mermaide/protocol";
import { createAcpAgent, MemorySessions } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sid = "ses_" + "0".repeat(26), tid = "trn_" + "0".repeat(26);

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "mermaide-acp-")); roots.push(cwd);
  const session = Session.parse({ id: sid, title: "ACP", titleSource: "default", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const turn = Turn.parse({ id: tid, sessionId: sid, ordinal: 1, state: "completed", prompt: "hello", operationKey: null, step: 0, error: null, pendingApprovals: [], agent: "build", model: null, effort: null, references: [], images: [], steers: [], createdAt: session.createdAt, updatedAt: session.updatedAt, endedAt: session.updatedAt });
  const calls: { id: string; request: unknown }[] = [];
  let state = "completed", submit: (() => Promise<void>) | undefined;
  const core = { call: async (id: string, request: unknown) => {
    calls.push({ id, request });
    if (id === "createSession" || id === "getSession") return ok(session);
    if (id === "listSessions") return ok({ sessions: [session] });
    if (id === "listTurns") return ok({ turns: [] });
    if (id === "createTurn") { if (submit) await submit(); return ok({ ...turn, state }); }
    if (id === "getTurn") return ok({ ...turn, state });
    if (id === "abortTurn") { state = "interrupted"; return ok({ ...turn, state }); }
    if (id === "listMessages") return ok({ messages: [] });
    if (id === "listAttention") return ok({ attention: [] });
    if (id === "getPromptContext") return ok({ budget: { inputTokens: 23, providerInputTokens: 20, window: 1000 } });
    if (id === "executeCommand") { turn.sessionId = Session.parse({ ...session, id: "ses_" + "1".repeat(26) }).id; return ok({ kind: "session", session: { ...session, id: turn.sessionId, type: "spec" }, turn: { ...turn } }); }
    throw new Error("Unexpected Core call " + id);
  } } as CoreClient;
  const updates: unknown[] = [];
  const peer = { sessionUpdate: async (update: unknown) => { updates.push(update); }, requestPermission: async () => ({ outcome: { outcome: "selected" as const, optionId: "allow" } }) };
  const adapter = createAcpAgent({ core, cwd, sessions: new MemorySessions(), version: "test" });
  const event = (type: string, data: unknown): EventEnvelope => ({ type, data, seq: 1, schemaVersion: 1, at: session.createdAt });
  return { cwd, core, calls, adapter, peer, updates, event, setState: (value: string) => { state = value; }, onSubmit: (fn: () => Promise<void>) => { submit = fn; } };
}

describe("ACP Core adapter", () => {
  it("negotiates real modes and rejects foreign roots and client MCP configuration", async () => {
    const f = fixture();
    expect((await f.adapter.initialize({ protocolVersion: 1, clientCapabilities: {} })).protocolVersion).toBe(1);
    const result = await f.adapter.newSession({ cwd: f.cwd, mcpServers: [] });
    expect(result.modes?.availableModes.map((mode) => mode.id)).toEqual(["vibe", "plan", "spec", "bugfix"]);
    await expect(f.adapter.newSession({ cwd: tmpdir(), mcpServers: [] })).rejects.toThrow(/workspace/i);
    await expect(f.adapter.newSession({ cwd: f.cwd, mcpServers: [{ name: "untrusted", command: "bad", args: [], env: [] }] })).rejects.toThrow(/MCP/i);
    expect(f.calls.filter((call) => call.id === "createSession")).toHaveLength(1);
  });

  it("streams text and explicit unknown usage before returning the stop reason", async () => {
    const f = fixture(); await f.adapter.initialize({ protocolVersion: 1, clientCapabilities: {} }); await f.adapter.newSession({ cwd: f.cwd, mcpServers: [] });
    f.onSubmit(async () => {
      f.adapter.event(f.event("turn.delta", { sessionId: sid, turnId: tid, text: "hello" }));
      f.adapter.event(f.event("model.usage", { record: { sessionId: sid, turnId: tid, step: 0, input: 20, output: 4, cacheRead: null, cacheWrite: null, reasoning: null }, cost: null }));
    });
    expect(await f.adapter.prompt({ sessionId: sid, prompt: [{ type: "text", text: "hello" }] }, f.peer)).toMatchObject({ stopReason: "end_turn" });
    expect(f.updates).toContainEqual(expect.objectContaining({ sessionId: sid, update: expect.objectContaining({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } }) }));
    expect(f.updates).toContainEqual(expect.objectContaining({ update: expect.objectContaining({ sessionUpdate: "usage_update", used: 20, size: 1000, _meta: expect.objectContaining({ "mermaide/usage": expect.objectContaining({ cacheRead: null, output: 4 }) }) }) }));
  });

  it("uses Core workflow commands and retains the public session ID", async () => {
    const f = fixture(); await f.adapter.initialize({ protocolVersion: 1, clientCapabilities: {} }); await f.adapter.newSession({ cwd: f.cwd, mcpServers: [] });
    await f.adapter.setSessionMode({ sessionId: sid, modeId: "plan" });
    await f.adapter.prompt({ sessionId: sid, prompt: [{ type: "text", text: "build a plan" }] }, f.peer);
    expect(f.calls.find((call) => call.id === "executeCommand")?.request).toMatchObject({ params: { id: sid }, body: { command: "plan", arguments: expect.stringContaining("build a plan") } });
    expect(f.calls.find((call) => call.id === "getTurn")?.request).toMatchObject({ params: { id: tid } });
    expect(f.updates.every((update) => (update as { sessionId: string }).sessionId === sid)).toBe(true);
  });

  it("cancels a turn even when cancel arrives during submission, without affecting another session", async () => {
    const f = fixture(); await f.adapter.initialize({ protocolVersion: 1, clientCapabilities: {} }); await f.adapter.newSession({ cwd: f.cwd, mcpServers: [] }); f.setState("calling_model");
    f.onSubmit(async () => { await f.adapter.cancel({ sessionId: sid }); });
    expect(await f.adapter.prompt({ sessionId: sid, prompt: [{ type: "text", text: "wait" }] }, f.peer)).toMatchObject({ stopReason: "cancelled" });
    expect(f.calls.filter((call) => call.id === "abortTurn")).toEqual([{ id: "abortTurn", request: { params: { id: tid } } }]);
  });

  it("connects through the SDK request parser and negotiates capabilities", async () => {
    const f = fixture();
    const client = sdkClient({ name: "test-client" }).onNotification("session/update", () => undefined);
    const connection = client.connect(f.adapter.app);
    try {
      const initialized = await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(initialized.agentCapabilities?.loadSession).toBe(true);
      const session = await connection.agent.request("session/new", { cwd: f.cwd, mcpServers: [] });
      expect(session.sessionId).toBe(sid);
    } finally { await connection.close(); await f.adapter.close(); }
  });
});

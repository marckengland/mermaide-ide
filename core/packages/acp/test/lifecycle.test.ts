import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Attention, Session, Turn, ok, type CoreClient, type EventEnvelope } from "@mermaide/protocol";
import { createAcpAgent, MemorySessions } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const id = "ses_" + "a".repeat(26), turnId = "trn_" + "b".repeat(26);
const at = new Date().toISOString();
async function setup() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "acp-lifecycle-"))); roots.push(cwd);
  const session = Session.parse({ id, title: "test", titleSource: "default", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at });
  const turn = Turn.parse({ id: turnId, sessionId: id, ordinal: 1, state: "calling_model", prompt: "hello", operationKey: null, step: 0, error: null, pendingApprovals: [], agent: "build", model: null, effort: null, references: [], images: [], steers: [], createdAt: at, updatedAt: at, endedAt: null });
  const calls: { route: string; request: unknown }[] = [];
  let onCreate = async () => undefined;
  const core = { call: async (route: string, request: unknown) => {
    calls.push({ route, request });
    if (route === "createSession" || route === "getSession") return ok(session);
    if (route === "listTurns") return ok({ turns: [] });
    if (route === "createTurn") { await onCreate(); return ok({ ...turn }); }
    if (route === "getTurn") return ok({ ...turn });
    if (route === "listAttention") return ok({ attention: turn.state === "completed" ? [] : [Attention.parse({ id: "att_" + "a".repeat(32), sessionId: id, turnId, kind: "permission", status: "pending", summary: "Allow this write?", options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }], allowText: false, answer: null, createdAt: at, resolvedAt: null, detail: { approvalId: "apr_" + "a".repeat(32), toolCallId: "call", toolName: "write", args: { path: "a.ts" } } })] });
    if (route === "listMessages") return ok({ messages: [{ turnId, role: "assistant", ordinal: 1, parts: [{ type: "text", text: "durable reply" }], createdAt: at }] });
    if (route === "abortTurn") { turn.state = "interrupted"; return ok({ ...turn }); }
    if (route === "answerAttention") { turn.state = "completed"; return ok({}); }
    if (route === "getPromptContext") return ok({});
    throw new Error("Unexpected route " + route);
  } } as CoreClient;
  const updates: unknown[] = [];
  const adapter = createAcpAgent({ core, cwd, sessions: new MemorySessions(), version: "test" });
  await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} }); await adapter.newSession({ cwd, mcpServers: [] });
  const peer = { sessionUpdate: async (value: unknown) => { updates.push(value); }, requestPermission: async () => ({ outcome: { outcome: "selected" as const, optionId: "allow" } }) };
  const event = (type: string, data: unknown): EventEnvelope => ({ seq: 1, schemaVersion: 1, at, type, data });
  return { adapter, peer, updates, calls, turn, event, setCreate: (fn: () => Promise<undefined>) => { onCreate = fn; } };
}

it("recovers final durable text when the completed turn is visible before its SSE delta", async () => {
  const f = await setup(); f.turn.state = "completed";
  await f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "hello" }] }, f.peer);
  expect(f.updates).toContainEqual({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "durable reply" } } });
});

it("forwards a single-use permission decision and ignores duplicate attention events", async () => {
  const f = await setup();
  const card = Attention.parse({ id: "att_" + "a".repeat(32), sessionId: id, turnId, kind: "permission", status: "pending", summary: "Allow this write?", options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }, { id: "allow_workspace", label: "Remember" }], allowText: false, answer: null, createdAt: at, resolvedAt: null, detail: { approvalId: "apr_" + "a".repeat(32), toolCallId: "call", toolName: "write", args: { path: "a.ts" } } });
  let offered: string[] = [];
  const peer = { ...f.peer, requestPermission: async (params: { options: { optionId: string }[] }) => { offered = params.options.map((option) => option.optionId); return { outcome: { outcome: "selected" as const, optionId: "allow" } }; } };
  f.setCreate(async () => { f.adapter.event(f.event("mermaide.attention", { attention: card })); f.adapter.event(f.event("mermaide.attention", { attention: card })); return undefined; });
  await f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "write" }] }, peer);
  expect(offered).toEqual(["allow", "deny"]);
  expect(f.calls.filter((call) => call.route === "answerAttention")).toEqual([{ route: "answerAttention", request: { params: { id: card.id }, body: { optionId: "allow" } } }]);
});

it("waits for delayed submission during disconnect and cancels the resulting owned turn", async () => {
  const f = await setup(); let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setCreate(async () => { await gate; return undefined; });
  const prompt = f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "hello" }] }, f.peer);
  await expect.poll(() => f.calls.some((call) => call.route === "createTurn")).toBe(true);
  let closed = false; const closing = f.adapter.close().then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 20)); expect(closed).toBe(false);
  release(); await closing; expect((await prompt).stopReason).toBe("cancelled");
  expect(f.calls.some((call) => call.route === "abortTurn")).toBe(true);
});

it("keeps unknown token categories explicit when the context window is unavailable", async () => {
  const f = await setup(); f.turn.state = "completed";
  f.setCreate(async () => { f.adapter.event(f.event("model.usage", { record: { sessionId: id, turnId, step: 0, input: null, output: 4, cacheRead: null, cacheWrite: null, reasoning: null } })); return undefined; });
  await f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "hello" }] }, f.peer);
  expect(f.updates).toContainEqual({ sessionId: id, update: { sessionUpdate: "session_info_update", _meta: { "mermaide/usage": { sessionId: id, turnId, step: 0, input: null, output: 4, cacheRead: null, cacheWrite: null, reasoning: null } } } });
  expect(f.updates.some((value) => (value as { update: { sessionUpdate: string } }).update.sessionUpdate === "usage_update")).toBe(false);
});

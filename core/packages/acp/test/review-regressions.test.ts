import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Attention, Session, Turn, err, ok, type CoreClient, type EventEnvelope, type StoredMessage } from "@mermaide/protocol";
import { createAcpAgent, MemorySessions, type SessionBinding } from "../src/index.ts";
import type { SessionNotification, RequestPermissionResponse } from "@agentclientprotocol/sdk";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const id = "ses_" + "f".repeat(26), turnId = "trn_" + "f".repeat(26), at = new Date().toISOString();
const card = Attention.parse({ id: "att_" + "f".repeat(32), sessionId: id, turnId, kind: "permission", status: "pending", summary: "Allow write?", options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }], allowText: false, answer: null, createdAt: at, resolvedAt: null, detail: { approvalId: "apr_" + "f".repeat(32), toolCallId: "call", toolName: "write", args: {} } });
async function fixture(sessions = new MemorySessions()) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "acp-review-"))); roots.push(cwd);
  const session = Session.parse({ id, title: "test", titleSource: "default", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at });
  const turn = Turn.parse({ id: turnId, sessionId: id, ordinal: 1, state: "completed", prompt: "hello", operationKey: null, step: 0, error: null, pendingApprovals: [], agent: "build", model: null, effort: null, references: [], images: [], steers: [], createdAt: at, updatedAt: at, endedAt: at });
  const calls: string[] = [], history: StoredMessage[] = [];
  let onCreate = () => undefined;
  const core = { call: async (route: string) => {
    calls.push(route);
    if (route === "createSession" || route === "getSession") return ok(session);
    if (route === "listTurns") return ok({ turns: [] });
    if (route === "listMessages") return ok({ messages: history });
    if (route === "listAttention") return ok({ attention: [] });
    if (route === "createTurn") { onCreate(); return ok({ ...turn }); }
    if (route === "executeCommand") return ok({ kind: "session", session, turn: { ...turn } });
    if (route === "getTurn") return ok({ ...turn });
    if (route === "abortTurn") { turn.state = "interrupted"; return ok({ ...turn }); }
    if (route === "answerAttention") return err({ status: 409, code: "conflict", message: "already answered" });
    if (route === "getPromptContext") return ok({});
    throw new Error("Unexpected route " + route);
  } } as CoreClient;
  const adapter = createAcpAgent({ core, cwd, sessions, version: "test" });
  await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} }); await adapter.newSession({ cwd, mcpServers: [] });
  const updates: SessionNotification[] = [];
  const peer = { sessionUpdate: async (value: SessionNotification) => { updates.push(value); }, requestPermission: async (): Promise<RequestPermissionResponse> => ({ outcome: { outcome: "selected", optionId: "allow" } }) };
  const event = (type: string, data: unknown): EventEnvelope => ({ seq: 1, schemaVersion: 1, at, type, data });
  return { cwd, adapter, calls, history, turn, peer, updates, event, onCreate: (fn: () => undefined) => { onCreate = fn; } };
}

it("drains updates added while an earlier update is still being delivered", async () => {
  const f = await fixture(); let first!: () => void, last!: () => void, firstStarted = false, lastStarted = false;
  const firstGate = new Promise<void>((resolve) => { first = resolve; }), lastGate = new Promise<void>((resolve) => { last = resolve; });
  f.onCreate(() => { f.adapter.event(f.event("turn.tool_call", { sessionId: id, turnId, toolCallId: "call", name: "read", status: "running" })); return undefined; });
  const peer = { ...f.peer, sessionUpdate: async (value: SessionNotification) => {
    if ("status" in value.update && value.update.status === "in_progress") { firstStarted = true; await firstGate; }
    if ("status" in value.update && value.update.status === "completed") { lastStarted = true; await lastGate; }
    f.updates.push(value);
  } };
  let finished = false;
  const prompt = f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "hello" }] }, peer).then((result) => { finished = true; return result; });
  await expect.poll(() => firstStarted).toBe(true);
  f.adapter.event(f.event("turn.tool_call", { sessionId: id, turnId, toolCallId: "call", name: "read", status: "completed" }));
  first(); await expect.poll(() => lastStarted).toBe(true);
  try { expect(finished).toBe(false); } finally { last(); await prompt; await f.adapter.close(); }
});

it.each(["selected", "cancelled"] as const)("ignores a stale %s permission dialog after another surface answered", async (outcome) => {
  const f = await fixture(); f.turn.state = "calling_model";
  let resolve!: (value: RequestPermissionResponse) => void, dialog = false;
  const answer = new Promise<RequestPermissionResponse>((done) => { resolve = done; });
  const peer = { ...f.peer, requestPermission: async () => { dialog = true; return answer; } };
  f.onCreate(() => { f.adapter.event(f.event("mermaide.attention", { attention: card })); return undefined; });
  const prompt = f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "write" }] }, peer);
  // Capture rejection so the regression cannot create an unhandled promise.
  const result = prompt.catch((error: unknown) => error);
  await expect.poll(() => dialog).toBe(true);
  resolve(outcome === "selected" ? { outcome: { outcome: "selected", optionId: "deny" } } : { outcome: { outcome: "cancelled" } });
  await new Promise((done) => setTimeout(done, 30));
  try { expect(f.calls).not.toContain("abortTurn"); }
  finally { f.turn.state = "completed"; await result; await f.adapter.close(); }
});

it("replays an error result as a failed tool instead of a successful tool", async () => {
  const f = await fixture();
  f.history.push({ turnId: f.turn.id, ordinal: 1, role: "assistant", parts: [{ type: "tool-call", callId: "failed-call", name: "write" }], createdAt: at }, { turnId: f.turn.id, ordinal: 2, role: "user", parts: [{ type: "tool-result", callId: "failed-call", isError: true }], createdAt: at });
  await f.adapter.loadSession({ sessionId: id, cwd: f.cwd, mcpServers: [] }, f.peer);
  expect(f.updates).toContainEqual({ sessionId: id, update: { sessionUpdate: "tool_call", toolCallId: "failed-call", title: "write", status: "failed" } });
});

it("cancels a started workflow when its binding cannot be saved", async () => {
  let writes = 0; const stored = new Map<string, SessionBinding>();
  const sessions = new MemorySessions({ read: (key) => stored.get(key), write: (binding) => { if (++writes === 3) throw new Error("ENOSPC writing ACP binding"); stored.set(binding.id, binding); } });
  const f = await fixture(sessions); await f.adapter.setSessionMode({ sessionId: id, modeId: "plan" });
  await expect(f.adapter.prompt({ sessionId: id, prompt: [{ type: "text", text: "plan it" }] }, f.peer)).rejects.toThrow(/ENOSPC/);
  expect(f.calls.filter((route) => route === "abortTurn")).toHaveLength(1); await f.adapter.close();
});

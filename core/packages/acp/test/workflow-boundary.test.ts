import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Session, SessionId, Turn, TurnId, ok, type CoreClient } from "@mermaide/protocol";
import { createAcpAgent } from "../src/index.ts";

it("starts a fresh Vibe session after a workflow so build replies cannot overwrite its phase document", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "acp-workflow-boundary-"))), at = new Date().toISOString();
  const session = (digit: string, type: "vibe" | "plan", agent: string) => Session.parse({ id: "ses_" + digit.repeat(26), title: "fixture", titleSource: "default", type, mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent, createdAt: at, updatedAt: at });
  const original = session("1", "vibe", "build"), plan = session("2", "plan", "plan"), vibe = session("3", "vibe", "build");
  const submissions: string[] = [], commands: string[] = [];
  const turns = new Map<string, Turn>(); let sequence = 0;
  function makeTurn(id: SessionId) {
    const turn = Turn.parse({ id: TurnId.parse("trn_" + String(++sequence).padStart(26, "0")), sessionId: id, ordinal: 1, state: "completed", prompt: "fixture", operationKey: null, step: 0, error: null, pendingApprovals: [], agent: id === plan.id ? "plan" : "build", model: null, effort: null, references: [], images: [], steers: [], createdAt: at, updatedAt: at, endedAt: at });
    turns.set(turn.id, turn); return turn;
  }
  const core = { call: async (route: string, request: { params?: { id: string }; body?: { command: string } }) => {
    if (route === "createSession") return ok(original);
    if (route === "listTurns") return ok({ turns: [] });
    if (route === "listMessages") return ok({ messages: [] });
    if (route === "executeCommand") { commands.push(request.body!.command); return request.body!.command === "plan" ? ok({ kind: "session", session: plan, turn: makeTurn(plan.id) }) : ok({ kind: "session", session: vibe, turn: null }); }
    if (route === "createTurn") { const id = SessionId.parse(request.params!.id); submissions.push(id); return ok(makeTurn(id)); }
    if (route === "getTurn") return ok(turns.get(request.params!.id));
    throw new Error("Unexpected route " + route);
  } } as CoreClient;
  const adapter = createAcpAgent({ core, cwd, version: "test" });
  const peer = { sessionUpdate: async () => undefined, requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }) };
  try {
    await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const created = await adapter.newSession({ cwd, mcpServers: [] });
    await adapter.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });
    await adapter.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "draft a plan" }] }, peer);
    await adapter.setSessionMode({ sessionId: created.sessionId, modeId: "vibe" });
    await adapter.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "general coding" }] }, peer);
    expect(submissions).toEqual([vibe.id]);
    expect(commands).toEqual(["plan", "new"]);
    expect(submissions).not.toContain(plan.id);
  } finally { await adapter.close(); rmSync(cwd, { recursive: true, force: true }); }
});

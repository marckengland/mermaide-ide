import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { client } from "@agentclientprotocol/sdk";
import { Session, ok, type CoreClient } from "@mermaide/protocol";
import { createAcpAgent, MemorySessions } from "../src/index.ts";

it("offers workflow configuration to clients using set_config_option", async () => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-modes-")));
  const session = Session.parse({ id: "ses_" + "c".repeat(26), title: "test", titleSource: "default", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const core = { call: async () => ok(session) } as CoreClient;
  const adapter = createAcpAgent({ core, cwd, version: "test" });
  const connection = client().onNotification("session/update", () => undefined).connect(adapter.app);
  try {
    await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await connection.agent.request("session/new", { cwd, mcpServers: [] });
    expect(created.configOptions).toContainEqual(expect.objectContaining({ id: "workflow", currentValue: "vibe" }));
    const changed = await connection.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "workflow", value: "spec" });
    expect(changed.configOptions).toContainEqual(expect.objectContaining({ id: "workflow", currentValue: "spec" }));
    await expect(connection.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "permission", value: "allow-all" })).rejects.toThrow();
  } finally { connection.close(); await adapter.close(); rmSync(cwd, { recursive: true, force: true }); }
});

it("lists a remapped workflow once, using its stable ACP identity", async () => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-list-"))), original = "ses_" + "d".repeat(26), target = "ses_" + "e".repeat(26);
  const session = Session.parse({ id: original, title: "old", titleSource: "default", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const core = { call: async () => ok({ sessions: [session, { ...session, id: target, title: "plan" }] }) } as CoreClient;
  const sessions = new MemorySessions(); sessions.set({ id: session.id, coreId: Session.parse({ ...session, id: target }).id, cwd, mode: "plan", boundMode: "plan" });
  const adapter = createAcpAgent({ core, cwd, sessions, version: "test" });
  try { await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} }); expect((await adapter.listSessions({})).sessions.map((item) => item.sessionId)).toEqual([original]); }
  finally { await adapter.close(); rmSync(cwd, { recursive: true, force: true }); }
});

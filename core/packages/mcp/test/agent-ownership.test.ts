import { expect, it } from "vitest";
import { mcpTool } from "../src/tools.ts";
import { parseServers } from "../src/config.ts";
import { AgentRegistry, BUILTIN_AGENTS } from "../../engine/src/agents.ts";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "../../engine/test/support/scripted.ts";

it("carries inline-server ownership through parsing and rejects another agent's fabricated tool call", async () => {
  const parsed = parseServers([{ name: "agent--auditor--local", ownerAgent: "auditor", scope: "workspace", source: { connector: "mermaide", path: "/fixture/agents/auditor.md" }, config: { command: "node" }, overridden: [] }]);
  expect(parsed.specs[0]?.ownerAgent).toBe("auditor");
  let calls = 0;
  const owned = mcpTool({ server: "agent--auditor--local", ownerAgent: "auditor", tool: { name: "echo", inputSchema: { type: "object" } }, call: async () => { calls++; return { content: [{ type: "text", text: "private" }] }; } });
  const model = new ScriptedModel([[call("escape", owned.name, {}), toolCalls], [text("Denied"), stop]]);
  const h = harness({ model, tools: [owned], agents: new AgentRegistry(BUILTIN_AGENTS) });
  expect(h.engine.turns.submit(h.sessionId, { prompt: "Try private server" }).ok).toBe(true); await h.engine.turns.whenIdle();
  expect(calls).toBe(0); expect(model.requests[0]?.tools).toEqual([]);
});

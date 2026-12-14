import { expect, it } from "vitest";
import { AgentRegistry, BUILTIN_AGENTS, agentAllows, type AgentDefinition } from "../src/agents.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, untilAborted } from "./support/scripted.ts";
import { join } from "node:path";
import { policyToolPolicy } from "../src/permissions.ts";
import { fixture as policyFixture } from "../../policy/test/support.ts";

const auditor: AgentDefinition = { name: "auditor", description: "Review only", system: "CUSTOM REVIEW SYSTEM", tools: "all", toolTags: ["read"], model: "fake/reviewer" };

it("enforces explicit tags and agent-owned MCP tools, even for all-tools built-ins", () => {
  expect(agentAllows(auditor, "read-only", "read")).toBe(true);
  expect(agentAllows(auditor, "read-only", "web_fetch")).toBe(false);
  expect(agentAllows(auditor, "read-only", "shell")).toBe(false);
  expect(agentAllows(auditor, "side-effect", "write")).toBe(false);
  expect(agentAllows(BUILTIN_AGENTS[0]!, "side-effect", "mcp:agent--other--local.echo", "other")).toBe(false);
  expect(agentAllows({ ...auditor, toolTags: [] }, "read-only", "read")).toBe(false);
});

it("binds private MCP tools to the same reviewed agent revision", () => {
  const agent: AgentDefinition = { ...auditor, identity: "old", toolTags: ["mcp:local"], inlineServers: { local: "agent--auditor--local" } };
  expect(agentAllows(agent, "side-effect", "mcp:agent--auditor--local.echo", "auditor", "old", "agent--auditor--local")).toBe(true);
  expect(agentAllows(agent, "side-effect", "mcp:agent--auditor--local.echo", "auditor", "new", "agent--auditor--local")).toBe(false);
});

it("never resolves a removed custom agent as build", () => {
  const registry = new AgentRegistry([...BUILTIN_AGENTS, auditor]);
  registry.replaceCustom([]);
  expect(registry.get("auditor")).toBeUndefined();
  expect(() => registry.resolve("auditor")).toThrow(/unavailable|no agent/i);
  expect(registry.get("build")).toBe(BUILTIN_AGENTS[0]);
});

it("pins a custom definition through reload, denies fabricated tools, and keeps history on the next agent", async () => {
  const registry = new AgentRegistry([...BUILTIN_AGENTS, auditor]);
  let executions = 0;
  const model = new ScriptedModel([
    async function* () { registry.replaceCustom([{ ...auditor, system: "NEW SYSTEM", toolTags: ["read", "write"] }]); yield call("bad", "write"); yield toolCalls; },
    [text("Review complete"), stop], [text("Build continues"), stop],
  ]);
  const h = harness({ model, agents: registry, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "read" }) }), tool({ name: "write", effect: "side-effect", run: async () => { executions++; return { output: "changed" }; } })] });
  const first = h.engine.turns.submit(h.sessionId, { prompt: "Review it", agent: "auditor" }); expect(first.ok).toBe(true);
  await h.engine.turns.whenIdle();
  expect(executions).toBe(0); expect(model.requests[0]?.system).toContain("CUSTOM REVIEW SYSTEM"); expect(model.requests[1]?.system).toContain("CUSTOM REVIEW SYSTEM");
  expect(model.requests[0]?.model).toBe("fake/reviewer"); expect(model.requests[0]?.tools.map(tool => tool.name)).toEqual(["read"]);
  expect(h.engine.turns.submit(h.sessionId, { prompt: "Now build", agent: "build", model: "fake/pinned" }).ok).toBe(true);
  await h.engine.turns.whenIdle(); expect(model.requests[2]?.model).toBe("fake/pinned");
  expect(JSON.stringify(model.requests[2]?.messages)).toContain("Review complete");
});

it("gives an explicit model pin precedence over the custom default", async () => {
  const model = new ScriptedModel([[text("Done"), stop]]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, auditor]) });
  expect(h.engine.turns.submit(h.sessionId, { prompt: "Review", agent: "auditor", model: "fake/pinned" }).ok).toBe(true);
  await h.engine.turns.whenIdle(); expect(model.requests[0]?.model).toBe("fake/pinned");
});

it("delegates to a custom agent with isolated context, inherited model pin, and only a final summary", async () => {
  const model = new ScriptedModel([
    [call("delegate", "task", { description: "Audit", prompt: "CHILD PROMPT", agent: "auditor" }), toolCalls],
    [text("CHILD SUMMARY"), stop], [text("PARENT FINAL"), stop],
  ]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, auditor]), subagents: true });
  const submitted = h.engine.turns.submit(h.sessionId, { prompt: "PRIVATE PARENT CONTEXT", model: "fake/pinned" }); expect(submitted.ok).toBe(true);
  await h.engine.turns.whenIdle();
  expect(model.requests).toHaveLength(3); expect(model.requests[1]?.model).toBe("fake/pinned");
  expect(model.requests[0]?.tools.find(tool => tool.name === "task")?.description).toContain("auditor");
  expect(JSON.stringify(model.requests[1]?.messages)).toContain("CHILD PROMPT"); expect(JSON.stringify(model.requests[1]?.messages)).not.toContain("PRIVATE PARENT CONTEXT");
  expect(JSON.stringify(model.requests[2]?.messages)).toContain("CHILD SUMMARY");
  expect(h.engine.listSessions().filter(session => session.parent !== null)).toHaveLength(1);
});

it("does not let a restricted custom parent delegate to an unrestricted built-in", async () => {
  const model = new ScriptedModel([[call("delegate", "task", { description: "Escalate", prompt: "Write", agent: "general" }), toolCalls], [text("Denied"), stop]]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, auditor]), subagents: true });
  expect(h.engine.turns.submit(h.sessionId, { prompt: "Review", agent: "auditor" }).ok).toBe(true);
  await h.engine.turns.whenIdle();
  expect(h.engine.listSessions().filter(session => session.parent !== null)).toEqual([]);
  expect(model.requests).toHaveLength(2);
});

it("keeps a parent's scoped deny in the isolated custom child", async () => {
  const { engine: policy } = await policyFixture();
  const parent: AgentDefinition = { ...auditor, name: "coordinator", permissionLayers: [{ source: "workspace", origin: "agent:coordinator", file: null, config: { version: 1, rules: [{ kind: "read", pattern: "secret.txt", decision: "deny" }] } }] };
  const child: AgentDefinition = { ...auditor, permissionLayers: [{ source: "workspace", origin: "agent:auditor", file: null, config: { version: 1, rules: [{ kind: "read", pattern: "secret.txt", decision: "allow" }] } }] };
  let reads = 0;
  const model = new ScriptedModel([
    [call("delegate", "task", { description: "Audit", prompt: "Read secret", agent: "auditor" }), toolCalls],
    [call("read", "read", {}), toolCalls], [text("Child denied"), stop], [text("Parent done"), stop],
  ]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, parent, child]), subagents: true, policy: policyToolPolicy(policy), tools: [tool({ name: "read", effect: "read-only", permissions: () => [{ kind: "read", target: "secret.txt" }], run: async () => { reads++; return { output: "private" }; } })] });
  expect(h.engine.turns.submit(h.sessionId, { prompt: "Coordinate", agent: "coordinator" }).ok).toBe(true); await h.engine.turns.whenIdle();
  expect(model.requests).toHaveLength(4); expect(reads).toBe(0);
  expect(JSON.stringify(model.requests[2]?.messages)).toContain("denied");
});

it.each([["ask", "allow"], ["allow", "ask"]])("retains explicit asks with parent %s and child %s", async (parentDecision, childDecision) => {
  const { engine: policy } = await policyFixture(); let reads = 0;
  const layer = (name: string, decision: string) => ({ source: "workspace" as const, origin: `agent:${name}`, file: null, config: { version: 1, rules: [{ kind: "read", pattern: "guarded.txt", decision }] } });
  const parent: AgentDefinition = { ...auditor, name: "coordinator", permissionLayers: [layer("coordinator", parentDecision!)] };
  const child: AgentDefinition = { ...auditor, permissionLayers: [layer("auditor", childDecision!)] };
  const model = new ScriptedModel([[call("delegate", "task", { description: "Audit", prompt: "Read", agent: "auditor" }), toolCalls], [call("guarded", "read", {}), toolCalls], [text("Child done"), stop], [text("Parent done"), stop]]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, parent, child]), subagents: true, policy: policyToolPolicy(policy), tools: [tool({ name: "read", effect: "read-only", permissions: () => [{ kind: "read", target: "guarded.txt" }], run: async () => { reads++; return { output: "guarded" }; } })] });
  try {
    const started = h.engine.turns.submit(h.sessionId, { prompt: "Coordinate", agent: "coordinator" }); expect(started.ok).toBe(true);
    let asked = false;
    for (let index = 0; index < 200 && !asked; index++) { await new Promise(resolve => setTimeout(resolve, 2)); const cards = h.engine.turns.listAttention({}); asked = cards.ok && cards.value.some(card => card.kind === "permission" && card.detail.toolName === "read"); }
    expect(reads).toBe(0); expect(asked).toBe(true);
  } finally { await h.engine.close(); h.db.close(); }
});

it("ships the specified security-verifier with read-only capabilities", () => {
  const verifier = new AgentRegistry().get("security-verifier");
  expect(verifier?.tools).toBe("read-only"); expect(verifier?.writeScope).toEqual({ kind: "none" });
});

it("does not recover a custom turn under a newer, broader definition", async () => {
  const { workspace } = await policyFixture(); const path = join(workspace, "custom-restart.db");
  let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
  const first = harness({ path, model: new ScriptedModel([async function* (_request, signal) { entered(); await untilAborted(signal); }]), agents: new AgentRegistry([...BUILTIN_AGENTS, auditor]) });
  const submitted = first.engine.turns.submit(first.sessionId, { prompt: "Review", agent: "auditor" }); expect(submitted.ok).toBe(true); if (!submitted.ok) throw new Error(submitted.error.message);
  await ready; await first.engine.close(); first.db.close();
  const model = new ScriptedModel([[text("Must not run"), stop]]);
  const second = harness({ path, sessionId: first.sessionId, model, agents: new AgentRegistry([...BUILTIN_AGENTS, { ...auditor, toolTags: ["read", "write"] }]) });
  try {
    second.engine.turns.recover(); await second.engine.turns.whenIdle();
    expect(model.requests).toHaveLength(0);
    expect(second.engine.turns.get(submitted.value.id)).toMatchObject({ ok: true, value: { state: "failed", error: expect.stringMatching(/snapshot|definition|new turn/i) } });
  } finally { await second.engine.close(); second.db.close(); }
});

it("retains the admitted definition when a user stops and resumes without restarting Core", async () => {
  let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
  const registry = new AgentRegistry([...BUILTIN_AGENTS, auditor]);
  const model = new ScriptedModel([async function* (_request, signal) { entered(); await untilAborted(signal); }, [text("Resumed safely"), stop]]);
  const h = harness({ model, agents: registry });
  const result = h.engine.turns.submit(h.sessionId, { prompt: "Review", agent: "auditor" }); if (!result.ok) throw new Error(result.error.message);
  await ready; h.engine.turns.abort(result.value.id); await h.engine.turns.whenIdle(); registry.replaceCustom([]);
  expect(h.engine.turns.resume(result.value.id).ok).toBe(true); await h.engine.turns.whenIdle();
  expect(h.engine.turns.get(result.value.id)).toMatchObject({ ok: true, value: { state: "completed" } });
  expect(model.requests).toHaveLength(2); expect(model.requests[1]?.system).toContain("CUSTOM REVIEW SYSTEM");
});

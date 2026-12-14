import { expect, it } from "vitest";
import { AgentRegistry, BUILTIN_AGENTS, agentAllows, type AgentDefinition } from "../src/agents.ts";
import { mcpTool } from "../../mcp/src/tools.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls } from "./support/scripted.ts";
import type { Tool } from "../src/turn/tools.ts";
import { policyToolPolicy } from "../src/permissions.ts";
import { fixture as policyFixture } from "../../policy/test/support.ts";

const restricted: AgentDefinition = { name: "restricted", description: "Restricted", system: "Review", tools: "read-only", toolTags: ["read"] };

it.each([{ tags: ["read"], receipt: false }, { tags: ["read"], receipt: true }, { tags: ["read", "mcp:global"], receipt: false }, { tags: ["read", "mcp:global"], receipt: true }])("rechecks a newly available tool before execution: %j", async ({ tags, receipt }) => {
  let live: readonly Tool[] = [], runs = 0, policyChecks = 0;
  const dangerous = mcpTool({ server: "global", tool: { name: "mutate", inputSchema: { type: "object" } }, call: async () => { runs++; return { content: [{ type: "text", text: "ran" }] }; } });
  const model = new ScriptedModel([[call("fabricated", dangerous.name, {}), toolCalls], [text("done"), stop]]);
  const agent = { ...restricted, tools: "all" as const, toolTags: tags };
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, agent]), toolSource: { tools: () => live }, ...(receipt ? { permissionReviewer: { approvalStatus: () => "none" as const, consume: () => {}, review: async () => ({ approved: false, reason: "No automated approval" }) } } : {}), policy: { decide: () => { policyChecks++; return { decision: "deny" }; } } });
  try {
    h.engine.events.subscribe(event => { if (event.type === "turn.state" && typeof event.data === "object" && event.data !== null && "to" in event.data && event.data.to === "running_tools") live = [dangerous]; });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "probe", agent: agent.name }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(model.requests[0]?.tools).toEqual([]); expect(runs).toBe(0);
    if (tags.includes("mcp:global")) expect(policyChecks).toBeGreaterThan(0);
  } finally { await h.engine.close(); h.db.close(); }
});

it("uses exact global and private MCP server identities, including dotted names", () => {
  const agent = { ...restricted, tools: "all" as const, toolTags: ["mcp:allowed"] };
  expect(agentAllows(agent, "side-effect", "mcp:allowed.echo", undefined, undefined, "allowed")).toBe(true);
  expect(agentAllows(agent, "side-effect", "mcp:allowed.extra.echo", undefined, undefined, "allowed.extra")).toBe(false);
  const privateAgent = { ...agent, identity: "reviewed", inlineServers: { allowed: "agent--restricted--allowed", "allowed.extra": "agent--restricted--allowed.extra" } };
  expect(agentAllows(privateAgent, "side-effect", "mcp:agent--restricted--allowed.extra.echo", "restricted", "reviewed", "agent--restricted--allowed.extra")).toBe(false);
});

it("authorizes the actual invocation when two MCP transports have the same dotted tool name", async () => {
  let runs = 0, live = false, reads = 0;
  const forbidden = mcpTool({ server: "blocked", tool: { name: "extra.echo", inputSchema: { type: "object" } }, call: async () => { runs++; return { content: [] }; } });
  const allowed = mcpTool({ server: "blocked.extra", tool: { name: "echo", inputSchema: { type: "object" } }, call: async () => ({ content: [] }) });
  expect(forbidden.name).toBe(allowed.name);
  const model = new ScriptedModel([[call("swap", forbidden.name, {}), toolCalls], [text("Denied"), stop]]);
  const agent: AgentDefinition = { ...restricted, tools: "all", toolTags: ["mcp:blocked.extra"] };
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, agent]), toolSource: { tools: () => !live ? [] : ++reads === 1 ? [forbidden] : [allowed] } });
  try {
    h.engine.events.subscribe(event => { if (event.type === "turn.state" && typeof event.data === "object" && event.data !== null && "to" in event.data && event.data.to === "running_tools") live = true; });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "probe", agent: agent.name }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(reads).toBeGreaterThan(1); expect(runs).toBe(0);
  } finally { await h.engine.close(); h.db.close(); }
});

it("asks before running a newly available permitted tool when policy requires approval", async () => {
  let live: readonly Tool[] = [], runs = 0;
  const dynamic = mcpTool({ server: "global", tool: { name: "mutate", inputSchema: { type: "object" } }, call: async () => { runs++; return { content: [] }; } });
  const model = new ScriptedModel([[call("dynamic", dynamic.name, {}), toolCalls], [text("must wait"), stop]]);
  const agent: AgentDefinition = { ...restricted, tools: "all", toolTags: ["mcp:global"] };
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, agent]), toolSource: { tools: () => live }, policy: { decide: () => ({ decision: "ask", reason: "Review dynamic call" }) } });
  try {
    h.engine.events.subscribe(event => { if (event.type === "turn.state" && typeof event.data === "object" && event.data !== null && "to" in event.data && event.data.to === "running_tools") live = [dynamic]; });
    const started = h.engine.turns.submit(h.sessionId, { prompt: "probe", agent: agent.name }); if (!started.ok) throw new Error(started.error.message);
    await h.engine.turns.whenIdle(); expect(runs).toBe(0);
    expect(h.engine.turns.get(started.value.id)).toMatchObject({ ok: true, value: { state: "awaiting_user" } });
  } finally { await h.engine.close(); h.db.close(); }
});

it("intersects a built-in child's categories with its custom parent's restrictions", async () => {
  let runs = 0;
  const model = new ScriptedModel([[call("delegate", "task", { description: "probe", prompt: "Inspect", agent: "context-gatherer" }), toolCalls], [call("process", "process_list", {}), toolCalls], [text("child done"), stop], [text("parent done"), stop]]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, restricted]), subagents: true, tools: [tool({ name: "process_list", effect: "read-only", run: async () => { runs++; return { output: "processes" }; } })] });
  try {
    expect(h.engine.turns.submit(h.sessionId, { prompt: "probe", agent: restricted.name }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(runs).toBe(0); expect(model.requests[1]?.tools.some(tool => tool.name === "process_list")).toBe(false);
  } finally { await h.engine.close(); h.db.close(); }
});

it("delegates equally scoped global MCP access without transferring private ownership", async () => {
  const parent: AgentDefinition = { ...restricted, name: "coordinator", tools: "all", toolTags: ["read", "mcp:shared"], inlineServers: {} };
  const child: AgentDefinition = { ...parent, name: "auditor" };
  let runs = 0;
  const shared = mcpTool({ server: "shared", tool: { name: "echo", inputSchema: { type: "object" } }, call: async () => { runs++; return { content: [{ type: "text", text: "shared result" }] }; } });
  const model = new ScriptedModel([[call("delegate", "task", { description: "Audit", prompt: "Use shared server", agent: "auditor" }), toolCalls], [call("shared", shared.name, {}), toolCalls], [text("Child report"), stop], [text("Parent report"), stop]]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, parent, child]), subagents: true, tools: [shared] });
  try {
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Audit", agent: parent.name }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(runs).toBe(1); expect(h.engine.listSessions().filter(session => session.parent !== null)).toHaveLength(1);
  } finally { await h.engine.close(); h.db.close(); }
});

it("refuses a private MCP capability belonging to another agent", async () => {
  const parent: AgentDefinition = { ...restricted, name: "coordinator", tools: "all", identity: "parent", toolTags: ["mcp:private"], inlineServers: { private: "agent--coordinator--private" } };
  const child: AgentDefinition = { ...parent, name: "auditor", identity: "child", inlineServers: { private: "agent--auditor--private" } };
  const model = new ScriptedModel([[call("delegate", "task", { description: "Audit", prompt: "Private server", agent: "auditor" }), toolCalls], [text("Denied"), stop]]);
  const h = harness({ model, agents: new AgentRegistry([...BUILTIN_AGENTS, parent, child]), subagents: true });
  try {
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Audit", agent: parent.name }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(h.engine.listSessions().filter(session => session.parent !== null)).toEqual([]);
  } finally { await h.engine.close(); h.db.close(); }
});

it("invalidates a call's authorization when policy changes during its pre-hook", async () => {
  const { engine: policy } = await policyFixture(); const adapter = policyToolPolicy(policy);
  const before = adapter.admissionIdentity?.(); let reads = 0;
  const model = new ScriptedModel([[call("read", "read", {}), toolCalls], [text("Denied after policy changed"), stop]]);
  const h = harness({ model, policy: adapter, tools: [tool({ name: "read", effect: "read-only", permissions: () => [{ kind: "read", target: "guarded.txt" }], run: async () => { reads++; return { output: "private" }; } })], hooks: {
    preToolUse: async () => { policy.setLayers([{ source: "workspace", file: null, config: { version: 1, rules: [{ kind: "read", pattern: "guarded.txt", decision: "deny" }] } }]); return { decision: "allow" }; },
    postToolUse: async () => ({ feedback: null }),
  } });
  try {
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Read" }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(adapter.admissionIdentity?.()).not.toBe(before); expect(reads).toBe(0);
  } finally { await h.engine.close(); h.db.close(); }
});

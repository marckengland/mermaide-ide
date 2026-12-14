import { expect, it } from "vitest";
import { AgentRegistry, BUILTIN_AGENTS, type AgentDefinition } from "../src/agents.ts";
import { createPearlsTool, pearlSuggestions, type PearlCapability, type PearlsHost } from "../src/pearls.ts";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "./support/scripted.ts";
import type { ToolContext } from "../src/turn/tools.ts";

const revision = "a".repeat(64);
const entry: PearlCapability = { name: "kit", description: "Review a project", revision, capability: "pearl.kit", keywords: ["review"], steering: [{ name: "guide", path: "/owned/steering/guide.md" }], skills: [{ name: "explain", path: "/owned/skills/explain/SKILL.md" }], servers: ["local"] };
function fixture() {
  let admitted = true, activated = 0, used = 0, context: ToolContext | undefined;
  const host: PearlsHost = {
    list: () => admitted ? [entry] : [],
    activate: async (_entry, ctx) => { activated++; context = ctx; return [{ server: "local", name: "echo", inputSchema: { type: "object", properties: { secretSchemaMarker: { type: "string" } } } }]; },
    use: async (_entry, _input, ctx) => { used++; context = ctx; return { output: "Final MCP result" }; },
    read: async () => ({ output: "Original resource" }),
  };
  return { host, tool: createPearlsTool(host), revoke: () => { admitted = false; }, counts: () => ({ activated, used }), context: () => context };
}
const activate = { action: "activate", name: "kit", revision };
const use = { action: "use", name: "kit", revision, server: "local", tool: "echo", arguments: { value: "hello" } };

it("offers only the generic interface and returns schemas only after explicit activation", async () => {
  const f = fixture(), model = new ScriptedModel([[call("list", "pearls", { action: "list" }), toolCalls], [call("activate", "pearls", activate), toolCalls], [call("use", "pearls", use), toolCalls], [text("done"), stop]]);
  const h = harness({ model, tools: [f.tool] });
  try {
    expect(f.counts()).toEqual({ activated: 0, used: 0 }); expect(JSON.stringify(f.tool.inputSchema)).not.toContain("secretSchemaMarker");
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Review" }).ok).toBe(true); await h.engine.turns.whenIdle();
    for (const request of model.requests) expect(request.tools.map(tool => tool.name)).toEqual(["pearls"]);
    expect(JSON.stringify(model.requests[1]?.messages)).not.toContain("secretSchemaMarker"); expect(JSON.stringify(model.requests[2]?.messages)).toContain("secretSchemaMarker");
    expect(JSON.stringify(model.requests[3]?.messages)).toContain("Final MCP result"); expect(f.counts()).toEqual({ activated: 1, used: 1 });
    expect(f.context()).toMatchObject({ sessionId: h.sessionId, agent: "build" }); expect(f.context()?.callId).toBeTruthy(); expect(f.context()?.idempotencyKey).toBeTruthy();
  } finally { await h.engine.close(); h.db.close(); }
});

it.each([{ tags: ["read"], tools: "all" as const, allowed: false }, { tags: ["write"], tools: "all" as const, allowed: false }, { tags: ["mcp:pearl.kit"], tools: "read-only" as const, allowed: false }, { tags: ["mcp:pearl.kit"], tools: "all" as const, allowed: true }, { tags: ["mcp:pearl.kit.extra"], tools: "all" as const, allowed: false }])("enforces the exact per-action bundle capability: %j", async ({ tags, tools, allowed }) => {
  const f = fixture(), agent: AgentDefinition = { name: "custom", description: "Custom", system: "Custom", tools, toolTags: tags };
  const model = new ScriptedModel([[call("activate", "pearls", activate), toolCalls], [text("done"), stop]]);
  const h = harness({ model, tools: [f.tool], agents: new AgentRegistry([...BUILTIN_AGENTS, agent]) });
  try {
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Review", agent: agent.name }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(f.counts().activated).toBe(allowed ? 1 : 0);
    if (tags[0] === "mcp:pearl.kit") expect(model.requests[0]?.tools.map(tool => tool.name)).toEqual(["pearls"]);
  } finally { await h.engine.close(); h.db.close(); }
});

it("passes exact MCP and resource actions through policy and rechecks after hooks", async () => {
  const f = fixture(), actions: unknown[] = [];
  const model = new ScriptedModel([[call("use", "pearls", use), toolCalls], [text("done"), stop]]);
  const h = harness({ model, tools: [f.tool], policy: { decide: input => { actions.push(input.actions); return "allow"; } }, hooks: { preToolUse: async () => { f.revoke(); return { decision: "allow" }; }, postToolUse: async () => ({ feedback: null }) } });
  try {
    expect(f.tool.permissions?.({ action: "readSkill", name: "kit", revision, resource: "explain" })).toEqual([{ kind: "read", target: "/owned/skills/explain/SKILL.md" }]);
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Review" }).ok).toBe(true); await h.engine.turns.whenIdle();
    expect(actions).toContainEqual([{ kind: "mcp", target: "pearl.kit.local.echo" }]); expect(f.counts().used).toBe(0);
  } finally { await h.engine.close(); h.db.close(); }
});

it.each(["ask", "deny"] as const)("keeps %s policy decisions before activation", async decision => {
  const f = fixture(), model = new ScriptedModel([[call("activate", "pearls", activate), toolCalls], [text("done"), stop]]);
  const h = harness({ model, tools: [f.tool], policy: { decide: () => decision } });
  try { expect(h.engine.turns.submit(h.sessionId, { prompt: "Review" }).ok).toBe(true); await h.engine.turns.whenIdle(); expect(f.counts().activated).toBe(0); }
  finally { await h.engine.close(); h.db.close(); }
});

it("matches bounded whole keywords and stems without activation or schemas", () => {
  const f = fixture();
  expect(pearlSuggestions(f.host.list(), "reviewing these changes")).toEqual([entry]);
  expect(pearlSuggestions(f.host.list(), "preview the page")).toEqual([]);
  expect(pearlSuggestions(Array.from({ length: 500 }, (_, index) => ({ ...entry, name: `kit-${index}` })), "review")).toHaveLength(3);
  expect(f.counts()).toEqual({ activated: 0, used: 0 });
});

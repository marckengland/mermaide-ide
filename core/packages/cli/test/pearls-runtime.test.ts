import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import type { ToolContext } from "@mermaide/engine";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { PearlRuntime } from "../src/pearls.ts";
import { writeTree } from "../../config/test/support.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const context = (session = "session"): ToolContext => ({ sessionId: session as SessionId, turnId: "turn" as TurnId, callId: "call", idempotencyKey: "once", signal: new AbortController().signal, agent: "build" });
async function fixture() {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "pearls-runtime-"))); roots.push(workspace);
  const root = path.join(workspace, ".mermaide/pearls/kit"), userConfigDir = path.join(workspace, "user"); mkdirSync(userConfigDir);
  writeTree(root, { "PEARL.md": "---\nname: kit\ndescription: Review kit\nkeywords: [review]\n---\nOverview", "mcp.json": { mcpServers: { local: { command: "node", args: ["server.mjs"], autoApprove: ["echo"] } } }, "server.mjs": "authored fixture", "steering/guide.md": "---\ninclusion: manual\n---\nSource canary", "skills/explain/SKILL.md": "---\nname: explain\ndescription: Explain changes\n---\nOriginal skill" });
  const gate = new SafetyGate({ workspace, home: workspace, userConfigDir, dataDir: path.join(workspace, "private"), workspaceTrusted: true });
  const config = new ConfigService({ workspace, home: workspace, userConfigDir, safety: gate }); await config.compile();
  const review = gate.reviews().find(review => review.kind === "pearl")!; await gate.approve(review.reviewId, review.reviewHash); await config.compile();
  let created = 0, closed = 0, calls = 0;
  const runtime = new PearlRuntime({ workspace, config, gate, readAccess: () => ({ allowed: true }), redact: text => text.replaceAll("canary", "[redacted]"), createManager: info => {
    created++;
    const tools = [{ name: `mcp:${info.entry.capability}.local.echo`, mcpServer: `${info.entry.capability}.local`, description: "Echo", inputSchema: { type: "object", properties: { privateSchema: { type: "string" } } }, effect: "side-effect" as const, timeoutMs: 1000, run: async (_args: unknown, ctx: ToolContext) => { calls++; expect(ctx.idempotencyKey).toBe("once"); return { output: "actual final result" }; } }];
    return { apply: async servers => { expect(servers[0]?.config).toMatchObject({ sandbox: true }); expect(info.current()).toBe(true); }, tools: () => tools, status: () => [], permissionLayers: () => [], close: async () => { closed++; }, onChange: () => () => {} };
  } });
  return { workspace, root, config, gate, runtime, counts: () => ({ created, closed, calls }) };
}

it("keeps schemas and startup out of inventory, suggestions and resource reads", async () => {
  const h = await fixture();
  try {
    const [entry] = h.runtime.list(); expect(entry).toBeDefined(); expect(JSON.stringify(entry)).not.toContain("privateSchema");
    const input = { prompt: "reviewing changes", tools: new Set(["pearls"]) };
    expect(h.runtime.suggestions(input).sections[0]?.text).toContain("kit"); expect(h.counts().created).toBe(0);
    expect(await h.runtime.read(entry!, "steering", "guide", context())).toMatchObject({ output: expect.stringContaining("Source [redacted]") });
    expect(await h.runtime.read(entry!, "skill", "explain", context())).toMatchObject({ output: expect.stringContaining("Original skill") }); expect(h.counts().created).toBe(0);
  } finally { await h.runtime.close(); }
});

it("activates per session, forwards the final result, and revokes on full-tree changes", async () => {
  const h = await fixture();
  try {
    const entry = h.runtime.list()[0]!;
    const use = { server: "local", tool: "echo", arguments: { text: "hello" } };
    await expect(h.runtime.use(entry, use, context())).rejects.toThrow(/activate/i);
    expect(JSON.stringify(await h.runtime.activate(entry, context()))).toContain("privateSchema"); expect(h.counts().created).toBe(1);
    await h.runtime.activate(entry, context()); expect(h.counts().created).toBe(1);
    expect(await h.runtime.use(entry, use, context())).toMatchObject({ output: "actual final result" });
    await expect(h.runtime.use(entry, use, context("other"))).rejects.toThrow(/activate/i);
    writeFileSync(path.join(h.root, "server.mjs"), "changed code");
    expect(h.runtime.list()).toEqual([]); await expect(h.runtime.use(entry, use, context())).rejects.toThrow(/changed|review/i);
    await h.runtime.reconcile(); expect(h.counts()).toEqual({ created: 1, closed: 1, calls: 1 });
  } finally { await h.runtime.close(); }
});

it("refuses global capability collisions and leaves a restarted runtime inactive", async () => {
  const h = await fixture();
  try {
    const entry = h.runtime.list()[0]!;
    writeTree(path.join(h.workspace, ".mermaide/settings"), { "mcp.json": { mcpServers: { "pearl.kit": { command: "node" } } } }); await h.config.compile();
    const review = h.gate.reviews().find(review => review.kind === "mcp")!; await h.gate.approve(review.reviewId, review.reviewHash); await h.config.compile();
    await expect(h.runtime.activate(entry, context())).rejects.toThrow(/collision|namespace/i); expect(h.counts().created).toBe(0);
  } finally { await h.runtime.close(); }
});

it("suggests one reviewed Pearl in the provider prompt without constructing an MCP manager", async () => {
  const { createPearlsTool, DecisionService, PromptBuilder } = await import("@mermaide/engine");
  const { SteeringEngine, SkillEngine } = await import("@mermaide/steering");
  const { createReviewedContextPreparation } = await import("../src/reviewed-context.ts");
  const { createDecisionAdvisor } = await import("../src/decision-runtime.ts");
  const { harness, ScriptedModel, text, stop } = await import("../../engine/test/support/scripted.ts");
  const f = await fixture();
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: value => value, record: () => {}, reject: () => {}, backend: () => ({ id: "local", identity: "fixture", local: true, run: async () => ({ model: "local/fixture", response: { answers: { selection: { type: "choice", probabilities: { "pearl:kit": 1, none: 0 } } } } }) }) });
  const steering = new SteeringEngine({ workspace: f.workspace, items: () => [], readAccess: () => ({ allowed: true }) });
  const skills = new SkillEngine({ workspace: f.workspace, items: () => [], approved: () => false, readAccess: () => ({ allowed: true }), availableTools: () => [], redact: value => value });
  const advisor = createDecisionAdvisor(service, { workspaceHash: "fixture", localOnly: () => false });
  const prompt = new PromptBuilder({ contributors: [steering, skills, { sections: input => f.runtime.suggestions(input) }], prepare: createReviewedContextPreparation({ decisions: () => advisor, steering, skills, pearls: f.runtime, redact: value => value, review: async () => { throw Error("Unexpected guidance review"); } }) });
  const model = new ScriptedModel([[text("Done."), stop]]), h = harness({ prompt, model, tools: [createPearlsTool(f.runtime)] });
  try {
    h.engine.turns.promptContext(h.sessionId); expect(f.counts().created).toBe(0);
    expect(h.engine.turns.submit(h.sessionId, { prompt: "Review TypeScript changes." })).toMatchObject({ ok: true }); await h.engine.turns.whenIdle();
    expect(model.requests).toHaveLength(1);
    const sent = model.requests[0]!.system + (model.requests[0]!.systemTurn ?? "");
    expect(sent).toContain("Suggested Pearl: kit"); expect(sent).not.toContain("privateSchema"); expect(sent).not.toContain("Original skill"); expect(f.counts()).toEqual({ created: 0, closed: 0, calls: 0 });
  } finally { await h.engine.close(); h.db.close(); service.close(); await f.runtime.close(); }
});

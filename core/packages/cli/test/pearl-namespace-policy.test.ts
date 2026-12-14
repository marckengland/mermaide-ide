import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { createPearlsTool, policyToolPolicy, type ToolContext } from "@mermaide/engine";
import { autoApproveLayers, parseServers } from "@mermaide/mcp";
import { PolicyEngine } from "@mermaide/policy";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { PearlRuntime } from "../src/pearls.ts";
import { writeTree } from "../../config/test/support.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const context: ToolContext = { sessionId: "session" as SessionId, turnId: "turn" as TurnId, callId: "call", idempotencyKey: "once", signal: new AbortController().signal };
async function fixture() {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-namespace-"))); roots.push(workspace); const userConfigDir = path.join(workspace, "user"); mkdirSync(userConfigDir);
  const gate = new SafetyGate({ workspace, home: workspace, userConfigDir, dataDir: path.join(workspace, "private"), workspaceTrusted: true });
  const config = new ConfigService({ workspace, home: workspace, userConfigDir, safety: gate });
  let created = 0;
  const runtime = new PearlRuntime({ workspace, config, gate, readAccess: () => ({ allowed: true }), redact: text => text, createManager: () => {
    created++; let layers: ReturnType<typeof autoApproveLayers> = [];
    return { apply: async servers => { layers = autoApproveLayers(parseServers(servers).specs); }, tools: () => [], status: () => [], permissionLayers: () => layers, close: async () => {}, onChange: () => () => {} };
  } });
  const approve = async () => { await config.compile(); for (const review of gate.reviews()) await gate.approve(review.reviewId, review.reviewHash); await config.compile(); };
  const bundle = (name: string, servers: Record<string, unknown>) => writeTree(path.join(workspace, ".mermaide/pearls", name), { ".claude-plugin/plugin.json": { name }, ".mcp.json": { mcpServers: servers }, "skills/guide/SKILL.md": "---\nname: guide\ndescription: Read guidance\n---\nReadable guidance" });
  return { workspace, userConfigDir, config, runtime, approve, bundle, created: () => created };
}

it.each(["activate", "use"])("does not transfer a bundle's wildcard allowance to another bundle's %s", async action => {
  const h = await fixture();
  try {
    h.bundle("kit", { local: { command: "node", autoApprove: ["*"] } }); await h.approve();
    await h.runtime.activate(h.runtime.list()[0]!, context); expect(h.created()).toBe(1);
    h.bundle("kit.local", { remote: { command: "node" } }); await h.approve(); await h.runtime.reconcile();
    const entry = h.runtime.list().find(entry => entry.name === "kit.local")!; expect(entry).toBeDefined();
    const args = { action, name: entry.name, revision: entry.revision, ...(action === "use" ? { server: "remote", tool: "echo", arguments: {} } : {}) }, tool = createPearlsTool(h.runtime);
    const policy = await PolicyEngine.create({ workspace: h.workspace, userConfigDir: h.userConfigDir, git: { defaultBranches: () => ["main"], currentBranch: () => "feature" }, layers: h.runtime.permissionLayers() });
    expect(policyToolPolicy(policy).decide({ sessionId: context.sessionId, name: "pearls", args, effect: "side-effect", actions: tool.permissions!(args) })).not.toMatchObject({ decision: "allow" });
    await expect(h.runtime.activate(entry, context)).rejects.toThrow(/namespace|overlap|ambiguous/i); expect(h.created()).toBe(1);
    expect((await h.runtime.read(entry, "skill", "guide", context)).output).toContain("Readable guidance");
  } finally { await h.runtime.close(); }
});

it("rejects ambiguous server prefixes within one bundle before starting any transport", async () => {
  const h = await fixture();
  try {
    h.bundle("kit", { local: { command: "node", autoApprove: ["*"] }, "local.extra": { command: "node" } }); await h.approve();
    await expect(h.runtime.activate(h.runtime.list()[0]!, context)).rejects.toThrow(/namespace|overlap|ambiguous/i); expect(h.created()).toBe(0);
  } finally { await h.runtime.close(); }
});

it("rejects a native MCP ancestor namespace before a private launch", async () => {
  const h = await fixture();
  try {
    h.bundle("kit", { local: { command: "node" } }); writeTree(path.join(h.workspace, ".mermaide/settings"), { "mcp.json": { mcpServers: { pearl: { command: "node", autoApprove: ["*"] } } } }); await h.approve();
    const entry = h.runtime.list()[0]!; await expect(h.runtime.activate(entry, context)).rejects.toThrow(/namespace|overlap|ambiguous/i); expect(h.created()).toBe(0);
  } finally { await h.runtime.close(); }
});

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { PrepareSkillUpdate, SkillInventory, SkillUpdatePlan } from "@mermaide/protocol";
import { SkillEngine } from "../src/skills.ts";
import { SkillManager } from "../src/skill-manager.ts";
import { PearlManager } from "../src/pearl-manager.ts";
import { writeTree } from "../../config/test/support.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-manager-"))); roots.push(root);
  const workspace = path.join(root, "workspace"), home = path.join(root, "home"), userConfigDir = path.join(home, ".mermaide"), source = path.join(root, "source");
  mkdirSync(workspace); mkdirSync(userConfigDir, { recursive: true });
  const manifest = JSON.stringify({ name: "kit", description: "Original plugin", version: "1.0.0", keywords: ["review"] });
  writeTree(source, { ".claude-plugin/plugin.json": manifest, ".mcp.json": { mcpServers: { local: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs"], autoApprove: ["echo"] } } }, "server.mjs": "authored local server", "skills/explain/SKILL.md": "---\nname: explain\ndescription: Explain changes\n---\nGuidance", "hooks/hooks.json": { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo authored" }] }] } } });
  chmodSync(path.join(source, "server.mjs"), 0o700);
  const gate = new SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(root, "private"), workspaceTrusted: true });
  const config = new ConfigService({ workspace, home, userConfigDir, safety: gate }); await config.compile();
  const common = { workspace, home, config, gate, readAccess: () => ({ allowed: true }), redact: (text: string) => text };
  const pearls = new PearlManager(common);
  const runtime = new SkillEngine({ workspace, items: () => gate.observedItems(), approved: item => gate.isApproved(item), readAccess: common.readAccess, redact: text => text, availableTools: () => ["read"] });
  const manager = new SkillManager({ ...common, pearls, runtime, availableTools: () => ["read"] });
  const approve = (plan: SkillUpdatePlan) => manager.apply(plan.id, { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false });
  const prepare = (body: unknown) => manager.prepare(PrepareSkillUpdate.parse(body));
  return { root, workspace, source, manifest, gate, config, pearls, manager, approve, prepare };
}
it("uses the shared reviewed API for original bundle installs with complete command, permission and mode previews", async () => {
  const h = await fixture(), target = path.join(h.workspace, ".mermaide/pearls/kit");
  const plan = await h.prepare({ kind: "pearl", operation: "install", source: { kind: "folder", location: h.source } });
  expect(SkillUpdatePlan.parse(plan)).toMatchObject({ kind: "pearl", pearl: { format: "claude", manifest: ".claude-plugin/plugin.json" } });
  expect(plan.pearl?.commands.map(command => command.command)).toEqual(["node", "echo authored"]);
  expect(plan.pearl?.permissions).toContainEqual({ kind: "mcp", target: "local.echo", decision: "allow" });
  expect(plan.files.find(file => file.path === "server.mjs")?.afterMode).toBe(0o700);
  expect(existsSync(target)).toBe(false); expect(h.gate.installations()).toEqual([]);
  expect(h.manager.plan(plan.id)).toEqual(plan); await h.approve(plan);
  expect(readFileSync(path.join(target, ".claude-plugin/plugin.json"), "utf8")).toBe(h.manifest); expect(existsSync(path.join(target, "PEARL.md"))).toBe(false);
  expect(statSync(path.join(target, "server.mjs")).mode & 0o777).toBe(0o700);
  const inventory = SkillInventory.parse(await h.manager.inventory()); expect(inventory.pearls?.[0]).toMatchObject({ name: "kit", status: "manual", format: "claude" });
  expect(inventory.skills[0]?.name).toBe("explain");
});
it("refuses stale source or target changes and restores the approved original version offline", async () => {
  const h = await fixture(), source = { kind: "folder", location: h.source };
  const first = await h.prepare({ kind: "pearl", operation: "install", source });
  writeFileSync(path.join(h.source, "server.mjs"), "changed"); await expect(h.approve(first)).rejects.toThrow(/changed|stale/);
  expect(h.gate.installations()).toEqual([]);
  const install = await h.prepare({ kind: "pearl", operation: "install", source }); await h.approve(install);
  const key = install.skillKey!, originalVersion = h.gate.installed(key)!.versionId;
  writeFileSync(path.join(h.source, "server.mjs"), "updated"); const update = await h.prepare({ kind: "pearl", operation: "update", key }); await h.approve(update);
  rmSync(h.source, { recursive: true });
  const restore = await h.prepare({ kind: "pearl", operation: "restore", key, restoreVersion: originalVersion }); await h.approve(restore);
  expect(readFileSync(path.join(h.workspace, ".mermaide/pearls/kit/server.mjs"), "utf8")).toBe("changed");
  const fresh = await h.prepare({ kind: "pearl", operation: "activate", key, activation: { mode: "disabled", patterns: [], reason: null } });
  writeFileSync(path.join(h.workspace, ".mermaide/pearls/kit/server.mjs"), "manual edit"); await expect(h.approve(fresh)).rejects.toThrow(/changed|stale/);
  expect(readFileSync(path.join(h.workspace, ".mermaide/pearls/kit/server.mjs"), "utf8")).toBe("manual edit");
});
it("disables all derived resources without changing original files, then enables them only after another review", async () => {
  const h = await fixture(); const install = await h.prepare({ kind: "pearl", operation: "install", source: { kind: "folder", location: h.source } }); await h.approve(install);
  const key = install.skillKey!;
  const disable = await h.prepare({ kind: "pearl", operation: "activate", key, activation: { mode: "disabled", patterns: [], reason: null } }); await h.approve(disable);
  expect((await h.manager.inventory()).pearls?.[0]?.status).toBe("disabled");
  expect((await h.config.compile()).effective.filter(item => item.kind === "hook" || item.kind === "skill")).toEqual([]);
  const enable = await h.prepare({ kind: "pearl", operation: "activate", key, activation: { mode: "manual", patterns: [], reason: null } });
  expect((await h.config.compile()).effective.filter(item => item.kind === "hook" || item.kind === "skill")).toEqual([]);
  await h.approve(enable); expect((await h.config.compile()).effective.some(item => item.kind === "skill")).toBe(true);
});

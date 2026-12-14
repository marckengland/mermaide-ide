import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { SkillEngine } from "../src/skills.ts";
import { SkillManager } from "../src/skill-manager.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
async function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "skill-manager-"))); roots.push(root);
  const workspace = path.join(root, "workspace"), home = path.join(root, "home"), userConfigDir = path.join(home, ".mermaide");
  mkdirSync(workspace, { recursive: true }); mkdirSync(userConfigDir, { recursive: true });
  const source = path.join(root, "source"); mkdirSync(source);
  const original = "---\nname: review\ndescription: Review changes against requested behavior and identify concrete regressions with supporting evidence.\ndisable-model-invocation: true\n---\nRead the diff and report observable regressions.\n";
  writeFileSync(path.join(source, "SKILL.md"), original);
  const gate = new SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(root, "private") });
  const config = new ConfigService({ workspace, home, userConfigDir, safety: gate });
  const runtime = new SkillEngine({ workspace, items: () => gate.observedItems(), approved: (item) => gate.isApproved(item), activation: (item) => { const installed = gate.installations().find((entry) => path.join(entry.targetRoot, "SKILL.md") === item.source.path); return installed ? { ...installed.activation, patterns: [...installed.activation.patterns] } : undefined; }, readAccess: () => ({ allowed: true }), availableTools: () => ["read", "skill"], redact: (text) => text });
  const manager = new SkillManager({ workspace, home, config, gate, runtime, readAccess: () => ({ allowed: true }), availableTools: () => ["read", "skill"], redact: (text) => text });
  return { workspace, source, original, gate, config, manager };
}
it("requires a reviewed first-workspace plan before installing and never mutates on preview", async () => {
  const h = await fixture(); const inventory = await h.manager.inventory();
  expect(inventory.workspaceTrusted).toBe(false);
  const trust = await h.manager.prepare({ operation: "review", reviewId: "workspace-trust" });
  expect(h.gate.workspaceTrusted).toBe(false);
  await h.manager.apply(trust.id, { approvalHash: trust.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false });
  const preview = await h.manager.prepare({ operation: "install", source: { kind: "folder", location: h.source } });
  expect(preview.afterActivation.mode).toBe("manual");
  expect(h.gate.installations()).toHaveLength(0);
  await h.manager.apply(preview.id, { approvalHash: preview.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false });
  expect(readFileSync(path.join(h.workspace, ".mermaide/skills/review/SKILL.md"), "utf8")).toBe(h.original);
  expect((await h.manager.inventory()).skills[0]?.status).toBe("manual");
});
it("refuses a changed source without writing any installed content", async () => {
  const h = await fixture(); await h.manager.inventory();
  const trust = await h.manager.prepare({ operation: "review", reviewId: "workspace-trust" });
  await h.manager.apply(trust.id, { approvalHash: trust.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false });
  const preview = await h.manager.prepare({ operation: "install", source: { kind: "folder", location: h.source } });
  writeFileSync(path.join(h.source, "SKILL.md"), h.original + "External edit\n");
  await expect(h.manager.apply(preview.id, { approvalHash: preview.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false })).rejects.toThrow(/changed|stale/i);
  expect(h.gate.installations()).toHaveLength(0);
});

it("preserves manual activation on updates and restores approved exact content offline", async () => {
  const h = await fixture(); await h.manager.inventory();
  const approve = async (plan: Awaited<ReturnType<typeof h.manager.prepare>>) => h.manager.apply(plan.id, { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false });
  await approve(await h.manager.prepare({ operation: "review", reviewId: "workspace-trust" }));
  const install = await h.manager.prepare({ operation: "install", source: { kind: "folder", location: h.source } }); await approve(install);
  const key = install.skillKey!;
  writeFileSync(path.join(h.source, "SKILL.md"), h.original + "Updated guidance\n");
  const update = await h.manager.prepare({ operation: "update", key });
  expect(update.afterActivation.mode).toBe("manual"); expect(update.restoreVersions).toHaveLength(1);
  await approve(update);
  const target = path.join(h.workspace, ".mermaide/skills/review/SKILL.md");
  expect(readFileSync(target, "utf8")).toContain("Updated guidance");
  rmSync(h.source, { recursive: true });
  const restore = await h.manager.prepare({ operation: "restore", key, restoreVersion: update.restoreVersions[0]!.id });
  expect(readFileSync(target, "utf8")).toContain("Updated guidance");
  await approve(restore);
  expect(readFileSync(target, "utf8")).toBe(h.original);
  expect((await h.manager.inventory()).skills[0]?.status).toBe("manual");
});

it("requires an explicit activation plan to promote manual source metadata", async () => {
  const h = await fixture(); await h.manager.inventory();
  const approve = async (plan: Awaited<ReturnType<typeof h.manager.prepare>>) => h.manager.apply(plan.id, { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false });
  await approve(await h.manager.prepare({ operation: "review", reviewId: "workspace-trust" }));
  const install = await h.manager.prepare({ operation: "install", source: { kind: "folder", location: h.source } }); await approve(install);
  const activation = await h.manager.prepare({ operation: "activate", key: install.skillKey!, activation: { mode: "auto", patterns: [], reason: null } });
  expect((await h.manager.inventory()).skills[0]?.status).toBe("manual");
  await approve(activation);
  expect((await h.manager.inventory()).skills[0]?.status).toBe("active");
  expect(readFileSync(path.join(h.workspace, ".mermaide/skills/review/SKILL.md"), "utf8")).toBe(h.original);
});

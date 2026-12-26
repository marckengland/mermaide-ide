import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { setReviewedFixtureMode } from "../../storage/test/support/reviewed-mode.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "../src/index.ts";
import { writeTree } from "./support.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const workspace = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-discovery-"))); dirs.push(workspace);
  const userConfigDir = path.join(workspace, "user"), dataDir = path.join(workspace, "private");
  mkdirSync(userConfigDir);
  const gate = new SafetyGate({ workspace, home: workspace, userConfigDir, dataDir, workspaceTrusted: true });
  const service = new ConfigService({ workspace, home: workspace, userConfigDir, safety: gate });
  return { workspace, userConfigDir, gate, service };
}
const skill = "---\nname: explain\ndescription: Explain with evidence\n---\nOriginal skill body\n";
it.each(["native", "portable", "claude"])("discovers %s resources from their original paths while leaving MCP private", async (format) => {
  const h = fixture(), root = path.join(h.workspace, ".mermaide/pearls/kit");
  const manifest = format === "native" ? "PEARL.md" : format === "portable" ? "plugin.json" : ".claude-plugin/plugin.json";
  const content = format === "native" ? "---\nname: kit\ndescription: Kit\nkeywords: [explain]\n---\nOverview\n" : JSON.stringify({ ...(format === "portable" ? { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json" } : {}), name: "kit", description: "Kit" });
  writeTree(root, { [manifest]: content, "skills/explain/SKILL.md": skill, "resource.txt": "original" });
  if (format === "native") writeTree(root, { "steering/guide.md": "---\ninclusion: always\n---\nNative steering", "hooks/check.json": { version: "v1", hooks: [{ name: "check", trigger: "PreToolUse", action: { type: "command", command: "echo authored" } }] }, "mcp.json": { mcpServers: { local: { command: "node", args: ["server.mjs"] } } } });
  if (format === "claude") writeTree(root, { "hooks/hooks.json": { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo \"$CLAUDE_PLUGIN_ROOT\"" }] }] } }, ".mcp.json": { mcpServers: { local: { command: "node", args: ["server.mjs"] } } } });
  await h.service.compile();
  const pearl = h.gate.observedItems().find(item => item.kind === "pearl")!;
  expect(pearl?.source.path).toBe(path.join(root, manifest));
  expect(h.service.last!.effective).toHaveLength(0);
  const review = h.gate.reviews().find(entry => entry.kind === "pearl")!;
  await h.gate.approve(review.reviewId, review.reviewHash);
  const compiled = await h.service.compile();
  expect(compiled.effective.filter(item => item.kind === "skill").map(item => item.source.path)).toEqual([path.join(root, "skills/explain/SKILL.md")]);
  expect(compiled.mcpServers).toEqual([]);
  const children = compiled.effective.filter(item => item.kind !== "pearl");
  expect(children.length).toBe(format === "native" ? 3 : format === "claude" ? 2 : 1);
  for (const item of children) { expect(h.gate.isApproved(item)).toBe(true); expect(h.gate.approvedHash(item)).toBeDefined(); }
  expect(h.gate.approvedText(children.find(item => item.kind === "skill")!)).toBe(skill);
  expect((await h.service.compileForStartup()).effective).toEqual(compiled.effective);
  writeFileSync(path.join(root, "resource.txt"), "changed resource");
  for (const item of children) expect(h.gate.isApproved(item)).toBe(false);
  expect((await h.service.compile()).effective).toEqual([]);
});

it("applies read exclusions before reading a Pearl resource and binds executable mode changes", async () => {
  const h = fixture(), root = path.join(h.workspace, ".mermaide/pearls/kit");
  writeTree(root, { "PEARL.md": "---\nname: kit\ndescription: Kit\nkeywords: [kit]\n---\n", "resource.txt": "original" });
  let denied = true;
  const gate = new SafetyGate({ workspace: h.workspace, home: h.workspace, userConfigDir: h.userConfigDir, dataDir: path.join(h.workspace, "read-private"), workspaceTrusted: true, readAccess: file => ({ allowed: !(denied && file.endsWith("resource.txt")) }) });
  const service = new ConfigService({ workspace: h.workspace, home: h.workspace, userConfigDir: h.userConfigDir, safety: gate, readAccess: file => ({ allowed: !(denied && file.endsWith("resource.txt")) }) });
  expect((await service.compile()).problems.some(problem => /excluded/.test(problem.message))).toBe(true);
  denied = false; await service.compile();
  const review = gate.reviews().find(entry => entry.kind === "pearl")!; await gate.approve(review.reviewId, review.reviewHash);
  const item = (await service.compile()).effective.find(entry => entry.kind === "pearl")!;
  setReviewedFixtureMode(path.join(root, "resource.txt"), 0o700); expect(gate.isApproved(item)).toBe(false);
});

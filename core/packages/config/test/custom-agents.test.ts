import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "../src/index.ts";
import { compileCustomAgents } from "../src/custom-agents.ts";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
async function fixture(extra = "tools: [read, shell, mcp:local]\nrole: review\nmodel: fake/local\nmcpServers: { local: { command: node, args: [server.mjs] } }\npermissions: [{kind: shell, pattern: 'git diff*', decision: allow}]", body = "Review the supplied changes.") {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "custom-agents-"))); directories.push(root);
  const workspace = path.join(root, "workspace"), home = path.join(root, "home"), userConfigDir = path.join(home, ".mermaide");
  mkdirSync(path.join(workspace, ".mermaide/agents"), { recursive: true }); mkdirSync(userConfigDir, { recursive: true });
  const file = path.join(workspace, ".mermaide/agents/auditor.md");
  const text = `---\nname: auditor\ndescription: Review changes\n${extra}\n---\n${body}\n`; writeFileSync(file, text);
  const safety = new SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(root, "private") });
  const service = new ConfigService({ workspace, home, userConfigDir, safety });
  await service.compile(); await safety.approveTrust(safety.trustReviewHash());
  const compiled = await service.compile();
  return { file, text, safety, compiled };
}

it("compiles the reviewed body, role, model, scoped rules, and owned inline MCP server", async () => {
  const h = await fixture(); const result = compileCustomAgents({ items: h.compiled.effective, safety: h.safety });
  expect(result.problems).toEqual([]); expect(result.agents).toHaveLength(1);
  expect(result.agents[0]).toMatchObject({ name: "auditor", description: "Review changes", system: "Review the supplied changes.", role: "review", model: "fake/local", tools: ["read", "shell", "mcp:local"], permissions: [{ kind: "shell", pattern: "git diff*", decision: "allow" }] });
  expect(result.mcpServers).toHaveLength(1);
  expect(result.mcpServers[0]).toMatchObject({ name: "agent--auditor--local", ownerAgent: "auditor", config: { command: "node", args: ["server.mjs"] }, source: { path: h.file } });
});

it("rejects changed source even when given a previously compiled effective item", async () => {
  const h = await fixture(); writeFileSync(h.file, h.text.replace("Review the supplied changes.", "Unreviewed replacement."));
  const result = compileCustomAgents({ items: h.compiled.effective, safety: h.safety });
  expect(result.agents).toEqual([]); expect(result.mcpServers).toEqual([]); expect(result.problems[0]?.message).toMatch(/review|approved/i);
});

it.each([["", ["read"]], ["tools: []", []]] as const)("uses explicit least-privilege tool defaults: %s", async (extra, tools) => {
  const h = await fixture(extra); const result = compileCustomAgents({ items: h.compiled.effective, safety: h.safety });
  expect(result.agents[0]?.tools).toEqual(tools);
});

it("reports an empty system prompt and preserves reserved built-in definitions", async () => {
  const h = await fixture("", " ");
  expect(compileCustomAgents({ items: h.compiled.effective, safety: h.safety }).problems[0]?.message).toMatch(/body|prompt/i);
  const full = await fixture(); const reserved = compileCustomAgents({ items: full.compiled.effective, safety: full.safety, reservedNames: ["auditor"] });
  expect(reserved.agents).toEqual([]); expect(reserved.mcpServers).toEqual([]); expect(reserved.problems[0]?.message).toMatch(/reserved|built-in/i);
});

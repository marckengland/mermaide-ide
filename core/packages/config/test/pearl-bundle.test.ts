import { expect, it } from "vitest";
import path from "node:path";
import * as config from "../src/index.ts";

const root = path.resolve("/owned/review-kit"), dataRoot = path.resolve("/owned/private-data"), workspace = path.resolve("/workspace");
const options = { root, dataRoot, workspace };
const skill = "---\nname: review\ndescription: Review a supplied diff.\n---\nReport concrete findings.";
const portableManifest = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "acme.tools", description: "Portable tools", keywords: ["review"] });
const portableMcp = (mcpServers: unknown) => JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers });

it("interprets native Pearl components and previews commands without modifying source files", () => {
  expect(config).toHaveProperty("parsePearlBundle");
  const files = { "PEARL.md": "---\nname: review-kit\ndisplayName: Review kit\ndescription: Review helpers\nkeywords: [review, audit]\npearlVersion: 1.2.0\n---\nReview with care.", "mcp.json": JSON.stringify({ mcpServers: { local: { command: "node", args: ["server.mjs"], autoApprove: ["inspect"] } } }), "server.mjs": "process.stdin.resume();", "steering/review.md": "---\ninclusion: manual\n---\nRead the diff first.", "skills/review/SKILL.md": skill, "hooks/lint.json": JSON.stringify({ version: "v1", hooks: [{ name: "Lint", trigger: "Stop", action: { type: "command", command: "node lint.mjs" } }] }) };
  const before = JSON.stringify(files), bundle = config.parsePearlBundle(files, options);
  expect(bundle).toMatchObject({ format: "mermaide", manifestPath: "PEARL.md", name: "review-kit", displayName: "Review kit", description: "Review helpers", keywords: ["review", "audit"], version: "1.2.0", overview: "Review with care." });
  expect(bundle.servers).toEqual([expect.objectContaining({ name: "local", cwd: root, literalConfig: false, config: { command: "node", args: ["server.mjs"], autoApprove: ["inspect"] } })]);
  expect(bundle.skills.map(item => item.path)).toEqual(["skills/review/SKILL.md"]); expect(bundle.steering.map(item => item.path)).toEqual(["steering/review.md"]); expect(bundle.hooks).toHaveLength(1);
  expect(bundle.commands.map(item => item.command)).toEqual(["node", "node lint.mjs"]); expect(bundle.permissions).toContainEqual(expect.objectContaining({ kind: "mcp", target: "local.inspect" }));
  expect(JSON.stringify(files)).toBe(before);
});

it("reads the portable fixed layout with single-pass variables and literal secret-like values", () => {
  expect(config).toHaveProperty("parsePearlBundle");
  const files = { "plugin.json": portableManifest, "mcp.json": portableMcp({ local: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.mjs", "${PLUGIN_DATA}/cache", "$& ${UNKNOWN}"], env: { PLUGIN_ROOT: "spoofed", PLUGIN_DATA: "spoofed", KEY: "$env:DEEPSEEK_API_KEY" }, cwd: "${PLUGIN_DATA}/cache" }, remote: { type: "streamable-http", url: "https://example.test/mcp", headers: { "X-Literal": "${PLUGIN_ROOT} $env:TOKEN" } } }), "skills/review/SKILL.md": skill, "skills/nested/deeper/SKILL.md": skill, "server.mjs": "process.stdin.resume();" };
  const bundle = config.parsePearlBundle(files, options);
  expect(bundle).toMatchObject({ format: "agent-plugin", manifestPath: "plugin.json", name: "acme.tools" });
  expect(bundle.skills.map(item => item.path)).toEqual(["skills/review/SKILL.md"]);
  expect(bundle.servers.find(server => server.name === "local")).toMatchObject({ literalConfig: true, cwd: path.join(dataRoot, "cache"), config: { command: "node", args: [path.join(root, "server.mjs"), path.join(dataRoot, "cache"), "$& ${UNKNOWN}"], env: { PLUGIN_ROOT: root, PLUGIN_DATA: dataRoot, KEY: "$env:DEEPSEEK_API_KEY" } } });
  expect(bundle.servers.find(server => server.name === "remote")).toMatchObject({ literalConfig: true, config: { url: "https://example.test/mcp", transport: "http", headers: { "X-Literal": "${PLUGIN_ROOT} $env:TOKEN" } } });
  const nested = config.parsePearlBundle({ "plugin.json": portableManifest, "mcp.json": portableMcp({ local: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}"] } }) }, { ...options, root: path.join(root, "${PLUGIN_DATA}") });
  expect(nested.servers[0]?.config.args).toEqual([path.join(root, "${PLUGIN_DATA}")]);
});

it("uses native separators only for known leading path arguments and preserves literal values", () => {
  const args = ["${PLUGIN_ROOT}/bin/run", "https://example.test/a/b", "${UNKNOWN}/a/b", "--literal=a/b"];
  const files = { "plugin.json": portableManifest, "mcp.json": portableMcp({ local: { type: "stdio", command: "node", args, env: { LITERAL: "a/b" } } }) };
  const bundle = config.parsePearlBundle(files, options);
  expect(bundle.servers[0]?.config).toMatchObject({ args: [path.join(root, "bin/run"), ...args.slice(1)], env: { LITERAL: "a/b" } });
});

it("keeps valid portable components when separate server entries or future fields are invalid", () => {
  expect(config).toHaveProperty("parsePearlBundle");
  const files = { "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "portable", version: "not-semver", homepage: "not-a-url", futureField: true }), "mcp.json": portableMcp({ valid: { type: "stdio", command: "node" }, escaping: { type: "stdio", command: "../outside" }, badCwd: { type: "stdio", command: "node", cwd: "${PLUGIN_DATA}/../escape" }, mixed: { type: "stdio", command: "node", url: "https://example.test" }, insecure: { type: "streamable-http", url: "http://example.test/mcp" }, duplicateHeaders: { type: "streamable-http", url: "https://example.test/mcp", headers: { "X-Test": "a", "x-test": "b" } } }), "skills/review/SKILL.md": skill };
  const bundle = config.parsePearlBundle(files, options);
  expect(bundle.servers.map(server => server.name)).toEqual(["valid"]); expect(bundle.skills).toHaveLength(1);
  expect(bundle.findings.map(finding => finding.message).join("\n")).toMatch(/futureField/); expect(bundle.findings.length).toBeGreaterThanOrEqual(6);
  expect(new Set(bundle.findings.map(finding => finding.id)).size).toBe(bundle.findings.length);
  const mismatched = config.parsePearlBundle({ ...files, "mcp.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/9.0.0/mcp.schema.json", mcpServers: { wrong: { type: "stdio", command: "node" } } }) }, options);
  expect(mismatched.servers).toEqual([]); expect(mismatched.skills).toHaveLength(1);
});

it("refuses invalid portable manifests before discovering any component", () => {
  expect(config).toHaveProperty("parsePearlBundle");
  for (const manifest of [{ name: "missing-schema" }, { $schema: "https://agent-plugins.org/schemas/9.0.0/plugin.schema.json", name: "future" }, { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "bad--name" }, { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "valid", author: { token: "unsupported" } }]) expect(() => config.parsePearlBundle({ "plugin.json": JSON.stringify(manifest), "skills/review/SKILL.md": skill }, options)).toThrow();
});

it("interprets Claude's original manifest, extra paths and root variables without conversion", () => {
  expect(config).toHaveProperty("parsePearlBundle");
  const files = { ".claude-plugin/plugin.json": JSON.stringify({ name: "claude-review", description: "Review tools", keywords: ["review"], skills: ["./extra-skills"], hooks: "./config/extra-hooks.json", mcpServers: { local: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs"], env: { LITERAL: "$env:TOKEN" } } }, lspServers: "./.lsp.json" }), "skills/review/SKILL.md": skill, "extra-skills/audit/SKILL.md": "---\nname: audit\ndescription: Audit changes.\n---\nAudit.", "config/extra-hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/check.mjs"' }] }] } }), "server.mjs": "process.stdin.resume();", "check.mjs": "process.exit(0);" };
  const before = JSON.stringify(files), bundle = config.parsePearlBundle(files, options);
  expect(bundle).toMatchObject({ format: "claude", manifestPath: ".claude-plugin/plugin.json", name: "claude-review" });
  expect(bundle.skills.map(item => item.path)).toEqual(["extra-skills/audit/SKILL.md", "skills/review/SKILL.md"]);
  expect(bundle.servers[0]).toMatchObject({ literalConfig: true, cwd: root, config: { command: "node", args: [path.join(root, "server.mjs")], env: { LITERAL: "$env:TOKEN", CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: dataRoot, CLAUDE_PROJECT_DIR: workspace } } });
  expect(bundle.hooks).toHaveLength(1); expect(bundle.commands.map(item => item.command)).toContain('node "${CLAUDE_PLUGIN_ROOT}/check.mjs"');
  expect(bundle.findings.map(finding => finding.message).join("\n")).toMatch(/lspServers/); expect(JSON.stringify(files)).toBe(before);
});

it("rejects escaping Claude component references and keeps valid independent components", () => {
  expect(config).toHaveProperty("parsePearlBundle");
  const bundle = config.parsePearlBundle({ ".claude-plugin/plugin.json": JSON.stringify({ name: "safe", skills: "../outside", hooks: "./../outside.json", mcpServers: "https://example.test/remote.mcpb" }), "skills/review/SKILL.md": skill }, options);
  expect(bundle.skills).toHaveLength(1); expect(bundle.servers).toEqual([]); expect(bundle.hooks).toEqual([]); expect(bundle.findings).toHaveLength(3);
});

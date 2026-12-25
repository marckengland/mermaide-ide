import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigService, parsePearlBundle } from "../src/index.ts";
import { writeTree } from "./support.ts";

it("reports unsupported SSE rather than silently connecting with a different transport", () => {
  const bundle = parsePearlBundle({ "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "kit" }), "mcp.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { old: { type: "sse", url: "https://example.test/sse" }, valid: { type: "stdio", command: "node" } } }) }, { root: "/owned", dataRoot: "/data", workspace: "/workspace" });
  expect(bundle.servers.map(server => server.name)).toEqual(["valid"]); expect(bundle.findings.some(finding => /SSE.*disabled/i.test(finding.message))).toBe(true);
  expect(bundle.permissions).toContainEqual({ kind: "write", target: path.resolve("/data"), decision: "allow" });
  expect(bundle.permissions).toContainEqual({ kind: "write", target: path.resolve("/workspace"), decision: "allow" });
});

it("keeps direct steering and hooks above Pearl components in the same scope", async () => {
  const workspace = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-precedence-")));
  try {
    const userConfigDir = path.join(workspace, "user"); mkdirSync(userConfigDir);
    const configRoot = path.join(workspace, ".mermaide"), steering = "---\ninclusion: always\n---\nGuidance", hooks = { version: "v1", hooks: [{ name: "check", trigger: "Stop", action: { type: "command", command: "echo check" } }] };
    writeTree(configRoot, { "steering/guide.md": steering, "hooks/check.json": hooks, "pearls/kit/PEARL.md": "---\nname: kit\ndescription: Kit\nkeywords: [kit]\n---\n", "pearls/kit/steering/guide.md": steering, "pearls/kit/hooks/check.json": hooks });
    const config = new ConfigService({ workspace, home: workspace, userConfigDir });
    const snapshot = await config.compile();
    expect(snapshot.effective.find(item => item.id === "steering:guide")?.source.path).toBe(path.join(configRoot, "steering/guide.md"));
    expect(snapshot.effective.find(item => item.id === "hook:check")?.source.path).toBe(path.join(configRoot, "hooks/check.json"));
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

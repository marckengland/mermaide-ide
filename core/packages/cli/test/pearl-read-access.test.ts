import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { PolicyEngine } from "@mermaide/policy";
import type { ConfigItem } from "@mermaide/config";
import { approvedConfigReadAccess } from "../src/config-read-access.ts";

it("admits the full approved user Claude bundle without admitting siblings or overriding explicit user rules", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-read-"))), workspace = path.join(root, "workspace"), userConfigDir = path.join(root, "user"); mkdirSync(workspace); mkdirSync(userConfigDir);
  try {
    const bundle = path.join(userConfigDir, "pearls/kit"), item: ConfigItem = { kind: "pearl", id: "pearl:kit", scope: "user", source: { connector: "mermaide", path: path.join(bundle, ".claude-plugin/plugin.json") }, data: {} };
    let approved = true;
    const gate = { observedItems: () => [item], isApproved: () => approved }, git = { defaultBranches: () => ["main"], currentBranch: () => "feature" };
    const policy = await PolicyEngine.create({ workspace, userConfigDir, git, layers: [] });
    const read = approvedConfigReadAccess({ policy, gate, inspectionRead: () => ({ allowed: true }) });
    expect(read(bundle).allowed).toBe(true); expect(read(path.join(bundle, "server.mjs")).allowed).toBe(true);
    expect(read(path.join(bundle, "skills/explain/SKILL.md")).allowed).toBe(true); expect(read(path.join(userConfigDir, "pearls/other/server.mjs")).allowed).toBe(false);
    approved = false; expect(read(path.join(bundle, "server.mjs")).allowed).toBe(false); approved = true;
    policy.setLayers([{ source: "user", file: "explicit", config: { version: 1, rules: [{ kind: "read", pattern: "**/server.mjs", decision: "deny" }] } }]);
    expect(read(path.join(bundle, "server.mjs")).allowed).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

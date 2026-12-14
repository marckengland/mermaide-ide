import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { canonicalPath } from "@mermaide/policy";
import { ConfigService, SafetyGate } from "../src/index.ts";

it("uses canonical identities for user config discovered through the host temp alias", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "config-alias-"));
  try {
    const workspace = path.join(realpathSync(dir), "workspace"), home = path.join(dir, "home"), userConfigDir = path.join(home, "config");
    mkdirSync(workspace); mkdirSync(path.join(userConfigDir, "settings"), { recursive: true });
    writeFileSync(path.join(userConfigDir, "settings/mcp.json"), JSON.stringify({ mcpServers: { local: { command: "node", args: ["./server.mjs"] } } }));
    const gate = new SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(dir, "private") });
    expect(gate.roots).toContain(canonicalPath(userConfigDir));
    const service = new ConfigService({ workspace, home, userConfigDir, safety: gate });
    await service.compile();
    expect(gate.reviews().flatMap((review) => review.findings).some((finding) => finding.category === "unavailable")).toBe(false);
    await gate.approveTrust(gate.trustReviewHash());
    expect((await service.compile()).effective.some((item) => item.kind === "mcp")).toBe(true);
    const item = gate.observedItems().find((item) => item.kind === "mcp")!;
    expect(gate.isApproved({ ...item, source: { ...item.source, path: path.join(userConfigDir, "settings/mcp.json") } })).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

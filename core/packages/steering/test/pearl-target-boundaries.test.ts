import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { PearlManager } from "../src/pearl-manager.ts";

it("refuses a Pearl destination redirected through a link before preparing writes", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-target-"))), workspace = path.join(root, "workspace"), userConfigDir = path.join(root, "user"), outside = path.join(workspace, "unrelated");
  mkdirSync(path.join(workspace, ".mermaide/pearls"), { recursive: true }); mkdirSync(userConfigDir); mkdirSync(outside); symlinkSync(outside, path.join(workspace, ".mermaide/pearls/review-kit"), "junction");
  try {
    const gate = new SafetyGate({ workspace, home: root, userConfigDir, dataDir: path.join(root, "private"), workspaceTrusted: true });
    const config = new ConfigService({ workspace, home: root, userConfigDir, safety: gate });
    const manager = new PearlManager({ workspace, home: root, config, gate, readAccess: () => ({ allowed: true }), redact: text => text });
    await expect(manager.prepare({ kind: "pearl", operation: "install", source: { kind: "registry", location: "mermaide-review-kit" } })).rejects.toThrow(/link|redirect/);
    expect(gate.installations()).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

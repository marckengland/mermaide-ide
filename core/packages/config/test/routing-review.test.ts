import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigService, SafetyGate } from "../src/index.ts";

it("admits workspace routing only after exact-content review and quarantines subsequent changes", async () => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "routing-review-")));
  const workspace = path.join(directory, "workspace"), home = path.join(directory, "home"), userConfigDir = path.join(home, ".mermaide");
  mkdirSync(path.join(workspace, ".mermaide"), { recursive: true }); mkdirSync(userConfigDir, { recursive: true });
  const file = path.join(workspace, ".mermaide/models.yaml");
  writeFileSync(file, "version: 1\nroles:\n  frontend: [fake/ui]\nroleGlobs:\n  frontend: ['web/**']\nrouting:\n  maxFilesBeforeEscalate: 7\nproviders:\n  fake: { sdk: openai-compatible, api: 'https://workspace.example/v1' }\n");
  const gate = new SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(directory, "private") });
  const service = new ConfigService({ workspace, home, userConfigDir, safety: gate });
  try {
    expect((await service.compile()).effective.some((item) => item.kind === "routing")).toBe(false);
    await gate.approveTrust(gate.trustReviewHash());
    const admitted = (await service.compile()).effective.find((item) => item.kind === "routing");
    expect(admitted).toMatchObject({ scope: "workspace", data: { roles: { frontend: ["fake/ui"] }, roleGlobs: { frontend: ["web/**"] }, routing: { maxFilesBeforeEscalate: 7 } } });
    expect(admitted?.data).not.toHaveProperty("providers");
    expect(admitted?.data).not.toHaveProperty("models");
    writeFileSync(file, "version: 1\nroles:\n  frontend: [fake/changed]\n");
    expect(gate.isApproved(admitted!)).toBe(false);
    expect((await service.compile()).effective.some((item) => item.kind === "routing")).toBe(false);
    expect(gate.reviews().some((review) => review.status === "quarantined")).toBe(true);
  } finally { service.close(); rmSync(directory, { recursive: true, force: true }); }
});

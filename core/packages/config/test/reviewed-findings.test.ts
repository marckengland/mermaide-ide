import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigService, ReviewedConfigTransactions, SafetyGate, type ScanFinding } from "../src/index.ts";

it("binds compatibility findings and configured audit to approval while refreshing native findings after install", async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "config-findings-")));
  try {
    const workspace = path.join(dir, "workspace"), home = path.join(dir, "home"), mermaideRoot = path.join(workspace, ".mermaide"); mkdirSync(workspace); mkdirSync(home);
    let auditBlocked = false, calls = 0;
    const gate = new SafetyGate({ workspace, home, userConfigDir: path.join(home, ".mermaide"), dataDir: path.join(dir, "private"), workspaceTrusted: true, audit: async () => { calls++; return auditBlocked ? [{ category: "audit", severity: "block", file: "SKILL.md", line: 1, message: "New audit rule rejected the source", hosts: [] }] : []; } });
    const tx = new ReviewedConfigTransactions({ gate, mermaideRoot });
    const warning: ScanFinding = { id: "compatibility-warning", category: "audit", severity: "warn", file: "SKILL.md", line: null, message: "Referenced optional skill is missing", hosts: [] };
    const plan = await tx.prepare({ operation: "install", id: "skill:reviewed", kind: "skill", scope: "workspace", targetRoot: path.join(mermaideRoot, "skills/reviewed"), source: { kind: "folder", location: "/reviewed", ref: null, revision: "r1", sha256: "a".repeat(64) }, sourceIdentity: "r1", activation: { mode: "manual", patterns: [], reason: null }, files: { "SKILL.md": "---\nname: reviewed\ndescription: Reviewed procedure.\n---\nUse project tests.\n" }, findings: [warning] });
    expect(calls).toBe(1); expect(plan.scan.findings).toContainEqual(warning);
    expect(plan.scan.findingsHash).not.toBe(plan.scan.inspectionFindingsHash);
    await tx.apply({ planId: plan.planId, approvalHash: plan.approvalHash, currentSourceIdentity: "r1", reviewed: true });
    const service = new ConfigService({ workspace, home, userConfigDir: path.join(home, ".mermaide"), safety: gate });
    expect((await service.compile()).effective.some((item) => item.kind === "skill")).toBe(true);
    auditBlocked = true;
    expect((await service.compile()).effective.some((item) => item.kind === "skill")).toBe(false);
    expect(gate.reviews()).toContainEqual(expect.objectContaining({ status: "quarantined", findings: expect.arrayContaining([expect.objectContaining({ severity: "block" })]) }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("keeps a large redacted file preview within the API text bound", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "config-preview-")));
  try {
    const workspace = path.join(dir, "workspace"), home = path.join(dir, "home"); mkdirSync(workspace); mkdirSync(home);
    const gate = new SafetyGate({ workspace, home, userConfigDir: path.join(home, ".mermaide"), dataDir: path.join(dir, "private") });
    const hash = gate.base.put(Buffer.from("Reviewed instruction.\n".repeat(10_000)));
    const changes = gate.changes(undefined, { root: workspace, exists: true, files: { "SKILL.md": { sha256: hash, mode: 0o644 } } });
    expect(changes[0]?.after?.length).toBeLessThanOrEqual(100_000);
    expect(changes[0]?.after).toContain("Diff preview truncated; hashes cover full content");
    expect(changes[0]?.afterSha256).toBe(hash);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

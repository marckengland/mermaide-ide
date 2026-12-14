import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SpecMapSnapshot, TaskReceipt, type TaskCheck } from "@mermaide/protocol";
import { documentHash, EvidenceStore, normalizedCheckedInputs, receiptEvidenceKey, runOf } from "@mermaide/specs";
import { createSpecSourceIdentity } from "../../../../core/packages/cli/src/spec-source-identity.ts";
import { workspaceHash } from "../../../../core/packages/cli/src/runfile.ts";
import { startCore, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("projects current, stale, skipped, failed and legacy receipts through the real Core without model calls", async () => {
  const documents = {
    requirements: "# Requirements\n\n## Requirement 1: Value\n\n### Acceptance Criteria\n1. WHEN called, THE system SHALL return the value.\n",
    design: "# Design\n\n## Value\n_Requirements: 1.1_\n",
    tasks: "# Tasks\n\n- [x] 1 Return the value\n  - _Requirements: 1.1_\n",
  };
  const approvedInputs = Object.fromEntries(Object.entries(documents).map(([name, text]) => [name, documentHash(text)]));
  const metadata = { version: 1, workflow: "requirements-first", phase: "done", approvals: Object.fromEntries(Object.entries(approvedInputs).map(([name, sha256]) => [name, { sha256, at: "2026-11-02T00:00:00.000Z" }])) };
  const core = await startCore(cleanups, { replies: [], files: {
    ...Object.fromEntries(Object.entries(documents).map(([name, text]) => [`.kiro/specs/demo/${name}.md`, text])),
    ".kiro/specs/demo/spec.json": JSON.stringify(metadata), "src/value.ts": "export const value = 1;\n",
  } });
  const folder = join(core.workspace, ".kiro/specs/demo");
  const dataDir = join(dirname(core.workspace), "data");
  const store = new EvidenceStore(join(dataDir, "specs", workspaceHash(core.workspace), "evidence"));
  const check: TaskCheck = { name: "test", command: "node --test", scope: "full", status: "passed", exitCode: 0, durationMs: 1, output: "Private raw output", sandboxed: true };
  const receipt = TaskReceipt.parse({ spec: "demo", root: ".kiro/specs", task: "1", title: "Return the value", executor: "mermaide", outcome: "passed", sessionId: "ses_00000000000000000000000000", model: null, role: null, modelSource: "none", attempts: 1, maxAttempts: 1, attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "passed", checks: [check], startedAt: "2026-11-02T00:00:00.000Z", durationMs: 1 }], verification: "passed", changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: null, attentionId: null, startedAt: "2026-11-02T00:00:00.000Z", at: "2026-11-02T00:00:01.000Z", durationMs: 1 });
  const saveRun = (run: TaskReceipt) => writeFileSync(join(folder, "spec.json"), JSON.stringify({ ...metadata, runs: { "1": [runOf(run)] } }));
  saveRun(receipt);
  const source = await createSpecSourceIdentity({ workspace: core.workspace, readAccess: () => ({ allowed: true }), managedDirectories: [dataDir] }).capture();
  expect(source.complete).toBe(true);
  const key = receiptEvidenceKey(receipt);
  store.put({ version: 1, id: key, receiptKey: key, approvedInputs, checkedInputs: normalizedCheckedInputs(folder), source, platform: { os: process.platform, arch: process.arch, node: process.versions.node }, at: receipt.at, outcome: receipt.outcome, commands: [check], claims: [] });
  const state = async () => {
    const before = readFileSync(join(folder, "spec.json"), "utf8");
    const result = await core.bridge.call("getSpecMap", { params: { id: "demo" }, query: { root: ".kiro/specs", task: "1" } });
    if (!result.ok) throw new Error(result.error.message);
    const map = SpecMapSnapshot.parse(result.value);
    expect(readFileSync(join(folder, "spec.json"), "utf8")).toBe(before);
    expect(JSON.stringify(map)).not.toContain("Private raw output");
    expect(core.bodies).toEqual([]);
    return map.nodes.find((node) => node.id === "task:1")?.state;
  };
  expect(await state()).toBe("verified");
  writeFileSync(join(core.workspace, "src/value.ts"), "export const value = 2;\n");
  expect(await state()).toBe("stale");
  writeFileSync(join(core.workspace, "src/value.ts"), "export const value = 1;\n");
  saveRun({ ...receipt, outcome: "failed", verification: "failed", attemptResults: [{ ...receipt.attemptResults[0]!, verification: "failed", checks: [{ ...check, status: "failed", exitCode: 1 }] }] });
  expect(await state()).toBe("failed");
  saveRun({ ...receipt, outcome: "blocked", verification: "skipped", attemptResults: [] });
  expect(await state()).toBe("skipped");
  saveRun({ ...receipt, startedAt: "2026-11-02T00:00:02.000Z", at: "2026-11-02T00:00:03.000Z" });
  expect(await state()).toBe("unverified");
}, 30_000);

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TaskReceipt } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { createSpecMapService, documentHash, normalizedCheckedInputs, readSpecState, receiptEvidenceKey, runOf, type TaskRun } from "../src/index.ts";

it("does not resurrect an older verified pass after a legacy failure or clock rollback", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "map-latest-")));
  const folder = path.join(workspace, ".kiro/specs/demo");
  mkdirSync(folder, { recursive: true });
  const documents = { requirements: "# Requirements\n### Requirement 1: Access\n#### Acceptance Criteria\n1. THE app SHALL work.\n", tasks: "- [x] 1. Implement\n  - _Requirements: 1.1_\n" };
  for (const [name, text] of Object.entries(documents)) writeFileSync(path.join(folder, `${name}.md`), text);
  const approvedInputs = Object.fromEntries(Object.entries(documents).map(([name, text]) => [name, documentHash(text)]));
  const check = { name: "test", command: "npm test", scope: "full", status: "passed", exitCode: 0, durationMs: 1, output: "", sandboxed: true };
  const old = TaskReceipt.parse({ spec: "demo", root: ".kiro/specs", task: "1", title: "Implement", executor: "mermaide", outcome: "passed", sessionId: "ses_00000000000000000000000000", model: null, role: null, modelSource: "none", attempts: 1, maxAttempts: 1, attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "passed", checks: [check], startedAt: "2026-11-02T01:00:00.000Z", durationMs: 1 }], verification: "passed", changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: null, attentionId: null, startedAt: "2026-11-02T01:00:00.000Z", at: "2026-11-02T01:00:01.000Z", durationMs: 1 });
  const key = receiptEvidenceKey(old);
  const source = { revision: "head", contentSha256: "a".repeat(64), complete: true };
  const facts = { version: 1 as const, id: key, receiptKey: key, approvedInputs, checkedInputs: normalizedCheckedInputs(folder), source, platform: { os: "darwin", arch: "arm64", node: "24" }, at: old.at, outcome: old.outcome, commands: old.attemptResults[0]!.checks, claims: [{ criterion: "1.1", check: "test" }] };
  const service = createSpecMapService({ workspace, readAllowed: () => true, evidenceStore: { get: (requested) => requested === key ? facts : undefined }, currentSource: async () => source });
  try {
    const latestRuns: TaskRun[] = [
      { sessionId: "external-session-42", executor: "external:agent", attempts: 1, at: "2026-11-02T02:00:00.000Z", outcome: "failed", verification: "failed" },
      { ...runOf(old), startedAt: "2026-11-02T00:59:00.000Z", at: "2026-11-02T00:59:01.000Z", outcome: "failed", verification: "failed" },
    ];
    for (const latest of latestRuns) {
      const metadata = path.join(folder, "spec.json");
      writeFileSync(metadata, JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: Object.fromEntries(Object.entries(approvedInputs).map(([name, sha256]) => [name, { sha256, at: old.at }])), runs: { "1": [runOf(old), latest] } }));
      expect(readSpecState(metadata).ok).toBe(true);
      const result = await service.get("demo", {});
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.message);
      const task = result.value.nodes.find((node) => node.id === "task:1");
      expect(task?.state).toBe("failed");
      expect(task?.details?.evidenceId).toBeUndefined();
      expect(task?.receipt?.startedAt).not.toBe(old.startedAt);
      expect(result.value.nodes.find((node) => node.id === "criterion:1.1")?.state).not.toBe("verified");
    }
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

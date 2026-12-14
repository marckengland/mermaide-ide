import { describe, expect, it } from "vitest";
import { SessionId, type TaskCheck, type TaskReceipt } from "@mermaide/protocol";
import * as specs from "../src/index.ts";
import type { SpecMapInput } from "../src/map.ts";
import type { VerificationEvidence } from "../src/evidence.ts";

const requirements = "# Requirements\n### Requirement 3: Map\n#### Acceptance Criteria\n1. THE map SHALL show declarations.\n2. THE map SHALL show evidence.\n";
const design = "# Design\n## Map\nR3.1\n## Map\nR3\n";
const tasks = "# Tasks\n- [x] 5.9 Add map\n  - _Requirements: 3.1_\n";
const check: TaskCheck = { name: "test", command: "npm test", scope: "full", status: "passed", exitCode: 0, durationMs: 1, output: "private output", sandboxed: true };
const receipt = (overrides: Partial<TaskReceipt> = {}): TaskReceipt => ({ spec: "a", root: ".kiro/specs", task: "5.9", title: "Add map", executor: "mermaide", outcome: "passed", sessionId: SessionId.parse("ses_00000000000000000000000000"), model: null, role: null, modelSource: "none", attempts: 1, maxAttempts: 1, attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "passed", checks: [check], startedAt: "2026-11-02T00:00:00.000Z", durationMs: 1 }], verification: "passed", changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: null, attentionId: null, startedAt: "2026-11-02T00:00:00.000Z", at: "2026-11-02T00:00:01.000Z", durationMs: 1, ...overrides });
const source = { revision: "head", contentSha256: "a".repeat(64), complete: true };
const input = (): SpecMapInput => ({ spec: "a", root: ".kiro/specs", documents: { requirements: { file: ".kiro/specs/a/requirements.md", text: requirements }, design: { file: ".kiro/specs/a/design.md", text: design }, tasks: { file: ".kiro/specs/a/tasks.md", text: tasks } }, receipts: [], currentSource: source, approvedInputs: { requirements: specs.documentHash(requirements), design: specs.documentHash(design), tasks: specs.documentHash(tasks) }, generatedAt: "2026-11-02T00:00:02.000Z" });
const evidence = (run: TaskReceipt, changes: Partial<VerificationEvidence> = {}): VerificationEvidence => ({ version: 1, id: specs.receiptEvidenceKey(run), receiptKey: specs.receiptEvidenceKey(run), approvedInputs: input().approvedInputs!, checkedInputs: { requirements: specs.documentHash(requirements), design: specs.documentHash(design), tasks: specs.documentHash(specs.withoutTaskStatuses(tasks)) }, source, platform: { os: "darwin", arch: "arm64", node: "24" }, at: run.at, outcome: run.outcome, commands: run.attemptResults.at(-1)!.checks, claims: [], ...changes });
const map = (changes: Partial<SpecMapInput> = {}) => specs.buildSpecMap({ ...input(), ...changes });
const taskState = (changes: Partial<SpecMapInput> = {}) => map(changes).nodes.find((node) => node.id === "task:5.9")?.state;

describe("Spec Map projection", () => {
  it("keeps checkbox completion and legacy passes unverified", () => {
    expect(specs).toHaveProperty("buildSpecMap");
    expect(taskState()).toBe("unverified");
    expect(taskState({ receipts: [receipt()] })).toBe("unverified");
    expect(map({ query: { criterion: "3.2" } }).nodes.find((node) => node.id === "criterion:3.2")?.reason).toContain("No declared");
  });
  it("verifies a task without certifying its declared criteria", () => {
    const run = receipt();
    const snapshot = map({ receipts: [run], evidence: () => evidence(run) });
    expect(snapshot.nodes.find((node) => node.id === "task:5.9")?.state).toBe("verified");
    expect(snapshot.nodes.find((node) => node.id === "task:5.9")?.details).toMatchObject({ evidenceId: specs.receiptEvidenceKey(run), sourceRevision: source.revision, sourceSha256: source.contentSha256, approvedInputs: evidence(run).approvedInputs, checkedInputs: evidence(run).checkedInputs });
    expect(snapshot.nodes.find((node) => node.id === "criterion:3.1")?.state).toBe("unverified");
    expect(snapshot.edges).toContainEqual(expect.objectContaining({ from: "requirement:3", kind: "declared" }));
    expect(JSON.stringify(snapshot)).not.toContain("private output");
  });
  it("requires an explicit passing check claim to verify a criterion", () => {
    const run = receipt();
    const snapshot = map({ receipts: [run], evidence: () => evidence(run, { claims: [{ criterion: "3.1", check: "test" }] }) });
    expect(snapshot.nodes.find((node) => node.id === "criterion:3.1")?.state).toBe("verified");
    expect(snapshot.nodes.find((node) => node.kind === "evidence")?.details).toMatchObject({ command: "npm test", platform: "darwin arm64 · Node 24", at: run.at });
    expect(snapshot.edges).toContainEqual(expect.objectContaining({ from: "criterion:3.1", kind: "evidence" }));
  });
  it("accepts a passing independent review without a shell exit code", () => {
    const run = receipt();
    const review: TaskCheck = { ...check, name: "review", command: "independent review rev_fixture", exitCode: null, sandboxed: false };
    const reviewed = receipt({ attemptResults: [{ ...run.attemptResults[0]!, checks: [check, review] }] });
    const snapshot = map({ receipts: [reviewed], evidence: () => evidence(reviewed, { claims: [{ criterion: "3.1", check: "review" }] }) });
    for (const id of ["task:5.9", "criterion:3.1"]) expect(snapshot.nodes.find(node => node.id === id)?.state).toBe("verified");
    expect(snapshot.nodes.find(node => node.label === "5.9: review (passed)")?.state).toBe("verified");
    expect(taskState({ receipts: [reviewed] })).toBe("unverified");
    expect(taskState({ receipts: [reviewed], evidence: () => evidence(reviewed), currentSource: { ...source, complete: false } })).toBe("stale");
  });
  it("keeps incomplete independent review failed even when project commands passed", () => {
    const run = receipt();
    const review: TaskCheck = { ...check, name: "review", command: "independent review rev_fixture", status: "error", exitCode: null, sandboxed: false };
    const blocked = receipt({ outcome: "blocked", verification: "failed", attemptResults: [{ ...run.attemptResults[0]!, verification: "blocked", checks: [check, review] }] });
    const snapshot = map({ receipts: [blocked], evidence: () => evidence(blocked, { claims: [{ criterion: "3.1", check: "review" }] }) });
    expect(snapshot.nodes.find(node => node.id === "task:5.9")).toMatchObject({ state: "failed", reason: "The independent review did not pass." });
    expect(snapshot.nodes.find(node => node.id === "criterion:3.1")?.state).toBe("failed");
  });
  it("still requires a zero exit code for shell checks", () => {
    const run = receipt();
    const withoutExit = receipt({ attemptResults: [{ ...run.attemptResults[0]!, checks: [{ ...check, exitCode: null }] }] });
    expect(taskState({ receipts: [withoutExit], evidence: () => evidence(withoutExit) })).toBe("unverified");
  });
  it("marks changed checked inputs, approval identities, and source stale", () => {
    const run = receipt();
    for (const facts of [evidence(run, { checkedInputs: { tasks: "b".repeat(64) } }), evidence(run, { approvedInputs: { requirements: "b".repeat(64) } }), evidence(run, { source: { ...source, complete: false } }), evidence(run, { source: { ...source, contentSha256: "b".repeat(64) } })]) expect(taskState({ receipts: [run], evidence: () => facts })).toBe("stale");
  });
  it("omits excluded document fingerprints from exported archive provenance", () => {
    const run = receipt();
    const snapshot = map({ receipts: [run], evidence: () => evidence(run), unavailable: ["design"], documents: { requirements: input().documents.requirements!, tasks: input().documents.tasks! } });
    const task = snapshot.nodes.find((node) => node.id === "task:5.9");
    expect(task?.state).toBe("stale");
    expect(task?.details?.approvedInputs).not.toHaveProperty("design");
    expect(task?.details?.checkedInputs).not.toHaveProperty("design");
    expect(JSON.stringify(snapshot)).not.toContain(specs.documentHash(design));
  });
  it("keeps missing checks and skipped checks distinct, and latest failure beats older pass", () => {
    const run = receipt();
    expect(taskState({ receipts: [receipt({ attemptResults: [] })] })).toBe("missing_checks");
    const skipped = receipt({ verification: "skipped", attemptResults: [{ ...run.attemptResults[0]!, checks: [{ ...check, status: "skipped" }] }] });
    expect(taskState({ receipts: [skipped] })).toBe("skipped");
    const failed = receipt({ startedAt: "2026-11-02T01:00:00.000Z", outcome: "failed", verification: "failed" });
    expect(taskState({ receipts: [failed, run], evidence: () => evidence(run) })).toBe("failed");
  });
  it("keeps duplicate design anchors stable when lines move and exact link locations current", () => {
    const before = map({ query: { state: "unverified" } });
    const documents = input().documents;
    const after = map({ query: { state: "unverified" }, documents: { ...documents, design: { ...documents.design!, text: `\n\n${design}` } } });
    expect(before.nodes.filter((node) => node.kind === "design").map((node) => node.id)).toEqual(after.nodes.filter((node) => node.kind === "design").map((node) => node.id));
    expect(new Set(before.nodes.filter((node) => node.kind === "design").map((node) => node.id)).size).toBe(3);
    expect(before.edges.find((edge) => edge.to === "task:5.9")?.source?.line).toBe(2);
    expect(after.snapshotId).not.toBe(before.snapshotId);
  });
  it("filters the complete projection and bounds deterministic neighborhoods with omitted counts", () => {
    const bounded = map({ query: { limit: 3 } });
    expect(bounded.nodes).toHaveLength(3);
    expect(bounded.omitted.nodes).toBeGreaterThan(0);
    expect(bounded.snapshotId).toBe(map({ query: { limit: 3 } }).snapshotId);
    expect(map({ query: { criterion: "3.2", limit: 1 } }).nodes.map((node) => node.id)).toEqual(["criterion:3.2"]);
    const filtered = map({ query: { criterion: "3.2" } });
    expect(filtered.nodes.map((node) => node.id)).toContain("criterion:3.2");
    expect(filtered.nodes.map((node) => node.id)).not.toContain("task:5.9");
    expect(map({ query: { state: "verified" } }).nodes).toEqual([]);
  });
});

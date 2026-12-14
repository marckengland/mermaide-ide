import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as specs from "../src/index.ts";
import { TaskReceipt } from "@mermaide/protocol";

const cleanups: string[] = [];
afterEach(() => { for (const directory of cleanups.splice(0)) rmSync(directory, { force: true, recursive: true }); });
it("keeps this repository’s full specification bounded while finding filtered tail criteria", async () => {
  const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
  const service = specs.createSpecMapService({ workspace, readAllowed: () => true, evidenceStore: { get: () => undefined }, currentSource: async () => specs.emptySourceIdentity() });
  const full = await service.get("mermaide-ide", { root: ".kiro/specs" });
  expect(full.ok).toBe(true);
  if (!full.ok) throw new Error(full.error.message);
  expect(full.value.nodes.length).toBeLessThanOrEqual(60);
  expect(full.value.omitted.nodes).toBeGreaterThan(200);
  const selected = await service.get("mermaide-ide", { root: ".kiro/specs", criterion: "R3.17", limit: 200 });
  expect(selected.ok).toBe(true);
  expect(selected.ok && selected.value.nodes).toContainEqual(expect.objectContaining({ id: "criterion:3.17" }));
  expect(selected.ok && selected.value.nodes.length).toBeLessThanOrEqual(200);
});

it("joins archived provenance with approved current inputs, then makes source and document edits stale", async () => {
  const h = fixture();
  const approvedInputs = Object.fromEntries(["requirements", "design", "tasks"].map((document) => [document, specs.documentHash(readFileSync(path.join(h.folder, `${document}.md`), "utf8"))]));
  const check = { name: "test", command: "npm test", scope: "full", status: "passed", exitCode: 0, durationMs: 1, output: "Do not expose this output", sandboxed: true };
  const run = TaskReceipt.parse({ spec: "a", root: ".kiro/specs", task: "1", title: "Secret task", executor: "mermaide", outcome: "passed", sessionId: "ses_00000000000000000000000000", model: null, role: null, modelSource: "none", attempts: 1, maxAttempts: 1, attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "passed", checks: [check], startedAt: "2026-11-02T00:00:00.000Z", durationMs: 1 }], verification: "passed", changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: null, attentionId: null, startedAt: "2026-11-02T00:00:00.000Z", at: "2026-11-02T00:00:01.000Z", durationMs: 1 });
  writeFileSync(path.join(h.folder, "spec.json"), JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: Object.fromEntries(Object.entries(approvedInputs).map(([document, sha256]) => [document, { sha256, at: "2026-11-02T00:00:00.000Z" }])), runs: { "1": [specs.runOf(run)] } }));
  const evidenceStore = new specs.EvidenceStore(path.join(h.workspace, "evidence"));
  let currentSource = { revision: "head", contentSha256: "a".repeat(64), complete: true };
  const key = specs.receiptEvidenceKey(run);
  evidenceStore.put({ version: 1, id: key, receiptKey: key, approvedInputs, checkedInputs: specs.normalizedCheckedInputs(h.folder), source: currentSource, platform: { os: "darwin", arch: "arm64", node: "24" }, at: run.at, outcome: run.outcome, commands: run.attemptResults[0]!.checks, claims: [{ criterion: "7.1", check: "test" }] });
  const service = specs.createSpecMapService({ workspace: h.workspace, readAllowed: () => true, evidenceStore, currentSource: async () => currentSource });
  const state = async () => { const result = await service.get("a", { criterion: "7.1" }); if (!result.ok) throw new Error(result.error.message); expect(JSON.stringify(result)).not.toContain("Do not expose this output"); return result.value.nodes.find((node) => node.id === "criterion:7.1")?.state; };
  expect(await state()).toBe("verified");
  const tasksFile = path.join(h.folder, "tasks.md");
  const tasksText = readFileSync(tasksFile, "utf8");
  writeFileSync(tasksFile, tasksText.replace("[x]", "[ ]"));
  expect(await state()).toBe("verified");
  writeFileSync(tasksFile, `${tasksText}\nA changed checked document.\n`);
  expect(await state()).toBe("stale");
  writeFileSync(tasksFile, tasksText);
  currentSource = { ...currentSource, contentSha256: "b".repeat(64) };
  expect(await state()).toBe("stale");
  currentSource = { ...currentSource, contentSha256: "a".repeat(64) };
  writeFileSync(path.join(evidenceStore.directory, `${key}.json`), "{corrupt");
  expect(await state()).toBe("unverified");
});

function fixture(denied: string[] = []) {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-map-")));
  cleanups.push(workspace);
  const folder = path.join(workspace, ".kiro/specs/a");
  mkdirSync(folder, { recursive: true });
  const requirements = `# Requirements\n${"Introduction.\n".repeat(12_000)}### Requirement 7: Tail\n#### Acceptance Criteria\n1. THE map SHALL read the entire document.\n`;
  writeFileSync(path.join(folder, "requirements.md"), requirements);
  writeFileSync(path.join(folder, "design.md"), "# Private design\nR7.1 private design body\n");
  writeFileSync(path.join(folder, "tasks.md"), "# Tasks\n- [x] 1. Secret task\n  - _Requirements: 7.1_\n");
  let archiveReads = 0;
  const service = specs.createSpecMapService({ workspace, readAllowed: (absolute: string) => !denied.some((file) => absolute.endsWith(file)), evidenceStore: { get: () => { archiveReads++; return undefined; } }, currentSource: async () => specs.emptySourceIdentity() });
  return { workspace, folder, service, archiveReads: () => archiveReads };
}

describe("admitted full Spec Map service", () => {
  it("projects criteria after getSpec's clipping budget without writing documents", async () => {
    expect(specs).toHaveProperty("createSpecMapService");
    const h = fixture();
    const before = readFileSync(path.join(h.folder, "tasks.md"), "utf8");
    const result = await h.service.get("a", {});
    expect(result).toMatchObject({ ok: true, value: { spec: "a", root: ".kiro/specs" } });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.nodes).toContainEqual(expect.objectContaining({ id: "criterion:7.1" }));
    expect(readFileSync(path.join(h.folder, "tasks.md"), "utf8")).toBe(before);
    const refreshed = await h.service.get("a", {});
    expect(refreshed.ok && refreshed.value.snapshotId).toBe(result.value.snapshotId);
  });
  it("omits excluded documents and never reads their receipt or evidence links", async () => {
    const h = fixture(["design.md", "tasks.md", "spec.json"]);
    const result = await h.service.get("a", {});
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private design body");
    expect(JSON.stringify(result)).not.toContain("Secret task");
    expect(h.archiveReads()).toBe(0);
    expect(result.ok && result.value.nodes).toContainEqual(expect.objectContaining({ id: "unavailable:tasks", source: null }));
  });
  it("rejects outside symlinks, invalid identifiers, and unknown roots", async () => {
    const h = fixture();
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-outside-")));
    cleanups.push(outside);
    writeFileSync(path.join(outside, "private.md"), "# Private outside text");
    rmSync(path.join(h.folder, "design.md"));
    symlinkSync(path.join(outside, "private.md"), path.join(h.folder, "design.md"));
    expect(JSON.stringify(await h.service.get("a", {}))).not.toContain("Private outside text");
    symlinkSync(outside, path.join(h.workspace, ".kiro/specs/escape"));
    expect(await h.service.get("escape", {})).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(await h.service.get("../a", {})).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(await h.service.get("a", { limit: 201 })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });
});

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, estimateTokens } from "@mermaide/engine";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { afterEach, expect, it } from "vitest";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { SpecEngine } from "../src/engine.ts";
import { EvidenceStore, receiptEvidenceKey, type SourceIdentity } from "../src/evidence.ts";
import { TaskRunner } from "../src/runner.ts";
import { documentHash } from "../src/spec-state.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(options: { changing?: boolean; incomplete?: boolean; postChanges?: boolean; archiveFails?: boolean; mapping?: string; approveMapping?: boolean } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "runner-evidence-")));
  const dir = join(workspace, ".mermaide/specs/demo"); mkdirSync(dir, { recursive: true });
  const requirements = options.mapping
    ? "# Requirements\n### Requirement 1: Value\n1. THE Fixture SHALL retain its value.\n2. THE Fixture SHALL retain its value across restart.\n"
    : "# Requirements\n";
  writeFileSync(join(dir, "requirements.md"), requirements);
  writeFileSync(join(dir, "design.md"), "# Design\n");
  const tasks = "- [ ] 1. Write value\n" + (options.mapping ? `  - _Requirements: 1.1, 1.2_\n  - Verify R1.1 with \`${options.mapping}\`\n` : "");
  writeFileSync(join(dir, "tasks.md"), tasks);
  const approval = (text: string) => ({ at: new Date().toISOString(), sha256: documentHash(text) });
  writeFileSync(join(dir, "spec.json"), JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: options.mapping ? approval(requirements) : null, design: null, tasks: options.approveMapping ? approval(tasks) : null } }));
  const db = openDatabase(":memory:"); migrate(db);
  const host = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([[text("done"), stop]]), tools: [] });
  const specs = new SpecEngine({ workspace, host });
  const archive = new EvidenceStore(join(workspace, "archive"));
  let changed = false;
  const runner = new TaskRunner({ workspace, host, specs, estimate: estimateTokens, readAccess: () => ({ allowed: true }),
    evidenceStore: options.archiveFails ? { put: () => { throw new Error("disk full"); } } : archive,
    sourceIdentity: { capture: async (): Promise<SourceIdentity> => ({ revision: "same-head", contentSha256: (changed ? "b" : "a").repeat(64), complete: !options.incomplete }) },
    verifier: { verify: async () => { if (options.changing) changed = true; return { outcome: "passed", checks: [{ name: "test", command: "npm test", scope: "full", status: "passed", exitCode: 0, durationMs: 5, output: "", sandboxed: false }] }; } },
    hooks: { taskStarting: async () => ({ decision: "run" }), taskFinished: async () => { if (options.postChanges) changed = true; return { fired: [], suppressed: [] }; } },
  });
  cleanups.push(async () => { runner.close(); await runner.idle(); specs.close(); await host.close(); db.close(); rmSync(workspace, { recursive: true, force: true }); });
  const result = await runner.runTask({ id: "demo", task: "1" });
  if (!result.ok) throw new Error(result.error.message);
  const report = result.value.runs[0];
  if (!report) throw new Error("No task receipt");
  return { report, tasks: readFileSync(join(dir, "tasks.md"), "utf8"), evidence: archive.get(receiptEvidenceKey(report.receipt)) };
}

it("captures the exact commands and platform that ran", async () => {
  const { evidence, report } = await fixture();
  expect(report.receipt.outcome).toBe("passed");
  expect(evidence).toMatchObject({ source: { complete: true }, commands: [{ command: "npm test", scope: "full", status: "passed", exitCode: 0 }], platform: { os: process.platform, arch: process.arch, node: process.version }, claims: [] });
  expect(evidence?.checkedInputs.tasks).toMatch(/^[a-f0-9]{64}$/);
});

it.each([
  { mapping: "npm test", approveMapping: true, claims: [{ criterion: "1.1", check: "test" }] },
  { mapping: "npm test", approveMapping: false, claims: [] },
  { mapping: "npm run another-test", approveMapping: true, claims: [] },
])("records only approved mappings to the exact test command that ran (%j)", async ({ claims, ...options }) => {
  const { report, evidence } = await fixture(options);
  expect(report.receipt.outcome).toBe("passed");
  expect(evidence?.claims).toEqual(claims);
});

it.each([{ changing: true }, { incomplete: true }, { postChanges: true }])("refuses a changing or incomplete source identity (%j)", async (options) => {
  const { report, evidence, tasks } = await fixture(options);
  expect(evidence).toMatchObject({ outcome: "blocked", source: { complete: false } });
  expect(report.receipt).toMatchObject({
    outcome: "blocked", verification: "failed", attentionId: expect.any(String),
    attemptResults: [{ checks: [expect.objectContaining({ status: "passed", exitCode: 0 })] }],
  });
  expect(tasks).toBe("- [ ] 1. Write value\n");
});

it("keeps the original outcome when the supplemental archive fails", async () => {
  const { report, evidence } = await fixture({ archiveFails: true });
  expect(report.receipt.outcome).toBe("passed");
  expect(evidence).toBeUndefined();
});

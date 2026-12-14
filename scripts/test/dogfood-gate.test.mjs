import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_GATE_BUDGETS } from "../../core/packages/telemetry/src/dogfood/report.ts";
import { gateReport, readBudgets, suiteResultsFromVitest } from "../dogfood-gate.mjs";
import { SECURITY_SUITES } from "../lib/security-suites.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(root, "scripts", "dogfood-gate.mjs");
/**
 * The record tests need better-sqlite3's native addon. The script-tests CI job installs with
 * --ignore-scripts, so the addon isn't built there; the core job runs this file too, with it.
 */
async function sqlite() {
  try {
    const { default: Database } = await import("better-sqlite3");
    new Database(":memory:").close();
    return true;
  } catch {
    return false;
  }
}
const noSqlite = (await sqlite()) ? false : "better-sqlite3 isn't built here (npm ci --ignore-scripts); CI's core job runs these";
const passing = [{ name: "sandbox escape corpus", files: [], passed: 10, failed: 0, skipped: 0, error: null }];
const cleanIssues = { problems: [], total: 0, open: 0, openBlockers: [] };
/** A data dir with one clean Core run in window win-1 and one window whose Core the IDE gave up on. */
async function dataDir(t) {
  const { DogfoodRecorder, ideLogPath } = await import("../../core/packages/telemetry/src/dogfood/store.ts");
  const dir = mkdtempSync(join(tmpdir(), "mermaide-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { recorder } = DogfoodRecorder.start({ dataDir: dir, sessionId: "win-1", pid: process.pid, version: "test", workspaceHash: "ws" });
  recorder.recordStartup(700);
  recorder.recordModelStep({ overheadMs: 9 });
  recorder.close();
  mkdirSync(dirname(ideLogPath(dir)), { recursive: true });
  appendFileSync(ideLogPath(dir), `${JSON.stringify({ v: 1, at: Date.now(), session: "win-2", kind: "core_failed", detail: "Another Mermaide Core is already running" })}\n`);
  return dir;
}
test("perf/budgets.json holds design.md's numbers", () => {
  assert.deepEqual(readBudgets(), DEFAULT_GATE_BUDGETS);
});
test("every security corpus file exists", () => {
  for (const suite of SECURITY_SUITES) for (const file of suite.files) assert.ok(existsSync(join(root, file)), `${suite.name}: ${file} is missing`);
});
test("vitest's JSON report becomes one result per suite", () => {
  const suites = [
    { name: "a", files: ["x/a.test.ts", "x/b.test.ts"] },
    { name: "b", files: ["x/c.test.ts"] },
    { name: "c", files: ["x/d.test.ts"] },
  ];
  const json = {
    testResults: [
      { name: join(root, "x/a.test.ts"), status: "passed", assertionResults: [{ status: "passed" }, { status: "skipped" }] },
      { name: join(root, "x/b.test.ts"), status: "failed", assertionResults: [{ status: "passed" }, { status: "failed" }] },
      { name: join(root, "x/c.test.ts"), status: "failed", message: "SyntaxError", assertionResults: [] },
    ],
  };
  assert.deepEqual(suiteResultsFromVitest(json, suites, root), [
    { name: "a", files: suites[0].files, passed: 2, failed: 1, skipped: 1, error: null },
    { name: "b", files: suites[1].files, passed: 0, failed: 1, skipped: 0, error: null },
    { name: "c", files: suites[2].files, passed: 0, failed: 0, skipped: 0, error: "no result for x/d.test.ts" },
  ]);
});
test("a failed teardown or unsuccessful runner cannot produce a green security gate", () => {
  const suites = [{ name: "a", files: ["fixture.test.ts"] }];
  const file = { name: join(root, "fixture.test.ts"), status: "passed", assertionResults: [{ status: "passed" }] };
  const report = { success: true, testResults: [file] };
  const [teardown] = suiteResultsFromVitest({ success: false, testResults: [{ ...file, status: "failed" }] }, suites, root, { status: 1 });
  assert.equal(teardown.passed, 1);
  assert.equal(teardown.failed, 1);
  assert.match(suiteResultsFromVitest({ ...report, success: false }, suites)[0].error, /unsuccessful/);
  assert.match(suiteResultsFromVitest(report, suites, root, { status: 1 })[0].error, /exited with 1/);
  assert.match(suiteResultsFromVitest(report, suites, root, { status: null, signal: "SIGTERM" })[0].error, /SIGTERM/);
  assert.match(suiteResultsFromVitest(report, suites, root, { status: null, error: new Error("timed out") })[0].error, /timed out/);
});
test("the report joins the Core's and the IDE's records, and isn't passed with one day of data", { skip: noSqlite }, async (t) => {
  const { report } = await gateReport({ dataDir: await dataDir(t), nowMs: Date.now(), security: passing, issues: cleanIssues });
  const byId = Object.fromEntries(report.gates.map((gate) => [gate.id, gate]));
  assert.equal(byId.crash_free.status, "fail");
  assert.equal(byId.crash_free.value, "50.0% of 2 sessions");
  assert.equal(byId.startup.value, "p95 700 ms (1 sample)");
  assert.equal(byId.model_overhead.status, "pass");
  assert.equal(byId.security.status, "pass");
  assert.equal(byId.streak.status, "pending");
  assert.equal(report.verdict, "failed");
  assert.equal(report.passed, false);
});
test("the command prints each gate and exits non-zero until the gate passes", { skip: noSqlite }, async (t) => {
  const dir = await dataDir(t);
  const text = spawnSync(process.execPath, [script, "--skip-security", "--data-dir", dir], { encoding: "utf8" });
  assert.equal(text.status, 1);
  assert.match(text.stdout, /FAIL {5}Crash-free sessions +50\.0% of 2 sessions/);
  assert.match(text.stdout, /NOT RUN +Security scenarios so far/);
  assert.match(text.stdout, /PASS {5}Issue log/);
  assert.match(text.stdout, /PENDING +Consecutive days held +0 of 14 days/);
  assert.match(text.stdout, /win-2 \(crashed\): the IDE gave up on the Core: Another Mermaide Core is already running/);
  assert.match(text.stdout, /NOT PASSED: Crash-free sessions, Security scenarios so far are failing or not run\./);
  const json = spawnSync(process.execPath, [script, "--skip-security", "--json", "--data-dir", dir], { encoding: "utf8" });
  const report = JSON.parse(json.stdout);
  assert.equal(report.verdict, "failed");
  assert.equal(report.dataDir, dir);
  assert.deepEqual(report.gates.map((gate) => gate.id), ["crash_free", "startup", "model_overhead", "idle_cpu", "idle_rss", "security", "issues", "streak"]);
  const empty = mkdtempSync(join(tmpdir(), "mermaide-gate-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const none = spawnSync(process.execPath, [script, "--skip-security", "--data-dir", empty, "--now", "2026-10-15T12:00:00"], { encoding: "utf8" });
  assert.match(none.stdout, /Mermaide dogfood gate, 2026-10-15 \(window 2026-10-01 to 2026-10-14\)/);
  assert.match(none.stdout, /PENDING +Crash-free sessions +no sessions yet/);
  assert.equal(existsSync(join(empty, "dogfood.db")), false);
});

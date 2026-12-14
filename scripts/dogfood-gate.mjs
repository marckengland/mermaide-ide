#!/usr/bin/env node
// The dogfood gate check (task 3.10, design: "Milestone gates and dogfooding"). It reads what
// the Core and the IDE recorded locally (dogfood.db and dogfood/ide.jsonl in the Core's data
// dir), checks the issue log, runs the security corpora, and prints pass or fail per gate and
// whether the gates have held for 14 consecutive days. Nothing is sent anywhere.
//
//   npm run dogfood:gate -- [--data-dir DIR] [--json] [--skip-security] [--now ISO-DATE]
//
// Exit codes: 0 passed, 1 a gate failed or didn't run, 2 nothing failed but more data is needed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_GATE_BUDGETS, evaluateGate, formatGateReport, summarizeSessions } from "../core/packages/telemetry/src/dogfood/report.ts";
import { checkIssueLogFile } from "./dogfood-issues.mjs";
import { SECURITY_SUITES } from "./lib/security-suites.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DAY_MS = 24 * 60 * 60_000;
/** The Core's data dir, as the Core picks it: MERMAIDE_CORE_DATA_DIR, else ~/.mermaide/data. */
export const defaultDataDir = (env = process.env) => env.MERMAIDE_CORE_DATA_DIR || join(homedir(), ".mermaide", "data");
/**
 * The gate's budgets: perf/budgets.json for the perf numbers, design.md's crash-free target and
 * the two weeks for the rest.
 * @param {string} [path]
 */
export function readBudgets(path = join(root, "perf", "budgets.json")) {
  const file = JSON.parse(readFileSync(path, "utf8"));
  const number = (value, name) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`perf/budgets.json: ${name} must be a positive number`);
    return value;
  };
  return {
    ...DEFAULT_GATE_BUDGETS,
    startupMsP95: number(file.handshakeMs?.p95, "handshakeMs.p95"),
    modelOverheadMsP95: number(file.modelCallOverheadMs?.p95, "modelCallOverheadMs.p95"),
    idleCpuPctMean: number(file.idleCpuPercent?.mean, "idleCpuPercent.mean"),
    idleRssMbP95: file.idleRssMb?.p95 === null || file.idleRssMb?.p95 === undefined ? null : number(file.idleRssMb.p95, "idleRssMb.p95"),
  };
}
/**
 * Turn vitest's JSON report into one result per suite.
 * @param {{ success?: boolean, testResults?: { name: string, status?: string, message?: string, assertionResults?: { status: string }[] }[] } | undefined} json
 * @param {{ name: string, files: string[] }[]} suites
 * @param {string} repo
 * @param {{status: number | null, signal?: string | null, error?: Error}} [run]
 */
export function suiteResultsFromVitest(json, suites, repo = root, run) {
  const byFile = new Map((json?.testResults ?? []).map((file) => [relative(repo, file.name).split("\\").join("/"), file]));
  const results = suites.map((suite) => {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    const missing = [];
    for (const file of suite.files) {
      const result = byFile.get(file);
      if (!result) {
        missing.push(file);
        continue;
      }
      for (const test of result.assertionResults ?? []) {
        if (test.status === "passed") passed += 1;
        else if (test.status === "failed") failed += 1;
        else skipped += 1;
      }
      // A failed import or teardown can fail the file without failing an assertion.
      if (result.status === "failed" && !result.assertionResults?.some(test => test.status === "failed")) failed += 1;
    }
    return { name: suite.name, files: suite.files, passed, failed, skipped, error: missing.length > 0 ? `no result for ${missing.join(", ")}` : null };
  });
  // An unhandled runner error may leave a complete-looking set of green files.
  if (results.every(result => !result.error && !result.failed)) {
    const error = run?.error?.message || (run?.signal ? `vitest terminated by ${run.signal}`
      : run && run.status !== 0 ? `vitest exited with ${run.status}`
      : json?.success === false ? "vitest reported an unsuccessful run" : null);
    if (error) return results.map(result => ({ ...result, error }));
  }
  return results;
}
/** Run every security corpus once with vitest. The sandbox must be there: a missing one fails instead of skipping. */
export function runSecuritySuites(suites = SECURITY_SUITES) {
  const out = mkdtempSync(join(tmpdir(), "mermaide-gate-"));
  const report = join(out, "vitest.json");
  try {
    const files = suites.flatMap((suite) => suite.files);
    const run = spawnSync(process.execPath, [join(root, "node_modules", "vitest", "vitest.mjs"), "run", "--maxWorkers=6", "--reporter=json", `--outputFile=${report}`, ...files], {
      cwd: root,
      env: { ...process.env, MERMAIDE_SANDBOX_REQUIRED: "1" },
      encoding: "utf8",
      timeout: 15 * 60_000,
    });
    let json;
    try {
      json = JSON.parse(readFileSync(report, "utf8"));
    } catch {
      const why = run.error?.message ?? (run.stderr.trim().split("\n").slice(-3).join(" ") || `vitest exited with ${run.status}`);
      return suites.map((suite) => ({ name: suite.name, files: suite.files, passed: 0, failed: 0, skipped: 0, error: `vitest didn't report: ${why}` }));
    }
    return suiteResultsFromVitest(json, suites, root, run);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
/**
 * Build the gate report.
 * @param {{ dataDir: string, nowMs: number, skipSecurity?: boolean, budgets?: ReturnType<typeof readBudgets>, security?: ReturnType<typeof runSecuritySuites>, issues?: ReturnType<typeof checkIssueLogFile> }} options
 */
export async function gateReport(options) {
  const budgets = options.budgets ?? readBudgets();
  // Loaded here, not at the top: it needs better-sqlite3's native addon, and the rest of this
  // module (budgets, vitest results) is used where the addon isn't built.
  const { readDogfoodData } = await import("../core/packages/telemetry/src/dogfood/store.ts");
  // Enough history for the streak and each of its days' rolling windows.
  const data = readDogfoodData(options.dataDir, options.nowMs - 3 * budgets.days * DAY_MS);
  const issues = options.issues ?? checkIssueLogFile();
  const security = options.security ?? (options.skipSecurity ? undefined : runSecuritySuites());
  const report = evaluateGate({ sessions: summarizeSessions(data), samples: data.samples, nowMs: options.nowMs, budgets, security, issues });
  return { report, malformedIdeLines: data.malformedIdeLines };
}
async function main() {
  const { values } = parseArgs({ options: { "data-dir": { type: "string" }, json: { type: "boolean", default: false }, "skip-security": { type: "boolean", default: false }, now: { type: "string" } } });
  const nowMs = values.now ? Date.parse(values.now) : Date.now();
  if (!Number.isFinite(nowMs)) {
    console.error(`--now: can't read "${values.now}" as a date`);
    process.exitCode = 1;
    return;
  }
  const dataDir = resolve(values["data-dir"] ?? defaultDataDir());
  if (!values.json) console.log(`Reading the dogfood record in ${dataDir}${values["skip-security"] ? "" : "; running the security corpora (this takes a minute)"}…`);
  const { report, malformedIdeLines } = await gateReport({ dataDir, nowMs, skipSecurity: values["skip-security"] });
  if (values.json) console.log(JSON.stringify({ ...report, dataDir, malformedIdeLines }, null, 2));
  else {
    process.stdout.write(`\n${formatGateReport(report)}`);
    if (malformedIdeLines > 0) console.log(`(${malformedIdeLines} line${malformedIdeLines === 1 ? "" : "s"} in dogfood/ide.jsonl couldn't be read and were skipped.)`);
  }
  process.exitCode = report.verdict === "passed" ? 0 : report.verdict === "pending" ? 2 : 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

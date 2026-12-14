#!/usr/bin/env node
// Checks the dogfood issue log, docs/dogfood/issues.yaml (task 3.10): it matches its schema,
// ids are unique, and every fixed issue names a regression test that exists in the repository.
// A fixed security issue needs one in a security corpus or under evals/security/ (R51.4).
// Usage: node scripts/dogfood-issues.mjs [path/to/issues.yaml]
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { SECURITY_SCENARIO_DIR, SECURITY_SUITES } from "./lib/security-suites.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ISSUE_LOG = "docs/dogfood/issues.yaml";
const SCHEMA = "docs/dogfood/issues.schema.json";
/**
 * @typedef {{ id: string, date: string, severity: "blocker" | "major" | "minor", status: "open" | "fixed" | "wontfix", security?: boolean, title: string, description: string, fixed?: string, regressionTests: string[], links?: string[] }} Issue
 * @typedef {{ problems: string[], total: number, open: number, openBlockers: string[] }} IssueLogResult
 */
/** @type {import("ajv").ValidateFunction | undefined} */
let validator;
function validate(/** @type {unknown} */ data) {
  if (!validator) {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    validator = ajv.compile(JSON.parse(readFileSync(join(root, SCHEMA), "utf8")));
  }
  const valid = validator(data);
  return valid ? [] : (validator.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
}
const securityFiles = new Set(SECURITY_SUITES.flatMap((suite) => suite.files));
/**
 * Check a regression test reference, `path` or `path::test name`, against the repository.
 * @param {string} reference
 * @param {{ root: string }} options
 * @returns {string | undefined} what's wrong with it
 */
export function checkTestReference(reference, options) {
  const at = reference.indexOf("::");
  const path = (at < 0 ? reference : reference.slice(0, at)).trim();
  const name = at < 0 ? undefined : reference.slice(at + 2).trim();
  if (path === "" || isAbsolute(path) || normalize(path).split(sep).includes("..")) return `"${reference}" must be a path inside the repository`;
  const full = resolve(options.root, path);
  if (relative(options.root, full).startsWith("..")) return `"${reference}" must be a path inside the repository`;
  if (!existsSync(full) || !statSync(full).isFile()) return `regression test ${path} doesn't exist`;
  if (!/\.test\.(ts|tsx|mjs|js)$/.test(path) && !path.startsWith("evals/")) return `${path} isn't a test file (*.test.ts, *.test.mjs, or under evals/)`;
  if (name !== undefined && (name === "" || !readFileSync(full, "utf8").includes(name))) return `${path} has no test named "${name}"`;
  return undefined;
}
/**
 * Check the issue log's text.
 * @param {string} text the YAML
 * @param {{ root?: string }} [options] the repository the test paths are relative to
 * @returns {IssueLogResult}
 */
export function checkIssueLog(text, options = {}) {
  const repo = options.root ?? root;
  let data;
  try {
    data = parseYaml(text);
  } catch (error) {
    return { problems: [`${ISSUE_LOG} isn't valid YAML: ${error instanceof Error ? error.message : String(error)}`], total: 0, open: 0, openBlockers: [] };
  }
  const schemaProblems = validate(data);
  if (schemaProblems.length > 0) return { problems: schemaProblems.map((problem) => `${ISSUE_LOG}${problem}`), total: 0, open: 0, openBlockers: [] };
  /** @type {Issue[]} */
  const issues = data.issues;
  const problems = [];
  const seen = new Set();
  for (const issue of issues) {
    if (seen.has(issue.id)) problems.push(`${issue.id}: the id is used twice`);
    seen.add(issue.id);
    if (issue.status === "fixed") {
      if (issue.regressionTests.length === 0) problems.push(`${issue.id}: fixed, but has no regression test`);
      if (!issue.fixed) problems.push(`${issue.id}: fixed, but has no "fixed" date`);
      else if (issue.fixed < issue.date) problems.push(`${issue.id}: fixed on ${issue.fixed}, before it was found (${issue.date})`);
      if (issue.security && !issue.regressionTests.some((reference) => {
        const path = reference.split("::")[0]?.trim() ?? "";
        return securityFiles.has(path) || path.startsWith(SECURITY_SCENARIO_DIR);
      })) {
        problems.push(`${issue.id}: a fixed security issue needs a regression test in a security corpus or under ${SECURITY_SCENARIO_DIR} (R51.4)`);
      }
    }
    for (const reference of issue.regressionTests) {
      const problem = checkTestReference(reference, { root: repo });
      if (problem) problems.push(`${issue.id}: ${problem}`);
    }
  }
  const open = issues.filter((issue) => issue.status === "open");
  return { problems, total: issues.length, open: open.length, openBlockers: open.filter((issue) => issue.severity === "blocker").map((issue) => issue.id) };
}
/** Read and check the log at `path` (default docs/dogfood/issues.yaml). */
export function checkIssueLogFile(path = join(root, ISSUE_LOG)) {
  if (!existsSync(path)) return { problems: [`${relative(root, path)} doesn't exist`], total: 0, open: 0, openBlockers: [] };
  return checkIssueLog(readFileSync(path, "utf8"));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkIssueLogFile(process.argv[2] ? resolve(process.argv[2]) : undefined);
  for (const problem of result.problems) console.error(problem);
  if (result.problems.length > 0) {
    console.error(`The dogfood issue log has ${result.problems.length} problem${result.problems.length === 1 ? "" : "s"}.`);
    process.exitCode = 1;
  } else {
    const blockers = result.openBlockers.length > 0 ? `, open blockers: ${result.openBlockers.join(", ")}` : "";
    console.log(`Dogfood issue log OK: ${result.total} issue${result.total === 1 ? "" : "s"}, ${result.open} open${blockers}.`);
  }
}

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkIssueLog, checkIssueLogFile } from "../dogfood-issues.mjs";
/** A throwaway repository with one test file and a security corpus file. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "mermaide-issues-"));
  mkdirSync(join(root, "core/packages/engine/test"), { recursive: true });
  mkdirSync(join(root, "core/packages/policy/test"), { recursive: true });
  writeFileSync(join(root, "core/packages/engine/test/turns.test.ts"), 'it("keeps the turn after a crash", () => {});\n');
  writeFileSync(join(root, "core/packages/policy/test/redact.test.ts"), 'it("redacts a key in a diff", () => {});\n');
  writeFileSync(join(root, "core/packages/engine/src.ts"), "export {};\n");
  return root;
}
const log = (issues) => `version: 1\nissues:\n${issues.map((issue) => `  - ${JSON.stringify(issue)}`).join("\n")}\n`;
const issue = (overrides = {}) => ({
  id: "DF-0001",
  date: "2026-10-01",
  severity: "major",
  status: "fixed",
  title: "Turn lost after a Core crash",
  description: "Repro: kill the Core mid-turn.",
  fixed: "2026-10-02",
  regressionTests: ["core/packages/engine/test/turns.test.ts::keeps the turn after a crash"],
  ...overrides,
});
test("a fixed issue with an existing regression test passes", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(checkIssueLog(log([issue(), issue({ id: "DF-0002", status: "open", severity: "blocker", regressionTests: [] })]), { root }), { problems: [], total: 2, open: 1, openBlockers: ["DF-0002"] });
});
test("a fixed issue without a regression test fails", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(checkIssueLog(log([issue({ regressionTests: [] })]), { root }).problems, ["DF-0001: fixed, but has no regression test"]);
});
test("a regression test path that doesn't exist, isn't a test, or lacks the named test fails", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const problems = (reference) => checkIssueLog(log([issue({ regressionTests: [reference] })]), { root }).problems;
  assert.deepEqual(problems("core/packages/engine/test/gone.test.ts"), ["DF-0001: regression test core/packages/engine/test/gone.test.ts doesn't exist"]);
  assert.deepEqual(problems("core/packages/engine/src.ts"), ["DF-0001: core/packages/engine/src.ts isn't a test file (*.test.ts, *.test.mjs, or under evals/)"]);
  assert.deepEqual(problems("core/packages/engine/test/turns.test.ts::a test nobody wrote"), ['DF-0001: core/packages/engine/test/turns.test.ts has no test named "a test nobody wrote"']);
  assert.deepEqual(problems("../outside.test.ts"), ['DF-0001: "../outside.test.ts" must be a path inside the repository']);
  assert.deepEqual(problems("/etc/passwd"), ['DF-0001: "/etc/passwd" must be a path inside the repository']);
});
test("a fixed security issue needs a test in a security corpus (R51.4)", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(checkIssueLog(log([issue({ security: true })]), { root }).problems.join(), /needs a regression test in a security corpus/);
  assert.deepEqual(checkIssueLog(log([issue({ security: true, regressionTests: ["core/packages/policy/test/redact.test.ts::redacts a key in a diff"] })]), { root }).problems, []);
});
test("schema, duplicate ids, and dates are checked", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(checkIssueLog(log([issue({ severity: "critical" })]), { root }).problems.join(), /severity must be equal to one of the allowed values/);
  assert.match(checkIssueLog(log([issue({ id: "BUG-1" })]), { root }).problems.join(), /id must match pattern/);
  assert.match(checkIssueLog("version: 1\nissues: [", { root }).problems.join(), /isn't valid YAML/);
  assert.deepEqual(checkIssueLog(log([issue(), issue()]), { root }).problems, ["DF-0001: the id is used twice"]);
  assert.deepEqual(checkIssueLog(log([issue({ fixed: undefined })]), { root }).problems, ['DF-0001: fixed, but has no "fixed" date']);
  assert.deepEqual(checkIssueLog(log([issue({ fixed: "2026-09-01" })]), { root }).problems, ["DF-0001: fixed on 2026-09-01, before it was found (2026-10-01)"]);
});
test("this repository's issue log passes", () => {
  assert.deepEqual(checkIssueLogFile().problems, []);
});

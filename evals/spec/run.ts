// `npm run eval:spec` (task 5.8, R18.3; design: "Testing strategy", `evals/spec`): runs the spec
// lint (`@mermaide/specs` lint.ts) over the fixtures and the given spec folders.
//
// - fixtures/good/<name>/: every folder must lint clean.
// - fixtures/bad/<name>/: every folder must produce exactly the finding keys in its expected.json.
// - Spec folders (arguments, default this repo's .kiro/specs/mermaide-ide): reported per rule,
//   with every finding listed. They fail the run only with --strict.
//
// Exit code 1 when a fixture doesn't behave as expected (or, with --strict, a spec has findings).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lintSpecFolder, SPEC_LINT_RULES, type SpecLintReport, type SpecLintRule } from "../../core/packages/specs/src/lint.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const fixtures = path.join(here, "fixtures");

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const specs = args.filter((arg) => !arg.startsWith("--"));
if (specs.length === 0) specs.push(path.join(root, ".kiro/specs/mermaide-ide"));

const folders = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : []);
const perRule = (report: SpecLintReport) => {
  const counts = new Map<SpecLintRule, number>(SPEC_LINT_RULES.map((rule) => [rule, 0]));
  for (const finding of report.findings) counts.set(finding.rule, (counts.get(finding.rule) ?? 0) + 1);
  return counts;
};
const parseExpected = (file: string): string[] => {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null || !("keys" in value) || !Array.isArray(value.keys) || !value.keys.every((key: unknown) => typeof key === "string")) throw new Error(`${file}: expected {"keys": string[]}`);
  return value.keys;
};

let failed = 0;
// Which rules a passing fixture exercised, for the per-rule summary.
const exercised = new Map<SpecLintRule, { pass: number; fail: number }>(SPEC_LINT_RULES.map((rule) => [rule, { pass: 0, fail: 0 }]));
const tally = (rules: Iterable<SpecLintRule>, ok: boolean) => {
  for (const rule of new Set(rules)) {
    const entry = exercised.get(rule);
    if (entry) entry[ok ? "pass" : "fail"] += 1;
  }
};

console.log("Fixtures");
for (const name of folders(path.join(fixtures, "good"))) {
  const report = lintSpecFolder(path.join(fixtures, "good", name));
  const ok = report.findings.length === 0;
  if (!ok) failed += 1;
  console.log(`  ${ok ? "pass" : "FAIL"} good/${name} (${report.stats.criteria} criteria, ${report.stats.tasks} tasks)`);
  for (const finding of report.findings) console.log(`       unexpected ${finding.key}: ${finding.message}`);
}
for (const name of folders(path.join(fixtures, "bad"))) {
  const dir = path.join(fixtures, "bad", name);
  const report = lintSpecFolder(dir);
  const expected = new Set(parseExpected(path.join(dir, "expected.json")));
  const actual = new Set(report.findings.map((finding) => finding.key));
  const missing = [...expected].filter((key) => !actual.has(key));
  const extra = report.findings.filter((finding) => !expected.has(finding.key));
  const ok = missing.length === 0 && extra.length === 0;
  if (!ok) failed += 1;
  tally([...expected].map((key) => key.split(":")[0]).filter((rule): rule is SpecLintRule => SPEC_LINT_RULES.some((known) => known === rule)), ok);
  console.log(`  ${ok ? "pass" : "FAIL"} bad/${name} (${expected.size} expected findings)`);
  for (const key of missing) console.log(`       missing ${key}`);
  for (const finding of extra) console.log(`       unexpected ${finding.key}: ${finding.message}`);
}
console.log("\nRules (bad fixtures that exercise each)");
for (const [rule, { pass, fail }] of exercised) console.log(`  ${rule.padEnd(22)} ${pass} pass${fail > 0 ? `, ${fail} FAIL` : ""}${pass + fail === 0 ? "  (no fixture)" : ""}`);

for (const dir of specs) {
  const report = lintSpecFolder(path.resolve(dir));
  const { stats } = report;
  console.log(`\nSpec ${path.relative(root, path.resolve(dir)) || dir} (${report.kind}: ${stats.criteria} criteria, ${stats.tasks} tasks, ${stats.covered}/${stats.criteria} criteria covered)`);
  const patterns = Object.entries(stats.patterns).map(([pattern, count]) => `${pattern} ${count}`).join(", ");
  console.log(`  EARS patterns: ${patterns}`);
  for (const [rule, count] of perRule(report)) console.log(`  ${rule.padEnd(22)} ${count === 0 ? "ok" : `${count} finding${count === 1 ? "" : "s"}`}`);
  for (const finding of report.findings) console.log(`    ${finding.file}:${finding.line} ${finding.rule}: ${finding.message}`);
  if (strict && report.findings.length > 0) failed += 1;
}

if (failed > 0) {
  console.error(`\neval:spec: ${failed} failed`);
  process.exitCode = 1;
}

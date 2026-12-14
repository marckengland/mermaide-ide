import { appendFileSync, readFileSync } from "node:fs";
import { checkEditBaseline, runEditSuite } from "./suite.ts";

const args = process.argv.slice(2);
if (args.some((arg) => !["--gate", "--json"].includes(arg))) { process.stderr.write("Usage: node evals/edit/run.ts [--gate] [--json]\n"); process.exitCode = 2; }
else {
  const report = runEditSuite();
  const errors = args.includes("--gate") ? checkEditBaseline(report, JSON.parse(readFileSync(new URL("./baseline.json", import.meta.url), "utf8"))) : report.failed;
  if (args.includes("--json")) process.stdout.write(JSON.stringify({ ...report, gateErrors: errors }, null, 2) + "\n");
  else {
    for (const entry of report.cases) process.stdout.write(`${entry.passed ? "PASS" : "FAIL"} ${entry.id}: ${entry.detail}\n`);
    process.stdout.write(`\nFirst-pass success: ${report.cases.length - report.failed.length}/${report.cases.length} (${report.firstPassRate.toFixed(2)}%). Corpus ${report.corpusHash}.\n`);
    for (const error of errors) process.stderr.write(error + "\n");
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Edit regression gate\n\nFirst-pass success: ${report.cases.length - report.failed.length}/${report.cases.length} (${report.firstPassRate.toFixed(2)}%).\n\nCorpus: \`${report.corpusHash}\`. Gate: ${errors.length ? "failed" : "passed"}.\n`);
  if (errors.length) process.exitCode = 1;
}

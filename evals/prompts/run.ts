// `npm run eval:prompts` (task 5.8, R18.3): runs the prompt regression suite (tasks.ts) and
// prints each task's result.
//
//   npm run eval:prompts                  run, and write baseline.json (commit it with a prompt change)
//   npm run eval:prompts -- --diff        run, and print the diff against the committed baseline.json
//   npm run eval:prompts -- --prompts <dir>  use another prompt library folder (default: prompts/)
//
// Exit code 1 when a task fails its assertions, or with --diff when the run differs from the
// baseline. `npm run check` runs it with --diff (in place of a PR job, while CI is off).
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BASELINE_FILE, diffBaselines, formatBaseline, runSuite, type Baseline } from "./suite.ts";
import { TASKS_ALL } from "./tasks.ts";

const args = process.argv.slice(2);
const diff = args.includes("--diff");
const promptsIndex = args.indexOf("--prompts");
const promptsDir = promptsIndex >= 0 ? args[promptsIndex + 1] : undefined;
if (promptsIndex >= 0 && !promptsDir) throw new Error("--prompts needs a folder");

const started = performance.now();
const result = await runSuite(TASKS_ALL, promptsDir ? { promptsDir: path.resolve(promptsDir) } : {});
for (const [id, task] of Object.entries(result.tasks)) {
  const ok = task.failures.length === 0;
  console.log(`  ${ok ? "pass" : "FAIL"} ${id} (${task.agent}, ${task.family ?? "base"}: ${task.calls.length} calls, ${task.state})`);
  for (const failure of task.failures) console.log(`       ${failure}`);
}
const { summary } = result;
console.log(`\n${summary.passed}/${summary.tasks} passed; ${summary.modelCalls} model calls, ${summary.toolCalls} tool calls, ${summary.promptChars} prompt chars, ${summary.specFindings} spec findings (${Math.round(performance.now() - started)} ms)`);

let failed = summary.passed !== summary.tasks;
if (diff) {
  if (!existsSync(BASELINE_FILE)) {
    console.log(`\nNo baseline at ${path.relative(process.cwd(), BASELINE_FILE)}; run npm run eval:prompts to write it.`);
    failed = true;
  } else {
    const baseline: Baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
    const lines = diffBaselines(baseline, result);
    if (lines.length === 0) console.log("\nNo change from baseline.json.");
    else {
      console.log(`\nChanges from baseline.json (${lines.length}):`);
      for (const line of lines) console.log(`  ${line}`);
      console.log("\nIf the change is intended, run npm run eval:prompts and commit baseline.json with it.");
      failed = true;
    }
  }
} else {
  writeFileSync(BASELINE_FILE, formatBaseline(result));
  console.log(`Wrote ${path.relative(process.cwd(), BASELINE_FILE)}`);
}
process.exitCode = failed ? 1 : 0;

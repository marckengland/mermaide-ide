// The prompt regression suite's runner and diff (task 5.8, R18.3): the committed baseline matches
// a run on the repo's prompts, and a prompt change shows up in the diff, for exactly the tasks
// whose agent and family use the changed module.
// SPDX-License-Identifier: Apache-2.0
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASELINE_FILE, diffBaselines, PROMPTS_DIR, runSuite, type Baseline } from "../suite.ts";
import { TASKS_ALL } from "../tasks.ts";

const committed = (): Baseline => JSON.parse(readFileSync(BASELINE_FILE, "utf8"));

describe("evals/prompts", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("has about 40 tasks that all pass, and an unchanged prompt library gives no diff", async () => {
    expect(TASKS_ALL.length).toBe(40);
    const run = await runSuite(TASKS_ALL);
    expect(Object.entries(run.tasks).filter(([, result]) => result.failures.length > 0)).toEqual([]);
    expect(diffBaselines(committed(), run)).toEqual([]);
    // Deterministic: a second run is identical.
    expect(await runSuite(TASKS_ALL)).toEqual(run);
  });

  it("reports a prompt change as a diff, for the tasks that use the changed module", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mermaide-eval-prompts-lib-"));
    dirs.push(dir);
    cpSync(PROMPTS_DIR, dir, { recursive: true });
    const file = path.join(dir, "workflows", "spec-tasks.md");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nKeep each task under a day of work.\n`);
    const run = await runSuite(TASKS_ALL, { promptsDir: dir });
    const lines = diffBaselines(committed(), run);
    const changedTasks = new Set(lines.filter((line) => line.startsWith("  ")).map((line) => line.trim().split(":")[0]));
    // Every spec-tasks task but the local-model ones, which get the local variant.
    const expected = TASKS_ALL.filter((task) => task.agent === "spec-tasks" && task.expect.family !== "local").map((task) => task.id);
    expect([...changedTasks].sort()).toEqual(expected.sort());
    expect(lines).toContain(`prompt spec-tasks/anthropic: ${committed().summary.prompts["spec-tasks/anthropic"]} → ${run.summary.prompts["spec-tasks/anthropic"]}`);
    expect(lines.some((line) => line.startsWith("summary.promptChars:"))).toBe(true);
    expect(lines.some((line) => line.includes("spec-tasks/local"))).toBe(false);
  });

  it("reports a changed outcome, a new task, and a removed one", () => {
    const base = committed();
    const [first, ...rest] = Object.entries(base.tasks);
    if (!first) throw new Error("empty baseline");
    const [id, result] = first;
    const after: Baseline = { ...base, tasks: { ...Object.fromEntries(rest), [id]: { ...result, calls: [...result.calls, "shell:denied"] }, "extra/task": result } };
    const lines = diffBaselines(base, after);
    expect(lines).toContain(`  ${id}: calls ${JSON.stringify(result.calls)} → ${JSON.stringify([...result.calls, "shell:denied"])}`);
    expect(lines).toContain("+ extra/task: new task (pass)");
    const removed = diffBaselines(after, base);
    expect(removed).toContain("- extra/task: removed");
  });
});

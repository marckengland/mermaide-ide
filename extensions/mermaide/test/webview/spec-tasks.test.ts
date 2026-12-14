// Task 5.5: the spec task commands against a real Core. "Run Task" picks a task from tasks.md and
// starts it; the `mermaide.task` events drive the progress line and the finished notice; the
// receipt renders as markdown; "Stop Task Run" says when nothing runs; "Offer Property Tests"
// lists the criteria that describe a property and adds the picked one's task. POSIX shell lines
// in project.json, so skipped on Windows (backlog 27.15).
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { SessionId, TASK_EVENT, type PropertyTestOffer, type TaskReceipt } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { offerPropertyTests, receiptMarkdown, runTask, showTaskReceipt, stopTaskRun, taskLines, TaskProgress, type TaskCommandPorts, type TaskLine, type TaskNotice } from "../../src/specs/tasks.ts";
import { startCore, until, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

const TASKS = "# Implementation Plan\n\n- [ ] 1. Value\n  - [ ] 1.1 Write the value to `src/value.txt`\n    - _Requirements: 1.1, 1.2_\n";
const REQUIREMENTS = "# Requirements\n\n### Requirement 1: Value\n\n#### Acceptance Criteria\n1. THE Demo SHALL keep 42 in src/value.txt.\n2. FOR ANY value written, reading it back SHALL return the same value (round-trip).\n";

function ports(core: LiveCore, picks: { task?: string; offers?: readonly string[] } = {}) {
  const shown: { tasks: TaskLine[]; offers: PropertyTestOffer[]; receipts: TaskReceipt[] } = { tasks: [], offers: [], receipts: [] };
  const value: TaskCommandPorts = {
    call: (route, request) => core.bridge.call(route, request),
    pickSpec: async () => {
      throw new Error("one spec: no picker");
    },
    pickTask: async (tasks) => {
      shown.tasks.push(...tasks);
      return tasks.find((task) => task.id === picks.task);
    },
    pickReceipt: async (receipts) => {
      shown.receipts.push(...receipts);
      return receipts[0];
    },
    pickOffers: async (offers) => {
      shown.offers.push(...offers);
      return offers.filter((offer) => picks.offers?.includes(offer.criterion));
    },
  };
  return { ports: value, shown };
}

describe.skipIf(process.platform === "win32")("spec task commands", () => {
  it("run a picked task with progress from its events, then show its receipt", async () => {
    const core = await startCore(cleanups, {
      replies: [{ pieces: [], toolCalls: [{ id: "call_w", name: "write", args: { path: "src/value.txt", content: "42\n" } }] }, { pieces: ["Done."] }],
      files: {
        "scripts/build.sh": 'echo "build ok"\n',
        "scripts/test.sh": 'grep -q 42 src/value.txt || { echo "expected 42" >&2; exit 1; }\n',
        ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n  - { kind: write, pattern: 'src/**', decision: allow }\n",
        ".mermaide/specs/demo/requirements.md": REQUIREMENTS,
        ".mermaide/specs/demo/tasks.md": TASKS,
        ".mermaide/specs/demo/spec.json": `${JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } })}\n`,
      },
    });
    const confirmed = await core.bridge.call("saveProject", { body: { text: `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" })}\n`, baseSha256: null } });
    expect(confirmed.ok).toBe(true);
    const statuses: (string | null)[] = [];
    const notices: TaskNotice[] = [];
    const progress = new TaskProgress({ t, onStatus: (text) => statuses.push(text), onNotice: (notice) => notices.push(notice) });
    let ended = false;
    core.bridge.onEvent((event) => {
      progress.handle(event);
      if (event.type === TASK_EVENT && typeof event.data === "object" && event.data !== null && "reason" in event.data && event.data.reason === "ended") ended = true;
    });
    const flow = ports(core, { task: "1.1" });
    expect(await runTask(flow.ports, t)).toEqual({ kind: "message", level: "info", message: "Running task 1.1 of demo." });
    expect(flow.shown.tasks.map((task) => [task.id, task.depth])).toEqual([["1", 0], ["1.1", 1]]);
    await until(() => ended, "the run to end", 45_000);
    expect(statuses).toEqual(["Spec demo, task 1.1: starting with fake/model-1", "Spec demo, task 1.1: attempt 1 of 3", "Spec demo, task 1.1: verified", "Spec demo, task 1.1: done", null]);
    expect(notices).toEqual([{ level: "info", spec: { id: "demo", root: ".mermaide/specs" }, task: "1.1", message: "Task 1.1 of demo passed verification." }]);
    const workspace = realpathSync.native(core.workspace);
    expect(readFileSync(join(workspace, ".mermaide/specs/demo/tasks.md"), "utf8")).toContain("- [x] 1.1");
    // The notice's "Show Receipt": that task's newest receipt, no picker.
    const shown = await showTaskReceipt(flow.ports, t, { spec: notices[0]!.spec, task: "1.1" });
    expect(shown.kind).toBe("receipt");
    if (shown.kind !== "receipt") return;
    expect(flow.shown.receipts).toEqual([]);
    expect(shown.markdown).toContain("# Task 1.1: Write the value to \\`src/value.txt\\`");
    expect(shown.markdown).toContain("- Outcome: **passed**");
    expect(shown.markdown).toContain("- Model: ` fake/model-1 `, from the default role");
    expect(shown.markdown).toContain("| build | ` sh scripts/build.sh ` | passed | 0 |");
    expect(shown.markdown).toContain("- ` src/value.txt `");
    expect(await stopTaskRun(flow.ports, t)).toEqual({ kind: "message", level: "info", message: "No spec task run is running." });
    // Criterion 1.2 describes a property: offered, and accepting it adds an optional task.
    const offering = ports(core, { offers: ["1.2"] });
    expect(await offerPropertyTests(offering.ports, t)).toEqual({ kind: "message", level: "info", message: "Added property-test task 1.2 to demo." });
    expect(offering.shown.offers.map((offer) => offer.criterion)).toEqual(["1.2"]);
    expect(taskLines(readFileSync(join(workspace, ".mermaide/specs/demo/tasks.md"), "utf8")).find((task) => task.optional)).toMatchObject({ status: "open", depth: 1 });
    expect(await offerPropertyTests(offering.ports, t)).toMatchObject({ kind: "message", message: "No acceptance criterion of demo describes a property without a property-test task." });
  }, 60_000);
});

describe("spec task views", () => {
  it("read task lines outside code fences, with their status and optional mark", () => {
    const text = "- [ ] 1. A\n  - [x] 1.1 B\n  - [-] 1.2 C\n  - [ ]* 1.3 D\n```\n- [ ] 9. Not a task\n```\n- [ ] 2 E\n";
    expect(taskLines(text).map((task) => [task.id, task.title, task.status, task.optional, task.depth])).toEqual([
      ["1", "A", "open", false, 0],
      ["1.1", "B", "done", false, 1],
      ["1.2", "C", "in_progress", false, 1],
      ["1.3", "D", "open", true, 1],
      ["2", "E", "open", false, 0],
    ]);
  });
  it("render a failed check's output in a fence it can't close, and titles without markup", () => {
    const check = (name: "build" | "test", status: "passed" | "failed", output: string) => ({ name, command: `run ${name} | tee`, scope: "full" as const, status, exitCode: status === "passed" ? 0 : 1, durationMs: 1200, output, sandboxed: true });
    const receipt: TaskReceipt = {
      spec: "demo",
      root: ".mermaide/specs",
      task: "2.1",
      title: "<img src=x> *bold*",
      executor: "mermaide",
      outcome: "failed",
      sessionId: SessionId.parse(`ses_${"0".repeat(26)}`),
      model: null,
      role: null,
      modelSource: "none",
      attempts: 1,
      maxAttempts: 1,
      attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "failed", checks: [check("build", "passed", ""), check("test", "failed", "```\nboom\n")], startedAt: "2026-09-29T10:00:00.000Z", durationMs: 3000 }],
      verification: "failed",
      changedFiles: [],
      hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: { fired: [], suppressed: [] } },
      reason: "test: failed (exit code 1)",
      attentionId: null,
      startedAt: "2026-09-29T10:00:00.000Z",
      at: "2026-09-29T10:00:03.000Z",
      durationMs: 3000,
    };
    const markdown = receiptMarkdown(receipt, t);
    expect(markdown).toContain("# Task 2.1: \\<img src=x\\> \\*bold\\*");
    expect(markdown).toContain("| test | ` run test \\| tee ` | failed | 1 | 1.2 | yes |");
    expect(markdown).toContain("### test output\n\n````text\n```\nboom\n````");
    expect(markdown).not.toContain("### build output");
    expect(markdown).toContain("Model: the session's default");
  });
});

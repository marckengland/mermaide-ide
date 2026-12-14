// Task 5.7's tasks.md CodeLens and hovers against a real Core: a workspace spec (Run All at the
// top; Run Task and a status on each task line; the hover's criteria linked to requirements.md
// with their text), a run of a task that the `mermaide.task` events alone bring into the lenses
// (Show Receipt, the last outcome and attempts) and the hover, and a read-only Kiro spec that
// shows status but no Run lens. POSIX shell lines in project.json, so skipped on Windows (backlog 27.17).
import { describe, expect, it, afterEach } from "vitest";
import { criteriaOf, taskHover, taskLenses, type HoverLinks, type TaskLens } from "../../src/specs/lens.ts";
import { SpecsModel } from "../../src/specs/view.ts";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
const links: HoverLinks = { file: (file, line) => `file:${file}#L${line + 1}`, command: (id, argument) => `command:${id}?${JSON.stringify(argument)}` };

const REQUIREMENTS = "# Requirements\n\n### Requirement 1: Value\n\n#### Acceptance Criteria\n1. THE Demo SHALL keep 42\n   in src/value.txt.\n2. THE Demo SHALL read it back.\n";
const TASKS = "# Implementation Plan\n\n- [ ] 1. Value\n  - _Requirements: 1.2_\n  - [ ] 1.1 Write the value\n    - _Requirements: 1.1, 9.9_\n  - [ ] 1.2 Read it\n";
const rows = (lenses: readonly TaskLens[]) => lenses.map((lens) => `${lens.line}: ${lens.title}${lens.command ? ` -> ${lens.command.id} ${lens.command.argument.task?.id ?? ""}`.trimEnd() : ""}`);

describe.skipIf(process.platform === "win32")("tasks.md lenses and hovers", () => {
  it("run from the lenses, refresh on task events, link criteria, and show a read-only spec's status without Run", async () => {
    const core = await startCore(cleanups, {
      replies: [{ pieces: [], toolCalls: [{ id: "call_w", name: "write", args: { path: "src/value.txt", content: "42\n" } }] }, { pieces: ["Done."] }],
      files: {
        "scripts/build.sh": 'echo "build ok"\n',
        "scripts/test.sh": "grep -q 42 src/value.txt\n",
        ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n  - { kind: write, pattern: 'src/**', decision: allow }\n",
        ".mermaide/specs/demo/requirements.md": REQUIREMENTS,
        ".mermaide/specs/demo/tasks.md": TASKS,
        ".mermaide/specs/demo/spec.json": `${JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } })}\n`,
        ".kiro/specs/legacy/requirements.md": REQUIREMENTS,
        ".kiro/specs/legacy/tasks.md": "- [x] 1. Done already\n- [ ] 2. Next\n",
        ".kiro/specs/legacy/spec.json": `${JSON.stringify({ version: 2, workflow: "requirements-first", phase: "tasks", approvals: { requirements: null, design: null, tasks: null } })}\n`,
      },
    });
    expect((await core.bridge.call("saveProject", { body: { text: `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" })}\n`, baseSha256: null } })).ok).toBe(true);
    const model = new SpecsModel({ call: (route, request) => core.bridge.call(route, request) });
    cleanups.push(() => model.dispose());
    await model.refresh();
    cleanups.push(core.bridge.onEvent((event) => model.handle(event)));
    let changes = 0;
    cleanups.push(model.onChange(() => changes++));

    const demo = model.tasksAt(".mermaide/specs/demo/tasks.md");
    if (!demo) throw new Error("demo's tasks.md isn't a spec's");
    expect(model.tasksAt(".mermaide/specs/demo/requirements.md")).toBeUndefined();
    expect(rows(taskLenses(t, demo, TASKS))).toEqual(["0: $(run-all) Run All Tasks -> mermaide.specs.runAllTasks", "2: $(play) Run Task -> mermaide.specs.runTask 1", "2: Not run yet", "4: $(play) Run Task -> mermaide.specs.runTask 1.1", "4: Not run yet", "6: $(play) Run Task -> mermaide.specs.runTask 1.2", "6: Not run yet"]);
    expect(taskLenses(t, demo, TASKS)[3]?.command?.argument).toEqual({ spec: { id: "demo", root: ".mermaide/specs" }, task: { id: "1.1" } });

    // The hover: each criterion linked to its line in requirements.md with its text; an unknown id says so; a subtask without its own inherits the parent's.
    expect(criteriaOf(REQUIREMENTS).get("1.1")).toEqual({ id: "1.1", line: 5, text: "THE Demo SHALL keep 42 in src/value.txt." });
    expect(taskHover(t, demo, TASKS, 4, links)).toBe(
      "**1.1 Write the value**\n\nRequirements:\n\n- [1.1](file:.mermaide/specs/demo/requirements.md#L6) THE Demo SHALL keep 42 in src/value.txt.\n- 9.9 (not in requirements.md)\n\nNot run yet.",
    );
    expect(taskHover(t, demo, TASKS, 6, links)).toContain("Requirements (from task 1):\n\n- [1.2](file:.mermaide/specs/demo/requirements.md#L8) THE Demo SHALL read it back.");
    expect(taskHover(t, demo, TASKS, 3, links)).toBeNull();

    // Run Task's command (5.5's route): the task events alone reload the model, and the lenses and hover follow.
    const before = changes;
    expect((await core.bridge.call("runSpecTask", { params: { id: "demo", task: "1.1" }, query: { root: ".mermaide/specs" }, body: {} })).ok).toBe(true);
    await until(() => model.entry(demo.ref)?.receipts.some((receipt) => receipt.task === "1.1") === true, "the receipt to reach the lenses", 45_000);
    expect(changes).toBeGreaterThan(before);
    const ran = model.tasksAt(".mermaide/specs/demo/tasks.md");
    if (!ran) throw new Error("demo went missing");
    expect(rows(taskLenses(t, ran, TASKS)).filter((row) => row.startsWith("4:"))).toEqual(["4: $(play) Run Task -> mermaide.specs.runTask 1.1", "4: Show Receipt -> mermaide.specs.showReceipt 1.1", "4: Last run: passed, 1 of 3 attempts"]);
    const hover = taskHover(t, ran, TASKS, 4, links);
    expect(hover).toMatch(/Last run: passed, 1 of 3 attempts, with fake\/model-1, \S+, took \d+\.\d s, 1 changed file\./);
    expect(hover).toContain('[Show Receipt](command:mermaide.specs.showReceipt?{"spec":{"id":"demo","root":".mermaide/specs"},"task":{"id":"1.1"}})');

    // A read-only Kiro spec: status on every task line, no Run lens.
    const legacy = model.tasksAt(".kiro/specs/legacy/tasks.md");
    if (!legacy) throw new Error("legacy's tasks.md isn't a spec's");
    expect(legacy.status?.readOnly).toBe(true);
    expect(rows(taskLenses(t, legacy, "- [x] 1. Done already\n- [ ] 2. Next\n"))).toEqual(["0: $(lock) Read-only", "0: completed", "1: Not run yet"]);
  }, 60_000);
});

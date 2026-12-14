import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { allTasks, duplicateTaskIds, findTask, parseTasks, readTasksFile, serializeTasks, taskLines, withTaskStatus, writeTaskStatus, type Task } from "../src/index.ts";

/** A copy of this repo's `.kiro/specs/mermaide-ide/tasks.md` (taken while 5.1 was in progress). */
const FIXTURE = fileURLToPath(new URL("./fixtures/mermaide-ide.tasks.md", import.meta.url));

const must = <T>(value: T | undefined): T => {
  expect(value).toBeDefined();
  return value as T;
};

const SAMPLE = [
  "# Implementation Plan",
  "",
  "- [ ] 1. Top-level task title",
  "  - [~] 1.1 Queued sub-task",
  "    - free-form detail line",
  "    - _Requirements: 3.1, 3.4_",
  "    - _Role: backend_",
  "    - Done when: it builds",
  "  - [-] 1.2 In progress",
  "    - Status (in progress): stage 1 done",
  "      - nested detail under the status",
  "  - [x] 1.3 Done",
  "    - Status: done",
  "  - [X] 1.4 Done, upper-case marker",
  "  - [ ]* 1.5 Optional task",
  "- [ ] 2. Second",
  "  Some prose under task 2",
  "  ```",
  "  - [ ] 9.9 not a task, inside a fence",
  "  ```",
  "- [?] 3. Not a status marker",
  "Plain text at the end",
  "",
].join("\n");

describe("tasks.md grammar", () => {
  const document = parseTasks(SAMPLE);
  const task = (id: string): Task => must(findTask(document, { id }));

  it("reads every status marker", () => {
    expect(task("1").status).toBe("not_started");
    expect(task("1.1").status).toBe("queued");
    expect(task("1.2").status).toBe("in_progress");
    expect(task("1.3").status).toBe("completed");
    expect(task("1.4").status).toBe("completed");
  });

  it("reads optional tasks, ids, and titles", () => {
    expect(task("1.5")).toMatchObject({ optional: true, title: "Optional task", status: "not_started" });
    expect(task("1.1").optional).toBe(false);
    expect(task("1")).toMatchObject({ title: "Top-level task title", depth: 0 });
  });

  it("nests tasks by indentation", () => {
    expect(document.tasks.map((t) => t.id)).toEqual(["1", "2"]);
    expect(task("1").children.map((t) => t.id)).toEqual(["1.1", "1.2", "1.3", "1.4", "1.5"]);
    expect(task("1.2").depth).toBe(1);
    expect(task("1").end).toBe(14);
    expect(taskLines(document, task("1.1")).map((line) => line.kind)).toEqual(["task", "detail", "requirements", "role", "done-when"]);
  });

  it("reads requirements, role, Done when, and Status lines", () => {
    expect(task("1.1")).toMatchObject({ requirements: ["3.1", "3.4"], role: "backend", doneWhen: "it builds", statusNote: undefined });
    expect(task("1.2").statusNote).toBe("stage 1 done");
    expect(task("1.3").statusNote).toBe("done");
    expect(task("1.2").details).toEqual([9, 10]);
  });

  it("keeps unknown lines as they are and doesn't read tasks inside code fences", () => {
    expect(allTasks(document).map((t) => t.id)).toEqual(["1", "1.1", "1.2", "1.3", "1.4", "1.5", "2"]);
    expect(document.lines.slice(16, 20).map((line) => [line.kind, line.owner])).toEqual([
      ["text", 15],
      ["fence", 15],
      ["fence", 15],
      ["fence", 15],
    ]);
    expect(document.lines[20]?.kind).toBe("detail");
    expect(document.lines[20]?.owner).toBeUndefined();
    expect(document.lines[21]?.kind).toBe("text");
    expect(document.lines[0]?.kind).toBe("heading");
    expect(serializeTasks(document)).toBe(SAMPLE);
  });

  it("keeps CRLF, a missing final newline, tabs, and a BOM", () => {
    const text = "\uFEFF- [ ] 1. A\r\n\t- [x] 1.1 B\r\n\t\t- _Requirements: 2.1_\r\n- [ ] 2. C";
    const parsed = parseTasks(text);
    expect(serializeTasks(parsed)).toBe(text);
    expect(parsed.lines.map((line) => line.eol)).toEqual(["\r\n", "\r\n", "\r\n", ""]);
    expect(must(findTask(parsed, { id: "1" })).children.map((t) => t.id)).toEqual(["1.1"]);
    expect(must(findTask(parsed, { id: "1.1" })).requirements).toEqual(["2.1"]);
    expect(parseTasks("").lines).toEqual([]);
  });

  it("reads tasks without a number and reports duplicate ids", () => {
    const parsed = parseTasks("- [ ] Unnumbered\n- [ ] 1. A\n- [x] 1. Again\n");
    expect(allTasks(parsed).map((t) => [t.id, t.title])).toEqual([
      [undefined, "Unnumbered"],
      ["1", "A"],
      ["1", "Again"],
    ]);
    expect(duplicateTaskIds(parsed)).toEqual(["1"]);
  });

  it("changes a status by rewriting only the marker", () => {
    const changed = withTaskStatus(document, task("1.5"), "in_progress");
    const before = SAMPLE;
    const after = serializeTasks(changed);
    expect(after.length).toBe(before.length);
    const diff = [...after].flatMap((char, index) => (char === before[index] ? [] : [index]));
    expect(diff).toEqual([task("1.5").markerOffset]);
    expect(must(findTask(changed, { id: "1.5" }))).toMatchObject({ status: "in_progress", optional: true });
    expect(after.split("\n")[14]).toBe("  - [-]* 1.5 Optional task");
    expect(withTaskStatus(document, task("1.4"), "completed")).toBe(document);
  });
});

describe("the real tasks.md fixture", () => {
  const text = readFileSync(FIXTURE, "utf8");
  const document = parseTasks(text);
  const tasks = allTasks(document);

  it("round-trips byte for byte", () => {
    expect(serializeTasks(document)).toBe(text);
  });

  it("reads its tasks, statuses, nesting, and tags", () => {
    expect(document.tasks).toHaveLength(26);
    expect(tasks).toHaveLength(158);
    const count = (status: Task["status"]) => tasks.filter((t) => t.status === status).length;
    expect([count("not_started"), count("queued"), count("in_progress"), count("completed")]).toEqual([22, 94, 1, 41]);
    expect(duplicateTaskIds(document)).toEqual([]);
    expect(tasks.every((t) => t.id !== undefined)).toBe(true);
    const spec = must(findTask(document, { id: "5" }));
    expect(spec.title).toBe("M4 Spec engine");
    expect(spec.children.map((t) => t.id)).toEqual(["5.1", "5.2", "5.3", "5.4", "5.5", "5.6", "5.7", "5.8"]);
    expect(must(findTask(document, { id: "5.1" }))).toMatchObject({ status: "in_progress", requirements: ["3.3", "3.4"], role: "backend", depth: 1 });
    expect(must(findTask(document, { id: "1.1" })).doneWhen).toBe("CI runs on PRs, and fails on a missing sign-off or a denied license");
    expect(must(findTask(document, { id: "2.4b" })).title).toBe("Finish the provider layer");
    // Every sub-task in this spec has a role; the Status lines' nested bullets stay with their task.
    expect(tasks.filter((t) => t.depth === 1).every((t) => t.role !== undefined)).toBe(true);
    expect(must(findTask(document, { id: "4.10" })).statusNote).toMatch(/^done and verified/);
  });

  it("changes each task's status touching only its marker", () => {
    for (const task of tasks.slice(0, 40)) {
      const next = task.status === "completed" ? "not_started" : "completed";
      const after = serializeTasks(withTaskStatus(document, task, next));
      expect(after.slice(0, task.markerOffset)).toBe(text.slice(0, task.markerOffset));
      expect(after.slice(task.markerOffset + 1)).toBe(text.slice(task.markerOffset + 1));
    }
  });
});

describe("tasks.md on disk", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = (content: Buffer | string): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "mermaide-specs-"));
    dirs.push(dir);
    const file = path.join(dir, "tasks.md");
    writeFileSync(file, content);
    return file;
  };

  it("writes a one-byte change, keeping multi-byte text, CRLF, and a BOM", () => {
    const original = Buffer.from("\uFEFF# Plan — ✓\r\n- [ ] 1. Café ☕\r\n  - [ ]* 1.1 Ünïcode\r\n", "utf8");
    const file = temp(original);
    const result = writeTaskStatus({ file, task: { id: "1.1" }, status: "completed" });
    expect(result).toMatchObject({ ok: true, previous: "not_started", changed: true, task: { status: "completed", optional: true } });
    const after = readFileSync(file);
    expect(after.length).toBe(original.length);
    const diff = [...after].flatMap((byte, index) => (byte === original[index] ? [] : [index]));
    expect(diff).toHaveLength(1);
    expect(after.toString("utf8")).toContain("  - [x]* 1.1 Ünïcode\r\n");
    expect(writeTaskStatus({ file, task: { line: 2 }, status: "completed" })).toMatchObject({ ok: true, changed: false });
  });

  it("refuses unknown tasks, a stale expected status, missing files, and invalid UTF-8", () => {
    const file = temp("- [~] 1. A\n");
    expect(writeTaskStatus({ file, task: { id: "2" }, status: "completed" })).toMatchObject({ ok: false, reason: "not-found" });
    expect(writeTaskStatus({ file, task: { id: "1" }, status: "in_progress", expected: "not_started" })).toMatchObject({ ok: false, reason: "conflict" });
    expect(readFileSync(file, "utf8")).toBe("- [~] 1. A\n");
    expect(writeTaskStatus({ file, task: { id: "1" }, status: "in_progress", expected: "queued" })).toMatchObject({ ok: true, changed: true });
    expect(readFileSync(file, "utf8")).toBe("- [-] 1. A\n");
    expect(readTasksFile(path.join(path.dirname(file), "nope.md"))).toMatchObject({ ok: false, reason: "missing" });
    const broken = temp(Buffer.from([0x2d, 0x20, 0x5b, 0x20, 0x5d, 0x20, 0xff, 0x0a]));
    expect(writeTaskStatus({ file: broken, task: { line: 0 }, status: "completed" })).toMatchObject({ ok: false, reason: "encoding" });
  });
});

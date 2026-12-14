// Task 5.1's properties of the tasks.md parser (R3.3, R3.4; design: "`tasks.md` grammar"):
//   1. round trip: `serializeTasks(parseTasks(x)) === x`, for documents built from the grammar
//      plus noise lines, and for arbitrary strings;
//   2. a status change rewrites only the marker character, and changes nothing else the parser
//      reads (the other tasks, the nesting, the tags).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { allTasks, parseTasks, serializeTasks, STATUS_MARKERS, TASK_STATUSES, withTaskStatus } from "../src/index.ts";

const RUNS = Number(process.env.MERMAIDE_PBT_RUNS ?? 300);

const indent = fc.constantFrom("", "  ", "    ", "      ", "\t", " ");
const bullet = fc.constantFrom("-", "*", "+");
const gap = fc.constantFrom(" ", "  ", "\t");
const marker = fc.constantFrom(" ", "~", "-", "x", "X");
const id = fc.oneof(fc.constantFrom("1", "1.1", "2.4b", "10.2.3"), fc.array(fc.nat({ max: 20 }), { minLength: 1, maxLength: 3 }).map((parts) => parts.join(".")));
/** Any text on one line: every code point but the newline, including `\r`, `[`, `_`, and `*`. */
const inline = fc.string({ unit: "binary", maxLength: 30 }).map((text) => text.replace(/\n/g, ""));
const word = fc.stringMatching(/^[A-Za-z0-9 ,.`()]{0,20}$/);

const taskLine = fc
  .tuple(indent, bullet, gap, marker, fc.boolean(), fc.option(id), fc.constantFrom("", ".", ". "), fc.oneof(word, inline))
  .map(([pad, b, g, m, optional, number, dot, title]) => `${pad}${b}${g}[${m}]${optional ? "*" : ""} ${number ?? ""}${number ? dot : ""} ${title}`);
/** Detail lines sit under a task, so they're mostly indented. */
const deeper = fc.constantFrom("  ", "    ", "      ", "\t\t", "");
const metaLine = fc.tuple(deeper, bullet, fc.oneof(word, inline)).chain(([pad, b, value]) =>
  fc.constantFrom(`${pad}${b} _Requirements: ${value}_`, `${pad}${b} _Role: ${value}_`, `${pad}${b} Done when: ${value}`, `${pad}${b} Status: ${value}`, `${pad}${b} Status (in progress): ${value}`, `${pad}${b} ${value}`),
);
const structural = fc.constantFrom("", "   ", "\t", "\r", "# Heading", "## Section", "```", "  ```ts", "~~~", "| a | b |", "1. numbered", "- [?] not a marker", "-[ ] no space", "- [ ]no space after");
const noise = fc.oneof(inline, fc.tuple(indent, inline).map(([pad, text]) => pad + text));
const line = fc.oneof({ weight: 5, arbitrary: taskLine }, { weight: 3, arbitrary: metaLine }, { weight: 2, arbitrary: structural }, { weight: 2, arbitrary: noise });
const ending = fc.constantFrom("\n", "\n", "\r\n");

/** A tasks.md document: grammar lines and noise, mixed line endings, with or without a final newline. */
const document = fc.tuple(fc.array(fc.tuple(line, ending), { maxLength: 40 }), fc.constantFrom("", "\n", "\r\n", "trailing")).map(([lines, last]) => lines.map(([text, eol]) => text + eol).join("") + last);

describe("tasks.md properties", () => {
  it("round trip: serialize(parse(x)) === x for grammar documents", () => {
    fc.assert(
      fc.property(document, (text) => {
        expect(serializeTasks(parseTasks(text))).toBe(text);
      }),
      { numRuns: RUNS },
    );
  });

  it("round trip: serialize(parse(x)) === x for arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 400 }), (text) => {
        expect(serializeTasks(parseTasks(text))).toBe(text);
      }),
      { numRuns: RUNS },
    );
  });

  it("a status change rewrites only the marker", () => {
    fc.assert(
      fc.property(document, fc.nat(), fc.constantFrom(...TASK_STATUSES), (text, pick, status) => {
        const parsed = parseTasks(text);
        const tasks = allTasks(parsed);
        fc.pre(tasks.length > 0);
        const target = tasks[pick % tasks.length];
        if (!target) return;
        const after = serializeTasks(withTaskStatus(parsed, target, status));
        expect(after.length).toBe(text.length);
        expect(after.slice(0, target.markerOffset)).toBe(text.slice(0, target.markerOffset));
        expect(after.slice(target.markerOffset + 1)).toBe(text.slice(target.markerOffset + 1));
        if (target.status !== status) expect(after[target.markerOffset]).toBe(STATUS_MARKERS[status]);
        // Everything the parser reads stays the same, except the target's status.
        const reread = allTasks(parseTasks(after));
        expect(reread.map((task) => ({ ...task, children: task.children.length, status: task.line === target.line ? target.status : task.status }))).toEqual(tasks.map((task) => ({ ...task, children: task.children.length })));
        expect(reread.find((task) => task.line === target.line)?.status).toBe(status);
      }),
      { numRuns: RUNS },
    );
  });
});

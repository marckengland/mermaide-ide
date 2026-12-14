// Task 5.5: a spec task's context within its token budget, the files a task names, the linked
// tests, and "Run all" order from a tasks.md's Task Dependency Graph (a hand-edited block too).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "@mermaide/engine";
import { describe, expect, it } from "vitest";
import { dependencyWaves, findTask, linkedTests, namedPaths, parseTasks, quickSpecSections, runOrder, taskContext, type TaskContextInput } from "../src/index.ts";

const REQUIREMENTS = [
  "# Requirements",
  "### Requirement 1: Sign in",
  "**User Story:** As a user, I want to sign in.",
  "#### Acceptance Criteria",
  "1. WHEN a user signs in, THE Auth Service SHALL start a session.",
  "2. THE Auth Service SHALL hash passwords.",
  "### Requirement 2: Lockout",
  "**User Story:** As an admin, I want brute force stopped.",
  "#### Acceptance Criteria",
  `1. WHEN an email fails five times, THE Auth Service SHALL lock it. ${"Padding. ".repeat(400)}`,
  "",
].join("\n");
const DESIGN = `# Design\n\n## AuthService (R1.1)\nSigns users in.\n\n## Lockout (R2.1)\n${"Counter details. ".repeat(400)}\n`;
const TASKS = "- [x] 1. Sign in\n  - [x] 1.1 Add `src/auth.ts`\n    - _Requirements: 1.1_\n- [ ] 2. More\n  - [ ] 2.1 Hash in `src/auth.ts` with `src/auth.test.ts`\n    - _Requirements: 1.2_\n";

function input(overrides: Partial<TaskContextInput> = {}): TaskContextInput {
  const tasks = parseTasks(TASKS);
  const task = findTask(tasks, { id: "2.1" });
  if (!task) throw new Error("no task 2.1");
  return { folder: ".mermaide/specs/login/", workflow: "requirements-first", tasks, task, requirements: REQUIREMENTS, design: DESIGN, files: [{ path: "src/auth.ts", text: "export {};\n" }], touchedFiles: ["src/auth.ts"], steering: [{ label: "Steering (always): tech", tokens: 50 }], budgetTokens: 32_000, estimate: estimateTokens, ...overrides };
}

describe("taskContext", () => {
  it("carries whole documents, the named files, completed tasks, touched files, and steering within the budget", () => {
    const context = taskContext(input());
    expect(context.prompt).toContain("Task 2.1 of the spec in `.mermaide/specs/login/`");
    expect(context.prompt).toContain("## requirements.md (the task references 1.2)");
    expect(context.prompt).toContain("## design.md");
    expect(context.prompt).toContain("## Completed tasks\n- 1 Sign in\n- 1.1 Add `src/auth.ts`");
    expect(context.prompt).toContain("## Files earlier tasks changed\n- `src/auth.ts`");
    expect(context.prompt).toContain("## Steering for this task (in your system prompt)\n- Steering (always): tech");
    expect(context.references).toEqual([{ type: "reference", kind: "file", label: "#File src/auth.ts", source: "src/auth.ts", text: "export {};\n" }]);
    expect(context.omitted).toEqual([]);
    expect(context.tokens).toBeLessThanOrEqual(32_000);
  });

  it("over budget: the referenced criteria in full, the design sections that reference them, outlines, and what was left out", () => {
    const context = taskContext(input({ budgetTokens: 900, files: [{ path: "src/auth.ts", text: "x".repeat(8_000) }, { path: ".env", text: null, why: "excluded" }] }));
    expect(context.prompt).toContain("## Requirements it references (requirements.md)\n### Requirement 1: Sign in\n**User Story:** As a user, I want to sign in.\n1.2. THE Auth Service SHALL hash passwords.");
    expect(context.prompt).not.toContain("1.1. WHEN a user signs in");
    expect(context.prompt).toContain("Other requirements (read requirements.md for their criteria):\n- Requirement 2: Lockout");
    expect(context.prompt).not.toContain("Counter details.");
    expect(context.references).toEqual([]);
    expect(context.omitted).toEqual(["`src/auth.ts`", "`.env` (excluded)"]);
    expect(context.prompt).toContain("## Left out for the context budget (read them with your tools if you need them)\n- `src/auth.ts`\n- `.env` (excluded)");
    expect(context.tokens).toBeLessThanOrEqual(900);
  });

  it("finds the paths a task names, and the tests linked to it", () => {
    expect(namedPaths("Hash in `src/auth.ts` with `src/auth.test.ts`, per `tasks.md`; run `npm test` and `../escape.ts`")).toEqual(["src/auth.ts", "src/auth.test.ts", "tasks.md"]);
    expect(linkedTests(["src/auth.ts", "src/auth.test.ts", "tests/login.py", "pkg/lock_test.go"])).toBe("pkg/lock_test.go src/auth.test.ts tests/login.py");
    expect(linkedTests(["src/auth.ts"])).toBeNull();
    // A name the shell would read specially runs the whole suite instead.
    expect(linkedTests(["src/$(x).test.ts"])).toBeNull();
  });
});

describe("run order", () => {
  const withGraph = (graph: string) => parseTasks(`- [ ] 1. A\n  - [ ] 1.1 A1\n  - [ ]* 1.2 A2\n- [ ] 2. B\n  - [ ] 2.1 B1\n  - [ ] 2.2 B2\n- [ ] 3. C\n\n## Task Dependency Graph\n\n\`\`\`json\n${graph}\n\`\`\`\n`);

  it("follows the graph's waves, a parent's wave for its sub-tasks, then the tasks no wave names, in list order", () => {
    const document = withGraph('{ "waves": [ { "id": 0, "tasks": ["2.2"] }, { "id": 1, "tasks": ["1", "2.1"] } ] }');
    expect(dependencyWaves(document)).toEqual({ waves: [["2.2"], ["1", "2.1"]], problem: null });
    expect(runOrder(document)).toMatchObject({ graphProblem: null });
    expect(runOrder(document).tasks.map((task) => task.id)).toEqual(["2.2", "1.1", "2.1", "3"]);
    // A parent's run: its required sub-tasks.
    const parent = findTask(document, { id: "2" });
    expect(parent && runOrder(document, parent).tasks.map((task) => task.id)).toEqual(["2.2", "2.1"]);
  });

  it("reads a hand-edited block that isn't JSON wave by wave and says so, and uses list order without a graph", () => {
    const document = withGraph('{\n  "waves": [\n    { "id": 0, "tasks": ["3"] }\n    { "id": 1, "tasks": ["2.1", "2.2"] }\n  ]\n}');
    const graph = dependencyWaves(document);
    expect(graph?.waves).toEqual([["3"], ["2.1", "2.2"]]);
    expect(graph?.problem).toMatch(/^The Task Dependency Graph in tasks\.md \(line 9\): it isn't valid JSON \(.+\), so it was read wave by wave\.$/);
    expect(runOrder(document).tasks.map((task) => task.id)).toEqual(["3", "2.1", "2.2", "1.1"]);
    expect(runOrder(document).graphProblem).toBe(graph?.problem);
    const plain = parseTasks("- [ ] 1. A\n  - [ ] 1.1 A1\n- [ ]* 2. Optional\n  - [ ] 2.1 Under an optional parent\n- [ ] 3. C\n");
    expect(dependencyWaves(plain)).toBeNull();
    expect(runOrder(plain)).toEqual({ tasks: expect.any(Array), graphProblem: null });
    expect(runOrder(plain).tasks.map((task) => task.id)).toEqual(["1.1", "3"]);
  });

  it("reports a block with nothing readable or no closing fence, and runs those in list order", () => {
    const junk = dependencyWaves(withGraph("waves: 2.1 then 1.1"));
    expect(junk).toMatchObject({ waves: [], problem: expect.stringContaining("no wave could be read, so tasks run in list order") });
    const unclosed = parseTasks('- [ ] 1. A\n- [ ] 2. B\n\n## Task Dependency Graph\n\n```json\n{ "waves": [ { "id": 0, "tasks": ["2"] } ] }\n');
    expect(dependencyWaves(unclosed)).toMatchObject({ waves: [], problem: expect.stringContaining("never closes") });
    expect(runOrder(unclosed).tasks.map((task) => task.id)).toEqual(["1", "2"]);
    // A shorter fence inside a longer one doesn't close it.
    const nested = parseTasks('- [ ] 1. A\n- [ ] 2. B\n\n## Task Dependency Graph\n\n````json\n{ "waves": [ { "id": 0, "tasks": ["2"] } ] }\n```\n````\n');
    expect(dependencyWaves(nested)?.problem).toContain("isn't valid JSON");
  });

  it("parses the real mermaide-ide tasks.md graph as JSON: 20 waves, 5.5 after 5.4", () => {
    const file = fileURLToPath(new URL("../../../../.kiro/specs/mermaide-ide/tasks.md", import.meta.url));
    const document = parseTasks(readFileSync(file, "utf8"));
    const graph = dependencyWaves(document);
    expect(graph?.problem).toBeNull();
    expect(graph?.waves).toHaveLength(20);
    const wave = (id: string) => graph?.waves.findIndex((ids) => ids.includes(id)) ?? -1;
    expect(wave("5.4")).toBeGreaterThanOrEqual(0);
    expect(wave("5.5")).toBeGreaterThan(wave("5.4"));
    const order = runOrder(document);
    expect(order.graphProblem).toBeNull();
    const ids = order.tasks.map((task) => task.id);
    expect(ids.indexOf("5.5")).toBeGreaterThan(ids.indexOf("5.4"));
    // The same file with CRLF line endings reads the same.
    expect(dependencyWaves(parseTasks(readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n")))).toEqual(graph);
  });
});

// Task 5.6: a Quick Spec's task gets its criteria and design from the one combined tasks.md.
describe("Quick Spec task context", () => {
  const QUICK = [
    "# Quick Spec: Lockout",
    "## Summary",
    "Lock an email after repeated failures.",
    "## Requirements",
    "### Requirement 1: Lockout",
    "**User Story:** As an admin, I want brute force stopped.",
    "#### Acceptance Criteria",
    "1. WHEN an email fails five sign-ins, THE Auth Service SHALL lock it.",
    "2. THE Auth Service SHALL unlock it after 15 minutes.",
    "## Design",
    "- A counter in `src/lockout.ts` (R1.1).",
    "```md",
    "## Requirements",
    "not a heading: inside a fence",
    "```",
    "## Tasks",
    "- [ ] 1. Add the lockout counter",
    "  - _Requirements: 1.2_",
    "",
  ].join("\n");

  it("splits the combined document into its Requirements and Design sections", () => {
    const sections = quickSpecSections(QUICK);
    expect(sections.requirements).toBe(QUICK.slice(QUICK.indexOf("### Requirement 1"), QUICK.indexOf("\n## Design")));
    expect(sections.design).toBe("- A counter in `src/lockout.ts` (R1.1).\n```md\n## Requirements\nnot a heading: inside a fence\n```");
    expect(quickSpecSections("# Quick Spec\n## Tasks\n- [ ] 1. x\n")).toEqual({ requirements: null, design: null });
  });

  it("puts the task's criteria from tasks.md in its first message, named after the section", () => {
    const tasks = parseTasks(QUICK);
    const task = findTask(tasks, { id: "1" });
    if (!task) throw new Error("no task 1");
    const sections = quickSpecSections(QUICK);
    const context = taskContext(input({ workflow: "quick", tasks, task, requirements: sections.requirements, design: sections.design, files: [], touchedFiles: [], steering: [] }));
    expect(context.prompt).toContain("(workflow: quick)");
    expect(context.prompt).toContain("## tasks.md › Requirements (the task references 1.2)");
    expect(context.prompt).toContain("2. THE Auth Service SHALL unlock it after 15 minutes.");
    expect(context.prompt).toContain("## tasks.md › Design\n- A counter in `src/lockout.ts` (R1.1).");
    expect(context.prompt).not.toContain("requirements.md");
    expect(context.prompt).not.toContain("design.md");
  });
});

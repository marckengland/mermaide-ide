// Task 5.2 (R3.9): the spec prompts against their fixtures. `evals/spec/fixtures/kiro/mermaide-ide`
// is this repo's own Kiro spec folder; the formats the prompts prescribe must be the ones it uses,
// and the tasks grammar in the prompts must parse with 5.1's parser. `evals/spec/fixtures/spec-kit`
// holds github/spec-kit's templates (MIT, vendored unmodified); the prompts cover their ideas
// without copying them. Then a scripted-model session: the spec-tasks agent reads a spec's
// requirements and design and writes tasks.md, which parses and covers every criterion, while its
// write scope, tool list, and model-family variant hold on the real engine and permission policy.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initShellParser, PolicyEngine, type GitInfo } from "@mermaide/policy";
import { allTasks, parseTasks, serializeTasks, taskTestMappings } from "@mermaide/specs";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { defaultPromptLibrary, policyToolPolicy, PromptBuilder, SAFETY_PROMPT, SPEC_DOCUMENT_TOOLS, type Tool } from "../src/index.ts";
import { appendTool, call, harness, ScriptedModel, stop, text, tool, toolCalls } from "./support/scripted.ts";
import { writeFileTool } from "./support/write-tool.ts";

const FIXTURES = path.resolve(import.meta.dirname, "..", "..", "..", "..", "evals", "spec", "fixtures");
const fixture = (file: string) => readFileSync(path.join(FIXTURES, file), "utf8");
const library = defaultPromptLibrary();
const promptOf = (agent: string, family?: string) => library.agent(agent, family).text;

/** The criteria ids (`2.3`) a requirements document defines: numbered lines under each requirement's Acceptance Criteria. */
function criteriaIds(requirements: string): string[] {
  const ids: string[] = [];
  let requirement: string | undefined;
  let inCriteria = false;
  for (const line of requirements.split("\n")) {
    const heading = /^### Requirement (\d+):/.exec(line);
    if (heading) [requirement, inCriteria] = [heading[1], false];
    else if (line.startsWith("#### Acceptance Criteria")) inCriteria = true;
    else if (line.startsWith("#")) inCriteria = false;
    else if (inCriteria && requirement) {
      const criterion = /^(\d+)\. /.exec(line);
      if (criterion) ids.push(`${requirement}.${criterion[1]}`);
    }
  }
  return ids;
}
const criteriaLines = (requirements: string) => requirements.split("\n").filter((line, index, lines) => /^\d+\. /.test(line) && lines.slice(0, index).reverse().find((earlier) => earlier.startsWith("#"))?.startsWith("#### Acceptance Criteria"));
const EARS_START = /^\d+\. (WHEN|WHILE|IF|WHERE|THE)\b/;

/** The Markdown example that follows `heading` in a prompt: the heading, then blank and bullet lines up to the first other line. */
function example(prompt: string, heading: string): string {
  const lines = prompt.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) throw new Error(`no ${heading} in the prompt`);
  const end = lines.findIndex((line, index) => index > start && line !== "" && !/^\s*- /.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n").trimEnd() + "\n";
}

describe("the Kiro fixture (this repo's spec folder)", () => {
  const requirements = fixture("kiro/mermaide-ide/requirements.md");
  const design = fixture("kiro/mermaide-ide/design.md");
  const tasks = fixture("kiro/mermaide-ide/tasks.md");

  it("uses the requirements format spec-requirements prescribes", () => {
    const prompt = promptOf("spec-requirements");
    expect(requirements.split("\n")[0]).toMatch(/^# Requirements: /);
    expect(prompt).toContain("# Requirements: <Feature name>");
    for (const heading of ["## Introduction", "### Requirement ", "**User Story:** As a", "#### Acceptance Criteria"]) {
      expect(requirements).toContain(heading);
      expect(prompt).toContain(heading);
    }
    // Every requirement has a story and criteria, the criteria are SHALL statements, and nearly all follow an EARS pattern.
    const count = (pattern: RegExp) => requirements.split("\n").filter((line) => pattern.test(line)).length;
    expect(count(/^### Requirement \d+: /)).toBeGreaterThan(40);
    expect(count(/^\*\*User Story:\*\* As .+, I want .+, so that /)).toBe(count(/^### Requirement \d+: /));
    expect(count(/^#### Acceptance Criteria$/)).toBe(count(/^### Requirement \d+: /));
    const criteria = criteriaLines(requirements);
    expect(criteria.length).toBeGreaterThan(300);
    expect(criteria.every((line) => line.includes("SHALL"))).toBe(true);
    expect(criteria.filter((line) => EARS_START.test(line)).length / criteria.length).toBeGreaterThan(0.85);
    // The criterion ids the prompts use (`3.9`) are the ones tasks.md refers to.
    expect(criteriaIds(requirements)).toContain("3.9");
    expect(criteriaIds(requirements)).toContain("18.4");
  });

  it("uses the design sections spec-design prescribes, with Mermaid diagrams", () => {
    const prompt = promptOf("spec-design");
    expect(design.split("\n")[0]).toMatch(/^# Design: /);
    expect(prompt).toContain("# Design: <Feature name>");
    const headings = new Set(design.split("\n").filter((line) => line.startsWith("## ")).map((line) => line.toLowerCase()));
    for (const heading of ["## Overview", "## Architecture", "## Error Handling", "## Testing Strategy", "## Requirement Traceability"]) {
      expect(prompt).toContain(heading);
      expect(headings).toContain(heading.toLowerCase());
    }
    expect(design).toContain("```mermaid");
    expect(design).toContain("stateDiagram-v2");
    expect(design).toContain("sequenceDiagram");
  });

  it("uses the tasks grammar the prompts prescribe, and every requirement reference resolves", () => {
    const parsed = parseTasks(tasks);
    expect(serializeTasks(parsed)).toBe(tasks);
    const all = allTasks(parsed);
    expect(all.length).toBeGreaterThan(150);
    expect(tasks.split("\n")[0]).toMatch(/^# Implementation Plan: /);
    const known = new Set(criteriaIds(requirements));
    const referenced = all.flatMap((task) => task.requirements);
    expect(referenced.length).toBeGreaterThan(100);
    expect(referenced.filter((id) => !known.has(id))).toEqual([]);
    expect(new Set(all.map((task) => task.role).filter((role) => role !== undefined))).toEqual(new Set(["backend", "frontend", "review", "spec"]));
    for (const prompt of [promptOf("spec-tasks"), promptOf("spec-tasks", "local"), promptOf("quick-spec")]) for (const role of ["frontend", "backend", "spec", "review"]) expect(prompt).toContain(`\`${role}\``);
  });

  it("has a tasks example in each tasks prompt that parses with the tasks.md parser", () => {
    for (const [agent, family] of [["spec-tasks", undefined], ["spec-tasks", "local"]] as const) {
      const sample = example(promptOf(agent, family), "# Implementation Plan: <Feature name>");
      const parsed = parseTasks(sample);
      expect(serializeTasks(parsed)).toBe(sample);
      expect(allTasks(parsed).map((task) => [task.id, task.status, task.optional, task.depth])).toEqual([
        ["1", "not_started", false, 0],
        ["1.1", "not_started", false, 1],
        ["1.2", "not_started", true, 1],
        ["2", "not_started", false, 0],
      ]);
      const [first] = parsed.tasks;
      expect(first?.children[0]).toMatchObject({ requirements: ["1.1", "1.2"], role: "backend" });
      expect(first?.children[1]?.requirements).toEqual(["1.3"]);

      const single = parseTasks(example(promptOf(agent, family), "# Implementation Plan: <Small feature name>"));
      expect(allTasks(single)).toMatchObject([{ id: "1", status: "not_started", optional: false, requirements: ["1.1", "1.2"], children: [] }]);
      const task = single.tasks[0]!;
      const mappings = taskTestMappings(single, task);
      expect(mappings.get("1.1")).toEqual(new Set(["node --test"]));
      expect(mappings.has("1.2")).toBe(false);
      const details = task.details.map((index) => single.lines[index]?.text.trim());
      expect(details).toEqual(expect.arrayContaining([
        "- Test evidence for R1.1 comes from `report.test.mjs`, where the JSON totals test compares the parsed output with the exact expected object.",
        "- Coverage gap for R1.2 includes CSV rows and escaping, which still need assertions.",
      ]));
    }
    const quick = parseTasks(example(promptOf("quick-spec"), "## Tasks"));
    expect(allTasks(quick).map((task) => [task.id, task.optional, task.requirements])).toEqual([
      ["1", false, ["1.1", "1.2"]],
      ["2", true, ["1.2"]],
    ]);
  });
});

describe("the spec-kit fixture (github/spec-kit templates, MIT)", () => {
  const spec = fixture("spec-kit/spec-template.md");
  const plan = fixture("spec-kit/plan-template.md");
  const tasks = fixture("spec-kit/tasks-template.md");

  it("is vendored with its license", () => {
    expect(fixture("spec-kit/LICENSE")).toMatch(/^MIT License\s+Copyright GitHub, Inc\./);
    expect(fixture("README.md")).toContain("68b94af0079b48071a6596568190997836e1290e");
  });

  it("has ideas the requirements prompt covers in every variant, in Mermaide's own words", () => {
    // spec-kit's idea (in its template) → how spec-requirements says it.
    const ideas: readonly (readonly [string, string])[] = [
      ["(Priority: P1)", "by importance"],
      ["**Independent Test**", "the smallest slice that's useful on its own"],
      ["### Edge Cases", "unhappy paths"],
      ["[NEEDS CLARIFICATION:", "ask with the `question` tool"],
      ["## Assumptions", "## assumptions"],
      ["### Measurable Outcomes", "numbers where they matter"],
    ];
    for (const family of [undefined, "anthropic", "openai"]) {
      const prompt = promptOf("spec-requirements", family).toLowerCase();
      for (const [template, covered] of ideas) {
        expect(spec).toContain(template);
        expect(prompt).toContain(covered);
      }
    }
  });

  it("has ideas the design and tasks prompts cover", () => {
    const design = promptOf("spec-design");
    expect(plan).toContain("## Technical Context");
    expect(plan).toContain("## Project Structure");
    expect(design).toContain("Study the code the design touches");
    expect(design).toContain("Cite real paths.");
    const prompt = promptOf("spec-tasks");
    expect(tasks).toContain("**Checkpoint**");
    expect(prompt).toContain("with a checkpoint task where the build and all tests must pass");
    expect(tasks).toContain("Write these tests FIRST");
    expect(prompt).toContain("Tests come with the code they test");
    expect(tasks).toContain("Include exact file paths in descriptions");
    expect(prompt).toContain("name the files or components it touches");
  });

  it("numbers its tasks T001, which Mermaide's grammar reads as tasks without ids, so the tasks prompts ask for numbered ids", () => {
    const parsed = parseTasks(tasks);
    expect(serializeTasks(parsed)).toBe(tasks);
    const all = allTasks(parsed);
    expect(all.length).toBeGreaterThan(30);
    expect(all.every((task) => task.id === undefined && /^T(\d{3}|XXX) /.test(task.title))).toBe(true);
    for (const prompt of [promptOf("spec-tasks"), promptOf("spec-tasks", "local")]) expect(prompt).toMatch(/Top-level ids (are )?`1\.`, `2\.`/);
  });
});

// A small spec for the session: two requirements, four criteria.
const REQUIREMENTS = `# Requirements: Login

## Introduction
Users sign in with an email and a password.

## Requirements

### Requirement 1: Sign in
**User Story:** As a user, I want to sign in, so that I can see my projects.

#### Acceptance Criteria
1. WHEN a user submits a known email and its password, THE Auth Service SHALL start a session.
2. IF the password is wrong, THEN THE Auth Service SHALL refuse the sign-in and say so.

### Requirement 2: Lockout
**User Story:** As an admin, I want repeated failures locked out, so that passwords can't be guessed.

#### Acceptance Criteria
1. WHEN an email fails five sign-ins within 10 minutes, THE Auth Service SHALL lock it for 15 minutes.
2. THE Auth Service SHALL count failures per email for any sequence of attempts.
`;
const DESIGN = "# Design: Login\n\n## Overview\nAn `AuthService` in `src/auth.ts` with a failure counter.\n";
const TASKS = `# Implementation Plan: Login

- [ ] 1. Sign-in
  - [ ] 1.1 Add \`AuthService.signIn\` in \`src/auth.ts\` with its tests
    - _Requirements: 1.1, 1.2_
    - _Role: backend_
- [ ] 2. Lockout
  - [ ] 2.1 Count failures per email and lock after five in 10 minutes
    - _Requirements: 2.1, 2.2_
    - _Role: backend_
  - [ ]* 2.2 Write property-based tests for the failure counter
    - Property: for any sequence of attempts, the count per email equals its failures in the window
    - _Requirements: 2.2_
- [ ] 3. Checkpoint: the build and all tests pass
  - _Requirements: 1.1, 1.2, 2.1, 2.2_
`;

describe("a spec-tasks session (scripted model)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  beforeAll(async () => {
    await initShellParser();
  });
  const git: GitInfo = { defaultBranches: () => ["main"], currentBranch: () => "feature" };

  it("reads the spec, writes tasks.md that parses and covers every criterion, and can't write anything else", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-spec-tasks-")));
    dirs.push(root);
    const ws = path.join(root, "ws");
    const folder = path.join(ws, ".mermaide", "specs", "login");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "requirements.md"), REQUIREMENTS);
    writeFileSync(path.join(folder, "design.md"), DESIGN);
    const policy = PolicyEngine.createSync({ workspace: ws, userConfigDir: path.join(root, "home", ".mermaide"), home: path.join(root, "home"), git, tempDirs: [path.join(root, "scratch")] });
    const read: Tool = tool({ name: "read", effect: "read-only", run: async (args) => ({ output: readFileSync(path.join(ws, String((args as { path: string }).path)), "utf8") }) });
    const model = new ScriptedModel([
      [call("r1", "read", { path: ".mermaide/specs/login/requirements.md" }), call("r2", "read", { path: ".mermaide/specs/login/design.md" }), toolCalls],
      [call("w1", "write", { path: ".mermaide/specs/login/tasks.md", content: TASKS }), call("w2", "write", { path: "src/auth.ts", content: "export {};\n" }), call("w3", "write", { path: ".mermaide/specs/login/requirements.md", content: "# Changed\n" }), call("s1", "shell", { command: "npm test" }), toolCalls],
      [text("tasks.md is ready for review: 3 tasks, every criterion covered."), stop],
    ]);
    // A local model: the builder picks spec-tasks's local variant for each call.
    const families: (string | null)[] = [];
    const prompt = new PromptBuilder({ family: (id) => (families.push(id), id?.startsWith("ollama/") ? "local" : undefined) });
    const h = harness({ model, prompt, tools: [read, writeFileTool(ws), appendTool("shell", path.join(root, "shell.log"))], policy: policyToolPolicy(policy), mode: "supervised" });
    expect(h.engine.updateSession(h.sessionId, { agent: "spec-tasks", model: "ollama/qwen3:8b" }).ok).toBe(true);
    // What the spec engine (5.3) grants a phase's session: its one document, without a permission card.
    h.engine.allowances.grant({ sessionId: h.sessionId, agent: "spec-tasks", files: [path.join(folder, "tasks.md")] });

    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Spec folder: `.mermaide/specs/login/`. Write tasks.md from the approved requirements and design." });
    if (!submitted.ok) throw new Error(submitted.error.message);
    await h.engine.turns.whenIdle();

    // The model saw the local variant, then the safety rules, and only the agent's tools.
    const system = model.requests[0]?.system ?? "";
    expect(system.startsWith(library.agent("spec-tasks", "local").text)).toBe(true);
    expect(system).toContain("Copy the shape of each task and its detail bullets");
    expect(system).toContain(SAFETY_PROMPT);
    expect(model.requests.map((request) => request.system)).toEqual(model.requests.map(() => system));
    expect(families.every((id) => id === "ollama/qwen3:8b")).toBe(true);
    expect(model.requests[0]?.tools.map((spec) => spec.name).sort()).toEqual(["read", "write"]);
    expect(SPEC_DOCUMENT_TOOLS).not.toContain("shell");

    const calls = h.store.toolCallsForTurn(submitted.value.id);
    expect(calls.map((row) => [row.name, row.status])).toEqual([
      ["read", "completed"],
      ["read", "completed"],
      ["write", "completed"],
      ["write", "denied"],
      ["write", "denied"],
      ["shell", "denied"],
    ]);
    expect(calls[3]?.output).toBe("The spec-tasks agent writes only tasks.md in the spec folder, so this call didn't run.");
    expect(calls[4]?.output).toBe(calls[3]?.output);
    expect(calls[5]?.output).toContain("The spec-tasks agent can use only read, ls, glob, grep, lsp, steering_load, question, write");
    // No permission card: the allowance settled the one write; the others never reached the policy.
    expect(h.engine.turns.listAttention({})).toMatchObject({ ok: true, value: [expect.objectContaining({ kind: "review" })] });
    expect(readFileSync(path.join(folder, "requirements.md"), "utf8")).toBe(REQUIREMENTS);
    expect(() => readFileSync(path.join(ws, "src", "auth.ts"))).toThrow();

    // The document it wrote parses with 5.1's parser and covers every criterion.
    const written = readFileSync(path.join(folder, "tasks.md"), "utf8");
    const parsed = parseTasks(written);
    expect(serializeTasks(parsed)).toBe(written);
    const all = allTasks(parsed);
    expect(all.map((task) => task.id)).toEqual(["1", "1.1", "2", "2.1", "2.2", "3"]);
    expect(all.every((task) => task.status === "not_started")).toBe(true);
    expect(all.find((task) => task.id === "2.2")?.optional).toBe(true);
    const covered = new Set(all.flatMap((task) => task.requirements));
    expect(criteriaIds(REQUIREMENTS).filter((id) => !covered.has(id))).toEqual([]);
    expect([...covered].filter((id) => !criteriaIds(REQUIREMENTS).includes(id))).toEqual([]);
    expect(all.filter((task) => task.children.length === 0).every((task) => task.requirements.length > 0)).toBe(true);
  });
});

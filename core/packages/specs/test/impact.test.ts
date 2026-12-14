// Task 5.3: the deterministic part of the staleness analysis (R3.7): requirement ids from
// requirements.md, the ids that changed since approval, the design sections and tasks that refer
// to them, and how the cheap model's reply refines that list. On a small spec and on this repo's
// own spec folder (the 5.2 fixture).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analysisPrompt, diffRequirements, markdownSections, parseAnalysisReply, parseRequirements, referencedIds, referenceImpact, refineImpact, specAnalysisChain, withoutTaskStatuses } from "../src/index.ts";

const REQUIREMENTS = `# Requirements: Login

## Introduction
Sign-in for the web app.

### Requirement 1: Sign in

**User Story:** As a user, I want to sign in, so that I see my data.

#### Acceptance Criteria
1. WHEN a user submits a valid email and password, THE Auth Service SHALL start a session.
2. WHEN the password is wrong, THE Auth Service SHALL show an error
   without saying which field was wrong.

### Requirement 2: Lockout

**User Story:** As an admin, I want brute force stopped.

#### Acceptance Criteria
1. WHEN an email fails five sign-ins within 10 minutes, THE Auth Service SHALL lock it for 15 minutes.
2. THE Auth Service SHALL count failures per email.

## Assumptions
1. Email is the only identifier.
`;
const DESIGN = `# Design: Login

## Overview
An AuthService with a failure counter.

## Components
### AuthService (R1)
Signs users in.
### Lockout counter
Counts failures per email (R2.2) and locks after five (Requirement 2, criterion 1).

## Requirement Traceability
| Requirement | Sections |
|---|---|
| 1.1 | AuthService |
| 2.1 | Lockout counter |
`;
const TASKS = `# Implementation Plan

- [x] 1. Sign-in
  - [x] 1.1 Add AuthService.signIn
    - _Requirements: 1.1, 1.2_
- [-] 2. Lockout
  - [ ] 2.1 Count failures and lock after five
    - _Requirements: 2.1, 2.2_
  - [ ]* 2.2 Property test for the counter
    - _Requirements: 2.2_
`;

describe("requirements.md", () => {
  it("reads requirements and their criteria, with wrapped lines, and stops at the next section", () => {
    const blocks = parseRequirements(REQUIREMENTS);
    expect(blocks.map((block) => [block.id, block.title, block.criteria.map((criterion) => criterion.id)])).toEqual([
      ["1", "Sign in", ["1.1", "1.2"]],
      ["2", "Lockout", ["2.1", "2.2"]],
    ]);
    expect(blocks[0]?.criteria[1]?.text).toBe("WHEN the password is wrong, THE Auth Service SHALL show an error without saying which field was wrong.");
    expect(blocks[0]?.intro).toContain("As a user, I want to sign in");
  });

  it("diffs the approved and current text into changed ids", () => {
    const edited = REQUIREMENTS.replace("lock it for 15 minutes", "lock it for 30 minutes")
      .replace("   without saying which field was wrong.", "   without   saying which field was wrong.")
      .replace("As an admin, I want brute force stopped.", "As an admin, I want brute force slowed down.")
      .replace("2. THE Auth Service SHALL count failures per email.\n", "2. THE Auth Service SHALL count failures per email.\n3. THE Auth Service SHALL log each lockout.\n");
    expect(diffRequirements(REQUIREMENTS, edited)).toEqual([
      { id: "2", kind: "changed", before: expect.stringContaining("brute force stopped"), after: expect.stringContaining("slowed down") },
      { id: "2.1", kind: "changed", before: expect.stringContaining("15 minutes"), after: expect.stringContaining("30 minutes") },
      { id: "2.3", kind: "added", before: null, after: "THE Auth Service SHALL log each lockout." },
    ]);
    expect(diffRequirements(REQUIREMENTS, REQUIREMENTS.replace(/\n1\. WHEN a user[^\n]*\n/, "\n"))).toEqual(expect.arrayContaining([expect.objectContaining({ id: "1.1", kind: "removed" })]));
    expect(diffRequirements(REQUIREMENTS, REQUIREMENTS.replace("\n", "\r\n"))).toEqual([]);
  });
});

describe("the reference impact", () => {
  it("finds the design sections and tasks that refer to a changed id", () => {
    expect([...referencedIds("(R2.3) and R4, Requirement 5, criterion 2, Requirements 6.1 and 6.2\n| 7.1 | x |\n_Requirements: 8.1, 8.2_")].sort()).toEqual(["2.3", "4", "5.2", "6.1", "6.2", "7.1", "8.1", "8.2"]);
    const current = REQUIREMENTS.replace("lock it for 15 minutes", "lock it for 30 minutes");
    const impact = referenceImpact({ changed: ["requirements"], approved: { requirements: REQUIREMENTS }, current: { requirements: current, design: DESIGN, tasks: TASKS } });
    expect(impact.changedRequirements.map((change) => change.id)).toEqual(["2.1"]);
    expect(impact.designSections.map((section) => [section.path, section.requirements])).toEqual([
      ["Design: Login › Components › Lockout counter", ["2.1"]],
      ["Design: Login › Requirement Traceability", ["2.1"]],
    ]);
    expect(impact.tasks.map((task) => [task.id, task.requirements, task.sources])).toEqual([["2.1", ["2.1"], ["reference"]]]);
    // A story change touches every reference to the requirement.
    const story = referenceImpact({ changed: ["requirements"], approved: { requirements: REQUIREMENTS }, current: { requirements: REQUIREMENTS.replace("I want to sign in", "I want to log in"), design: DESIGN, tasks: TASKS } });
    expect(story.designSections.map((section) => section.heading)).toEqual(["AuthService (R1)", "Requirement Traceability"]);
    expect(story.tasks.map((task) => task.id)).toEqual(["1.1"]);
    // Without the approved text there are no ids to diff; the model gets the documents instead.
    expect(referenceImpact({ changed: ["requirements"], approved: { requirements: null }, current: { requirements: current, design: DESIGN, tasks: TASKS } }).tasks).toEqual([]);
  });

  it("maps a change in this repo's own requirements to the sections and tasks that cite it", () => {
    const folder = new URL("../../../../evals/spec/fixtures/kiro/mermaide-ide/", import.meta.url);
    const read = (name: string) => readFileSync(fileURLToPath(new URL(name, folder)), "utf8");
    const requirements = read("requirements.md");
    const current = requirements.replace("THE Agent Core SHALL flag the affected design sections and tasks for the user to regenerate.", "THE Agent Core SHALL flag the affected design sections and tasks, with a reason for each.");
    expect(current).not.toBe(requirements);
    const impact = referenceImpact({ changed: ["requirements"], approved: { requirements }, current: { requirements: current, design: read("design.md"), tasks: read("tasks.md") } });
    expect(impact.changedRequirements.map((change) => change.id)).toEqual(["3.7"]);
    expect(impact.tasks.map((task) => task.id)).toEqual(expect.arrayContaining(["5.3", "5.7"]));
    expect(impact.tasks.every((task) => task.requirements.includes("3.7"))).toBe(true);
    // Sections that cite R3 as a whole, or R3.7 itself.
    expect(impact.designSections.map((section) => section.heading)).toEqual(expect.arrayContaining(["Specs UI (R3)", "Spec engine (R3)"]));
  });
});

describe("the cheap model's refinement", () => {
  const current = REQUIREMENTS.replace("lock it for 15 minutes", "lock it for 30 minutes");
  const input = { changed: ["requirements" as const], approved: { requirements: REQUIREMENTS }, current: { requirements: current, design: DESIGN, tasks: TASKS } };
  const impact = referenceImpact(input);

  it("gets the changed ids, the headings, the tasks, and what was found", () => {
    const prompt = analysisPrompt({ ...input, impact, spec: ".mermaide/specs/login" });
    expect(prompt).toContain("- 2.1 (changed)\n  before: WHEN an email fails five sign-ins within 10 minutes, THE Auth Service SHALL lock it for 15 minutes.");
    expect(prompt).toContain("- Lockout counter");
    expect(prompt).toContain("- 2.2 Property test for the counter [2.2]");
    expect(prompt).toContain("- task: 2.1");
  });

  it("adds the items it names that exist, with reasons, and keeps every direct reference", () => {
    const reply = parseAnalysisReply('<think>hm</think>```json\n{"summary":"The lock is longer.","designSections":[{"heading":"Overview","reason":"mentions the lock"},{"heading":"No such section"}],"tasks":[{"id":"2.1","reason":"the duration"},{"id":2.2,"reason":"the property covers the window"},{"id":"9.9"}]}\n```');
    if (!reply.ok) throw new Error(reply.message);
    expect(reply.reply.summary).toBe("The lock is longer.");
    const refined = refineImpact({ impact, reply: reply.reply, design: DESIGN, tasks: TASKS });
    expect(refined.designSections.map((section) => [section.heading, section.sources, section.reason])).toEqual([
      ["Overview", ["model"], "mentions the lock"],
      ["Lockout counter", ["reference"], null],
      ["Requirement Traceability", ["reference"], null],
    ]);
    expect(refined.tasks.map((task) => [task.id, task.sources, task.reason])).toEqual([
      ["2.1", ["reference", "model"], "the duration"],
      ["2.2", ["model"], "the property covers the window"],
    ]);
    expect(parseAnalysisReply("no json here")).toMatchObject({ ok: false });
    expect(parseAnalysisReply('{"designSections": "nope"}')).toEqual({ ok: true, reply: { summary: null, designSections: [], tasks: [] } });
  });

  it("stays on local models in local-only mode and for a spec pinned to a local model", () => {
    const isLocal = (id: string) => id.startsWith("ollama/");
    const base = { sessionModel: null, cheap: ["deepseek/flash", "ollama/qwen3"], defaults: ["anthropic/sonnet"], localOnly: false, isLocal };
    expect(specAnalysisChain(base)).toEqual(["deepseek/flash", "ollama/qwen3"]);
    expect(specAnalysisChain({ ...base, localOnly: true })).toEqual(["ollama/qwen3"]);
    expect(specAnalysisChain({ ...base, sessionModel: "ollama/big", cheap: ["deepseek/flash"] })).toEqual(["ollama/big"]);
    expect(specAnalysisChain({ ...base, cheap: [], sessionModel: "anthropic/opus" })).toEqual(["anthropic/opus"]);
    expect(specAnalysisChain({ ...base, cheap: ["deepseek/flash"], localOnly: true })).toEqual([]);
  });
});

describe("tasks.md staleness", () => {
  it("ignores status markers, so task runs don't make the tasks stale", () => {
    const run = TASKS.replace("- [ ] 2.1", "- [x] 2.1").replace("- [-] 2.", "- [x] 2.");
    expect(withoutTaskStatuses(run)).toBe(withoutTaskStatuses(TASKS));
    expect(withoutTaskStatuses(TASKS.replace("lock after five", "lock after six"))).not.toBe(withoutTaskStatuses(TASKS));
    expect(markdownSections("# A\n```\n# not a heading\n```\n## B\n").map((section) => section.path)).toEqual(["A", "A › B"]);
  });
});

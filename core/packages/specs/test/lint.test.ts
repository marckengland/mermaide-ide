// Task 5.8's spec lint (R18.3; design: "Testing strategy", `evals/spec`): each rule on good and
// bad documents, and the evals/spec fixtures the `eval:spec` runner checks.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bugfixCriteria, classifyEars, lintSpecDocuments, lintSpecFolder, shallCount, type EarsPattern } from "../src/index.ts";

const FIXTURES = fileURLToPath(new URL("../../../../evals/spec/fixtures/", import.meta.url));
const keys = (report: { readonly findings: readonly { readonly key: string }[] }) => report.findings.map((finding) => finding.key).sort();
const REQUIREMENTS = (criteria: string[]) => ["# Requirements", "### Requirement 1: One", "**User Story:** As a user, I want a thing, so that it helps.", "#### Acceptance Criteria", ...criteria.map((text, index) => `${index + 1}. ${text}`), ""].join("\n");

describe("EARS", () => {
  it.each<[string, EarsPattern]>([
    ["THE Auth Service SHALL NOT log passwords.", "ubiquitous"],
    ["WHEN a user signs in, THE Auth Service SHALL start a session.", "event-driven"],
    ["WHILE an email is locked, THE Auth Service SHALL refuse it.", "state-driven"],
    ["IF the password is wrong, THEN THE Auth Service SHALL refuse it.", "unwanted"],
    ["WHERE audit logging is included, THE Auth Service SHALL record lockouts.", "optional"],
    ["WHERE lockout is on, WHEN an email fails five times, THE Auth Service SHALL lock it.", "complex"],
  ])("reads %s as %s", (text, pattern) => {
    expect(classifyEars(text)).toEqual({ ok: true, pattern });
  });

  it.each([
    ["The service must log in.", /no SHALL/],
    ["EACH session SHALL expire.", /starts with "EACH"/],
    ["WHEN a user signs in THE Auth Service SHALL start a session.", /after the WHEN clause/],
    ["IF it fails, THE Auth Service SHALL retry.", /THEN THE/],
    ["WHEN a user signs in, WHILE locked, THE Auth Service SHALL refuse it.", /order/],
  ])("rejects %s", (text, reason) => {
    const result = classifyEars(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });

  it("flags a criterion that says SHALL more than once, and only that", () => {
    const report = lintSpecDocuments({ requirements: REQUIREMENTS(["THE Service SHALL start and SHALL NOT log.", "THE Service SHALL NOT log passwords."]) });
    expect(keys(report)).toEqual(["ears-one-shall:1.1"]);
    expect(shallCount("THE X SHALL CONTINUE TO work.")).toBe(1);
  });

  it("reads bugfix.md's Expected and Unchanged items, and Unchanged ones say SHALL CONTINUE TO", () => {
    const bugfix = ["# Bugfix", "## Current Behavior", "1. It crashes.", "## Expected Behavior", "1. WHEN the file is empty, THE Parser SHALL return no tasks.", "## Unchanged Behavior", "1. WHEN the file has tasks, THE Parser SHALL CONTINUE TO return them.", "2. WHEN the file has tasks, THE Parser SHALL return them.", ""].join("\n");
    expect(bugfixCriteria(bugfix).map((item) => item.id)).toEqual(["expected.1", "unchanged.1", "unchanged.2"]);
    const report = lintSpecDocuments({ bugfix });
    expect(report.kind).toBe("bugfix");
    expect(keys(report)).toEqual(["ears:unchanged.2"]);
  });

  // For any clauses without EARS keywords or commas, the template for a pattern reads as that pattern.
  it("classifies every templated criterion as its pattern", () => {
    const words = fc.array(fc.constantFrom("a", "user", "file", "is", "saved", "locked", "empty", "the", "on"), { minLength: 1, maxLength: 6 }).map((list) => list.join(" "));
    const templates: readonly [EarsPattern, (c: string, s: string, r: string) => string][] = [
      ["ubiquitous", (_c, s, r) => `THE ${s} SHALL ${r}.`],
      ["event-driven", (c, s, r) => `WHEN ${c}, THE ${s} SHALL ${r}.`],
      ["state-driven", (c, s, r) => `WHILE ${c}, THE ${s} SHALL ${r}.`],
      ["unwanted", (c, s, r) => `IF ${c}, THEN THE ${s} SHALL ${r}.`],
      ["optional", (c, s, r) => `WHERE ${c}, THE ${s} SHALL ${r}.`],
      ["complex", (c, s, r) => `WHERE ${c}, WHILE ${c}, WHEN ${c}, THE ${s} SHALL ${r}.`],
    ];
    fc.assert(
      fc.property(fc.constantFrom(...templates), words, words, words, ([pattern, make], clause, system, response) => {
        expect(classifyEars(make(clause, system, response))).toEqual({ ok: true, pattern });
      }),
    );
  });
});

describe("task grammar and coverage", () => {
  it("accepts a Quick Spec, whose requirements are in tasks.md", () => {
    const tasks = [REQUIREMENTS(["THE Service SHALL start."]), "## Tasks", "- [ ] 1. Start it", "  - _Requirements: 1.1_", "  - _Role: backend_", ""].join("\n");
    const report = lintSpecDocuments({ tasks });
    expect(report.kind).toBe("quick");
    expect(report.findings).toEqual([]);
    expect(report.stats.covered).toBe(1);
  });

  it("allows roles a workspace defines", () => {
    const tasks = "- [ ] 1. Style it\n  - _Role: design_\n";
    expect(keys(lintSpecDocuments({ tasks }))).toEqual(["task-role:1"]);
    expect(keys(lintSpecDocuments({ tasks }, { roles: ["design"] }))).toEqual([]);
  });

  it("flags a tasks.md without tasks", () => {
    expect(keys(lintSpecDocuments({ tasks: "# Plan\n" }))).toEqual(["task-parse:no-tasks"]);
  });
});

describe("evals/spec fixtures", () => {
  const folders = (kind: string) => readdirSync(path.join(FIXTURES, kind));
  it.each(folders("good"))("good/%s lints clean", (name) => {
    expect(lintSpecFolder(path.join(FIXTURES, "good", name)).findings).toEqual([]);
  });
  it.each(folders("bad"))("bad/%s has exactly its expected findings", (name) => {
    const dir = path.join(FIXTURES, "bad", name);
    const expected: { keys: string[] } = JSON.parse(readFileSync(path.join(dir, "expected.json"), "utf8"));
    expect(keys(lintSpecFolder(dir))).toEqual([...expected.keys].sort());
  });
});

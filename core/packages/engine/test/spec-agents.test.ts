// Task 5.2: the spec workflow agents (R3.1–R3.3, R3.8, R3.9, R18.1). Each agent's prompt loads
// from the prompt library, in every family variant it has, with its document's grammar and format
// instructions; its tools are limited as the design says (read-only exploration plus a write
// scoped to its own spec document, or everything but the spec's documents); and the write scope
// is enforced in the tool pipeline, before the policy.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentAllows, BUILTIN_AGENTS, defaultPromptLibrary, SAFETY_PROMPT, SPEC_AGENTS, SPEC_DOCUMENT_TOOLS, specFolderFile, writeScopeDenial, type AgentDefinition, type ToolAction } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const agent = (name: string): AgentDefinition => {
  const found = BUILTIN_AGENTS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no ${name} agent`);
  return found;
};
const library = defaultPromptLibrary();
/** Every copy of an agent's prompt: the base modules and each family that has a variant of one. */
function prompts(name: string): { readonly family: string | null; readonly text: string }[] {
  const families = new Set(library.manifest.modules.filter((entry) => library.manifest.agents[name]?.includes(entry.id)).flatMap((entry) => entry.variants ?? []));
  return [null, ...families].map((family) => ({ family, text: library.agent(name, family).text }));
}

const EARS = ["WHEN <trigger>, THE <System> SHALL <response>", "WHILE <state>, THE <System> SHALL <response>", "IF <condition>, THEN THE <System> SHALL <response>", "WHERE <feature is included>, THE <System> SHALL <response>", "THE <System> SHALL <response>."];
const TASK_GRAMMAR = ["- [ ] 1. ", "  - [ ] 1.1 ", "    - _Requirements: 1.1, 1.2_", "    - _Role: backend_", "  - [ ]* 1.2 ", "`[~]`", "`[-]`", "`[x]`", "fast-check", "Hypothesis", "proptest", "jqwik"];

/** What each agent's prompt must say, in every variant: its document, its format, and its grammar. */
const MUST_SAY: Readonly<Record<string, readonly string[]>> = {
  "spec-requirements": ["`requirements.md`", "# Requirements: <Feature name>", "## Introduction", "## Glossary", "## Requirements", "### Requirement 1: <Short title>", "**User Story:** As a <role>, I want <capability>, so that <benefit>.", "#### Acceptance Criteria", "## Assumptions", ...EARS, "Never renumber", "`<requirement>.<criterion>`", "property-based test"],
  "spec-design": ["`design.md`", "`requirements.md`", "# Design: <Feature name>", "## Overview", "## Architecture", "```mermaid", "## Components and Interfaces", "## Data Models", "## Error Handling", "## Testing Strategy", "## Requirement Traceability", "stateDiagram-v2", "property-based tests"],
  "spec-tasks": ["`tasks.md`", "`requirements.md`", "`design.md`", "# Implementation Plan: <Feature name>", ...TASK_GRAMMAR, "Checkpoint"],
  "spec-task-exec": ["one task", "`_Requirements:_`", "`.mermaide/project.json`", "`tasks.md`", "refused", "the verifier"],
  bugfix: ["`bugfix.md`", "# Bugfix: <Short description of the bug>", "## Current Behavior", "## Expected Behavior", "## Unchanged Behavior", "SHALL CONTINUE TO", "## Reproduction", "## Root Cause", "## Fix", "## Verification", "failing automated test", "regression test", "A fix without a verification step doesn't count as fixed."],
  "quick-spec": ["`tasks.md`", "# Quick Spec: <Feature name>", "## Summary", "## Requirements", "**User Story:**", "#### Acceptance Criteria", "WHEN <trigger>, THE <System> SHALL <response>", "## Design", "## Tasks", "- [ ] 1. ", "- [ ]* 2. ", "_Requirements: 1.1, 1.2_", "`[~]`, `[-]`, and `[x]`"],
  plan: ["plan mode", "## Goal", "## Findings", "## Steps", "## Verification", "## Risks and open questions", "Don't edit files"],
};

describe("the workflow agents' prompts", () => {
  it("are all built-in agents built from the prompt library", () => {
    for (const name of [...SPEC_AGENTS, "plan"]) {
      const definition = agent(name);
      expect(definition.library).toBe(name);
      expect(library.has(name)).toBe(true);
      expect(definition.system).toBe(library.agent(name).text);
      expect(definition.system.endsWith(SAFETY_PROMPT)).toBe(true);
    }
    expect(Object.keys(MUST_SAY).sort()).toEqual([...SPEC_AGENTS, "plan"].sort());
  });

  for (const [name, phrases] of Object.entries(MUST_SAY)) {
    it(`${name}: every variant carries its document's format and grammar`, () => {
      const copies = prompts(name);
      for (const { family, text } of copies) {
        for (const phrase of phrases) expect(text, `${name} (${family ?? "base"}) should say ${JSON.stringify(phrase)}`).toContain(phrase);
        expect(text).not.toContain("<!--");
        expect(text.endsWith(SAFETY_PROMPT)).toBe(true);
      }
    });
  }

  it("requires test coverage evidence before drafting criterion mappings in every tasks variant", () => {
    for (const { family, text } of prompts("spec-tasks")) {
      const label = family ?? "base";
      expect(text, label).toContain("Read the relevant test files and their assertions");
      expect(text, label).toContain("the command runs those tests");
      expect(text, label).toContain("every required behavior and case");
      expect(text, label).toContain("Follow assertions in test helpers");
      expect(text, label).toContain("Leave the criterion unmapped when coverage is partial or unknown");
      expect(text, label).toContain("Keep it in the task's `_Requirements:_` line");
    }
  });

  it("makes each criterion mapping and gap reviewable in every tasks variant", () => {
    for (const { family, text } of prompts("spec-tasks")) {
      const label = family ?? "base";
      expect(text, label).toContain("Test evidence for R…");
      expect(text, label).toContain("workspace-relative test file");
      expect(text, label).toContain("specific assertion");
      expect(text, label).toContain("Planned test for R…");
      expect(text, label).toContain("Coverage gap for R…");
      expect(text, label).toContain("input variants specified in the criterion, glossary, or approved assumptions");
    }
  });

  it("has the variants the manifest lists, and they differ from the base", () => {
    expect(prompts("spec-requirements").map((copy) => copy.family)).toEqual([null, "anthropic", "openai"]);
    expect(prompts("spec-tasks").map((copy) => copy.family)).toEqual([null, "local"]);
    for (const name of ["spec-requirements", "spec-tasks"]) {
      const [base, ...variants] = prompts(name);
      for (const variant of variants) expect(variant.text).not.toBe(base?.text);
    }
    expect(library.agent("spec-requirements", "anthropic").text).toContain("<ears>");
    // Families without a variant get the base text.
    expect(library.agent("spec-requirements", "gemini").text).toBe(library.agent("spec-requirements").text);
  });
});

describe("the workflow agents' tools", () => {
  const writeTo = (target: string, cwd?: string): ToolAction => ({ kind: "write", target, ...(cwd === undefined ? {} : { cwd }) });

  it("gives requirements, design, tasks, and quick-spec read-only exploration, question, and write", () => {
    for (const name of ["spec-requirements", "spec-design", "spec-tasks", "quick-spec"]) {
      const definition = agent(name);
      expect(definition.toolNames).toEqual(SPEC_DOCUMENT_TOOLS);
      for (const tool of ["read", "ls", "glob", "grep", "lsp", "steering_load", "question"]) expect(agentAllows(definition, "read-only", tool)).toBe(true);
      expect(agentAllows(definition, "idempotent", "write")).toBe(true);
      for (const tool of ["shell", "edit", "task", "todo", "mcp:github.create_issue"]) expect(agentAllows(definition, "side-effect", tool)).toBe(false);
    }
    // Plan stays read-only: its plan is its reply.
    expect(agent("plan")).toMatchObject({ tools: "read-only" });
    expect(agentAllows(agent("plan"), "idempotent", "write")).toBe(false);
    // Task execution and bug fixing edit code and run commands.
    for (const name of ["spec-task-exec", "bugfix"]) {
      expect(agent(name)).toMatchObject({ tools: "all" });
      expect(agent(name).toolNames).toBeUndefined();
      expect(agentAllows(agent(name), "side-effect", "shell")).toBe(true);
    }
  });

  it("lets each document agent write only its own document in a spec folder", () => {
    const own: Readonly<Record<string, string>> = { "spec-requirements": "requirements.md", "spec-design": "design.md", "spec-tasks": "tasks.md", "quick-spec": "tasks.md" };
    for (const [name, document] of Object.entries(own)) {
      const definition = agent(name);
      const deny = (actions: readonly ToolAction[] | undefined, effect: "idempotent" | "read-only" = "idempotent") => writeScopeDenial({ agent: definition, effect, actions });
      expect(deny([writeTo(`/ws/.mermaide/specs/login/${document}`)])).toBeUndefined();
      expect(deny([writeTo(`.kiro/specs/login/${document}`, "/ws")])).toBeUndefined();
      expect(deny([{ kind: "read", target: "/ws/src/app.ts" }], "read-only")).toBeUndefined();
      const refusal = `The ${name} agent writes only ${document} in the spec folder, so this call didn't run.`;
      for (const other of ["requirements.md", "design.md", "tasks.md", "spec.json"].filter((file) => file !== document)) expect(deny([writeTo(`/ws/.mermaide/specs/login/${other}`)])).toBe(refusal);
      expect(deny([writeTo(`/ws/src/${document}`)])).toBe(refusal);
      expect(deny([writeTo(`/ws/.mermaide/specs/login/sub/${document}`)])).toBe(refusal);
      expect(deny([writeTo(`/ws/.mermaide/steering/${document}`)])).toBe(refusal);
      expect(deny([writeTo(`/ws/.mermaide/specs/login/${document}`), writeTo("/ws/src/app.ts")])).toBe(refusal);
      // A relative target with no folder, and a changing call that doesn't say what it writes, can't be checked.
      expect(deny([writeTo(`.mermaide/specs/login/${document}`)])).toBe(refusal);
      expect(deny(undefined)).toBe(refusal);
    }
  });

  it("refuses a document agent's write through a symlink out of the spec folder", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-scope-")));
    dirs.push(root);
    mkdirSync(path.join(root, ".mermaide", "specs", "login"), { recursive: true });
    writeFileSync(path.join(root, "elsewhere.md"), "x");
    symlinkSync(path.join(root, "elsewhere.md"), path.join(root, ".mermaide", "specs", "login", "requirements.md"));
    expect(writeScopeDenial({ agent: agent("spec-requirements"), effect: "idempotent", actions: [{ kind: "write", target: path.join(root, ".mermaide", "specs", "login", "requirements.md") }] })).toMatch(/writes only requirements\.md/);
  });

  it("keeps task execution and bug fixing out of the spec's documents, and nothing else", () => {
    const exec = (target: string) => writeScopeDenial({ agent: agent("spec-task-exec"), effect: "side-effect", actions: [{ kind: "write", target }] });
    expect(exec("/ws/src/app.ts")).toBeUndefined();
    expect(exec("/ws/docs/tasks.md")).toBeUndefined();
    for (const file of ["requirements.md", "design.md", "tasks.md", "bugfix.md", "plan.md", "spec.json"]) expect(exec(`/ws/.mermaide/specs/login/${file}`)).toMatch(/^The spec-task-exec agent doesn't edit the spec's /);
    expect(writeScopeDenial({ agent: agent("spec-task-exec"), effect: "side-effect", actions: undefined })).toBeUndefined();
    const fix = (target: string) => writeScopeDenial({ agent: agent("bugfix"), effect: "side-effect", actions: [{ kind: "write", target }] });
    expect(fix("/ws/.mermaide/specs/crash/bugfix.md")).toBeUndefined();
    expect(fix("/ws/src/app.ts")).toBeUndefined();
    expect(fix("/ws/.kiro/specs/crash/tasks.md")).toMatch(/^The bugfix agent doesn't edit/);
    // Agents without a scope are unchanged.
    expect(writeScopeDenial({ agent: agent("build"), effect: "side-effect", actions: [{ kind: "write", target: "/ws/.mermaide/specs/login/tasks.md" }] })).toBeUndefined();
  });

  it("refuses the plan agent every write and every call that isn't read-only, at the policy step too (R3.8)", () => {
    const plan = agent("plan");
    expect(plan.writeScope).toEqual({ kind: "none" });
    const deny = (effect: "read-only" | "idempotent" | "side-effect", actions: readonly ToolAction[] | undefined) => writeScopeDenial({ agent: plan, effect, actions });
    expect(deny("read-only", [{ kind: "read", target: "/ws/src/app.ts" }])).toBeUndefined();
    expect(deny("read-only", undefined)).toBeUndefined();
    // A read-only tool that declares a write, a write, a command, and an unscoped side effect.
    expect(deny("read-only", [{ kind: "write", target: "/ws/src/app.ts" }])).toMatch(/^The plan agent is read-only/);
    expect(deny("idempotent", [{ kind: "write", target: "/ws/.mermaide/specs/p/plan.md" }])).toMatch(/^The plan agent is read-only/);
    expect(deny("side-effect", [{ kind: "shell", target: "rm -rf src" }])).toMatch(/^The plan agent is read-only/);
    expect(deny("side-effect", undefined)).toMatch(/^The plan agent is read-only/);
  });

  it("finds spec-folder files by path", () => {
    expect(specFolderFile("/ws/.mermaide/specs/login/tasks.md")).toBe("tasks.md");
    expect(specFolderFile(".kiro/specs/login/design.md")).toBe("design.md");
    expect(specFolderFile("/ws/specs/login/tasks.md")).toBeUndefined();
    expect(specFolderFile("/ws/.mermaide/specs/tasks.md")).toBeUndefined();
  });
});

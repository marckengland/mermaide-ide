import { expect, it } from "vitest";
import { buildSpecMap } from "../src/index.ts";

it("projects combined Quick Spec criteria, design and tasks with their original source lines", () => {
  const text = "# Quick Spec\n\n## Requirements\n### Requirement 1: Map\n#### Acceptance Criteria\n1. THE map SHALL show criteria.\n\n## Design\n### Component\nR1.1\n\n## Tasks\n- [ ] 1. Add component\n  - _Requirements: 1.1_\n";
  const snapshot = buildSpecMap({ spec: "quick", root: ".kiro/specs", documents: { tasks: { file: ".kiro/specs/quick/tasks.md", text } }, receipts: [] });
  expect(snapshot.nodes.find((node) => node.id === "criterion:1.1")?.source?.line).toBe(5);
  expect(snapshot.nodes.find((node) => node.kind === "design" && node.label.endsWith("Component"))?.source).toMatchObject({ file: ".kiro/specs/quick/tasks.md", line: 8 });
  expect(snapshot.nodes.find((node) => node.id === "task:1")?.source?.line).toBe(12);
  expect(snapshot.edges).toContainEqual(expect.objectContaining({ from: "criterion:1.1", kind: "declared", source: expect.objectContaining({ line: 9 }) }));
  expect(snapshot.nodes.filter((node) => node.kind === "design").every((node) => node.label.includes("Design"))).toBe(true);
});
it("explains Plan and Bug Fix specs without acceptance criteria and never invents tasks", () => {
  for (const document of ["plan", "bugfix"] as const) {
    const snapshot = buildSpecMap({ spec: "draft", root: ".kiro/specs", documents: { [document]: { file: `.kiro/specs/draft/${document}.md`, text: "# Draft\nSome planning material.\n" } }, receipts: [] });
    expect(snapshot.nodes.some((node) => node.kind === "task")).toBe(false);
    expect(snapshot.nodes).toContainEqual(expect.objectContaining({ state: "unverified", reason: expect.stringContaining("no admitted acceptance criteria") }));
  }
});

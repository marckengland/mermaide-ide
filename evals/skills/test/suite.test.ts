import { expect, it } from "vitest";

it("runs the public synthetic skill compatibility corpus and bundled registry checks without mutating fixtures", async () => {
  const { runSkillCompatibilityEval } = await import("../run.ts");
  const results = await runSkillCompatibilityEval();
  expect(results.length).toBeGreaterThanOrEqual(10);
  expect(results.filter((result) => !result.passed)).toEqual([]);
  expect(results.map((result) => result.id)).toEqual(expect.arrayContaining(["manual-authority", "path-scope", "always-review", "missing-host-tool", "foreign-config", "broad-trigger", "risky-shell", "stale-copy", "bundled-registry", "round-trip"]));
});

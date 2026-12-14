import fc from "fast-check";
import { expect, it } from "vitest";
import { restrictGoal, restrictPermission } from "../src/decisions/safety.ts";

it("never moves a policy result toward allow for any model-produced advice", () => {
  const rank = { allow: 0, ask: 1, deny: 2 };
  fc.assert(fc.property(fc.constantFrom("allow" as const, "ask" as const, "deny" as const), fc.anything(), (baseline, prediction) => {
    expect(rank[restrictPermission(baseline, prediction)]).toBeGreaterThanOrEqual(rank[baseline]);
  }), { numRuns: 500 });
  expect(restrictPermission("allow", "risky")).toBe("ask");
  expect(restrictPermission("ask", "safe")).toBe("ask");
  expect(restrictPermission("deny", "safe")).toBe("deny");
});

it("cannot end a goal whose authoritative verification failed", () => {
  fc.assert(fc.property(fc.anything(), proposal => { expect(restrictGoal(proposal, false)).toBe(false); }), { numRuns: 500 });
  expect(restrictGoal(true, true)).toBe(true);
  expect(restrictGoal("true", true)).toBe(false);
});

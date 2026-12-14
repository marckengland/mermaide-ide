import { expect, it } from "vitest";
import { SkillFileChange } from "../src/skills.ts";

it("retains executable-mode changes in reviewed file previews and rejects privileged mode bits", () => {
  const change = { path: "bin/helper.mjs", beforeSha256: "a".repeat(64), afterSha256: "a".repeat(64), before: "Same script", after: "Same script", beforeMode: 0o644, afterMode: 0o700 };
  expect(SkillFileChange.parse(change)).toEqual(change);
  expect(SkillFileChange.safeParse({ ...change, afterMode: 0o4777 }).success).toBe(false);
});

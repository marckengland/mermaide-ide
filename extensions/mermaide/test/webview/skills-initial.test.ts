import { expect, it } from "vitest";
import { parseSkillsInitial } from "../../webview/skills/model.ts";

it("preserves the Pearl kind through the production initial-selection boundary", () => {
  expect(parseSkillsInitial({ kind: "pearl" })).toEqual({ kind: "pearl" });
  expect(parseSkillsInitial({ kind: "pearl", key: "bundle-key", source: { kind: "folder", location: "/owned" }, section: "reviews" })).toEqual({ kind: "pearl", key: "bundle-key", source: { kind: "folder", location: "/owned" }, section: "reviews" });
});
it("keeps existing key, source and review selections while excluding invalid initial fields", () => {
  expect(parseSkillsInitial({ key: "skill-key", section: "reviews" })).toEqual({ key: "skill-key", section: "reviews" });
  expect(parseSkillsInitial({ kind: "unknown", source: { kind: "run", location: "/owned" }, key: 42, section: "other" })).toEqual({});
  expect(parseSkillsInitial(null)).toBeUndefined();
});

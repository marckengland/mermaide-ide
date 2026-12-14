import { expect, it } from "vitest";
import { Redactor } from "@mermaide/policy";
import { reviewContext } from "../src/review-context.ts";

it("redacts file-sensitive diff content before JSON encoding a review reference", () => {
  const redactor = new Redactor();
  const canary = "synthetic-review-password";
  const value = reviewContext([{ path: "NuGet.config", status: "modified", hunks: [{ id: "hunk", whole: false, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`+<add key="ClearTextPassword" value="${canary}" />`] }] }], (text, file) => redactor.redact(text, { path: file }).text);
  expect(value).not.toContain(canary);
  expect(JSON.parse(value)).toMatchObject([{ path: "NuGet.config", status: "modified" }]);
});

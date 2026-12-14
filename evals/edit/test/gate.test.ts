import { expect, it } from "vitest";
import { checkEditBaseline, runEditSuite } from "../suite.ts";

it("runs the pinned corpus and records every first attempt without retries", () => {
  const report = runEditSuite();
  expect(report.cases.filter((entry) => entry.kind === "patch")).toHaveLength(26);
  expect(report.failed).toEqual([]);
  expect(report.firstPassRate).toBe(100);
  expect(report.corpusHash).toMatch(/^[a-f0-9]{64}$/);
});
it("refuses a release regression and a baseline from a different corpus", () => {
  const report = runEditSuite();
  const baseline = { version: 1 as const, corpusHash: report.corpusHash, firstPassRate: 100, caseCount: report.cases.length, revision: "initial-pre-v1" };
  expect(checkEditBaseline(report, baseline)).toEqual([]);
  expect(checkEditBaseline({ ...report, firstPassRate: 99.9 }, baseline).join(" ")).toContain("regression");
  expect(checkEditBaseline(report, { ...baseline, corpusHash: "0".repeat(64) }).join(" ")).toContain("corpus");
  expect(checkEditBaseline(report, { ...baseline, firstPassRate: Number.NaN }).join(" ")).toContain("baseline");
});

import { expect, it } from "vitest";
import { runComparison } from "../run.ts";

it("compares the same verified workload including three compactions and their full overhead", async () => {
  const report = await runComparison();
  expect(report.liveProvider).toBe(false);
  expect(report.baseline.verifiedCompletion && report.compacted.verifiedCompletion).toBe(true);
  expect(report.compacted.summaryCalls).toBe(3);
  expect(report.compacted.receipts.every((receipt) => receipt.afterTokens < receipt.beforeTokens)).toBe(true);
  expect(report.compacted.estimatedInputTokens).toBe(report.compacted.mainInputTokens + report.compacted.summaryInputTokens);
  expect(report.compacted.compactionOverheadTokens).toBeGreaterThan(0);
  expect(report.compacted.rediscoveryReads).toBe(0);
  expect(report.compacted.contextCaptureSourceReads).toBeGreaterThan(0);
  expect(report.comparison.additionalTotalSourceFileRereads).toBe(report.compacted.totalSourceFileRereads - report.baseline.totalSourceFileRereads);
  expect(report.compacted.originalArtifactRetrieved).toBe(true);
  expect(report.comparison.estimatedTaskTokensSaved).toBeGreaterThan(0);
});

// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";

/** Judge the reference packaged app with the same strict timing limits as the daily-use gate. */
export function evaluatePackagedBudgets({ windowStartup, realHomeStartup, metrics, chat }, budgets, release) {
  const thresholds = [
    ["windowToHandshakeMsP95", windowStartup.p95Ms, budgets.startupMsP95, false],
    ["coreStartupMsP95", metrics.startupMsP95, budgets.startupMsP95, false],
    ["modelOverheadMsP95", metrics.modelOverheadMsP95, budgets.modelOverheadMsP95, false],
    ["idleCpuPctMean", metrics.idleCpuPctMean, budgets.idleCpuPctMean, true],
    ["idleRssMiBP95", metrics.idleRssMbP95, release?.coreIdleRssMiB?.p95, true],
    ["chatScrollMsP95", chat.scrollMsP95, release?.chatScrollMs?.p95, true],
    ["chatDraftInputMsP95", chat.inputMsP95, release?.chatDraftInputMs?.p95, true],
  ];
  if (realHomeStartup) thresholds.push(["realHomeStartupMsP95", realHomeStartup.p95Ms, budgets.startupMsP95, false]);
  return thresholds.map(([metric, observed, limit, inclusive]) => {
    assert.ok(Number.isFinite(observed) && observed >= 0 && Number.isFinite(limit) && limit > 0, `Invalid performance result or budget for ${metric}`);
    return { metric, observed, limit, inclusive, passed: inclusive ? observed <= limit : observed < limit };
  });
}

// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evaluatePackagedBudgets } from "../../build/scripts/performance-budgets.mjs";
import { readBudgets } from "../dogfood-gate.mjs";

const budgets = readBudgets();
const release = JSON.parse(readFileSync(new URL("../../perf/budgets.json", import.meta.url), "utf8")).release;
const measurement = () => ({
  windowStartup: { p95Ms: budgets.startupMsP95 - 1 },
  metrics: {
    startupMsP95: budgets.startupMsP95 - 1,
    modelOverheadMsP95: budgets.modelOverheadMsP95 - 1,
    idleCpuPctMean: budgets.idleCpuPctMean,
    idleRssMbP95: release.coreIdleRssMiB.p95,
  },
  chat: { scrollMsP95: release.chatScrollMs.p95, inputMsP95: release.chatDraftInputMs.p95 },
});

test("reference results retain the daily-use timing boundaries and enforce every release metric", () => {
  const data = measurement();
  assert.equal(evaluatePackagedBudgets(data, budgets, release).filter(gate => gate.passed).length, 7);
  data.windowStartup.p95Ms = budgets.startupMsP95;
  data.metrics.startupMsP95 = budgets.startupMsP95;
  data.metrics.modelOverheadMsP95 = budgets.modelOverheadMsP95;
  data.metrics.idleCpuPctMean += 0.01;
  data.metrics.idleRssMbP95 += 1;
  data.chat.scrollMsP95 += 1;
  data.chat.inputMsP95 += 1;
  assert.equal(evaluatePackagedBudgets(data, budgets, release).filter(gate => !gate.passed).length, 7);
});

test("a missing, nonfinite or invalid reference result cannot be treated as passing", () => {
  const data = measurement();
  data.metrics.idleRssMbP95 = null;
  assert.throws(() => evaluatePackagedBudgets(data, budgets, release), /idleRssMiBP95/);
  data.metrics.idleRssMbP95 = Infinity;
  assert.throws(() => evaluatePackagedBudgets(data, budgets, release), /idleRssMiBP95/);
  assert.throws(() => evaluatePackagedBudgets(measurement(), budgets, {}), /idleRssMiBP95/);
});

test("the optional real-home startup measurement has the same strict startup limit", () => {
  const data = { ...measurement(), realHomeStartup: { p95Ms: budgets.startupMsP95 } };
  const gates = evaluatePackagedBudgets(data, budgets, release);
  assert.equal(gates.length, 8);
  assert.equal(gates.find(gate => gate.metric === "realHomeStartupMsP95").passed, false);
});

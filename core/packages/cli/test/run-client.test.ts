import { expect, it } from "vitest";
import { classifyTurn, classifyReceipt, invocationCost } from "../src/run/client.ts";

it("distinguishes complete work, verification failure, budget stops and runtime errors", () => {
  expect(classifyTurn({ state: "completed", stop: null, error: null })).toEqual({ outcome: "success", exitCode: 0 });
  expect(classifyTurn({ state: "awaiting_user", stop: null, error: null })).toEqual({ outcome: "stopped", exitCode: 2 });
  expect(classifyTurn({ state: "failed", stop: null, error: "Budget pause: the request was stopped before sending." })).toEqual({ outcome: "stopped", exitCode: 2 });
  expect(classifyTurn({ state: "failed", stop: null, error: "provider error with private details" })).toEqual({ outcome: "error", exitCode: 3 });
  expect(classifyReceipt({ outcome: "passed", verification: "passed" })).toEqual({ outcome: "success", exitCode: 0 });
  expect(classifyReceipt({ outcome: "failed", verification: "failed" })).toEqual({ outcome: "failed", exitCode: 1 });
  expect(classifyReceipt({ outcome: "blocked", verification: null })).toEqual({ outcome: "stopped", exitCode: 2 });
  expect(classifyReceipt({ outcome: "passed", verification: "skipped" })).toEqual({ outcome: "failed", exitCode: 1 });
});
it("preserves lower bounds and marks unsettled or unavailable cost incomplete", () => {
  expect(invocationCost({ spentUsd: 0.002, reservedUsd: 0, unresolvedCalls: 0 })).toEqual({ usd: 0.002, complete: true });
  expect(invocationCost({ spentUsd: 0.002, reservedUsd: 0.003, unresolvedCalls: 1 })).toEqual({ usd: 0.002, complete: false });
  expect(invocationCost(undefined)).toEqual({ usd: null, complete: false });
});
it("reports a task model failure as an error and a budget failure as a stop", () => {
  expect(classifyReceipt({ outcome: "failed", verification: null, reason: "The task's turn failed: provider unavailable" })).toEqual({ outcome: "error", exitCode: 3 });
  expect(classifyReceipt({ outcome: "failed", verification: null, reason: "The task's turn failed: Budget pause: the request was stopped before sending." })).toEqual({ outcome: "stopped", exitCode: 2 });
});

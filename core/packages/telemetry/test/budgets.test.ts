import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import fc from "fast-check";
import { openBudgetStore, type BudgetAttempt } from "../src/budgets.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const at = Date.UTC(2026, 10, 3, 4);
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "telemetry.db");
  const a = openBudgetStore(path, { clock: () => at });
  const b = openBudgetStore(path, { clock: () => at });
  cleanups.push(() => a.close(), () => b.close());
  return { a, b, path };
}
const attempt = (id: string, extra: Partial<BudgetAttempt> = {}): BudgetAttempt => ({ id, workspaceHash: "workspace-a", sessionId: "session-a", specId: "spec-a", role: "backend", model: "fake/model", atMs: at, projectedUsd: 0.2, reservedUsd: 0.4, ...extra });

it("allows free calls under a zero-dollar limit without warning about spending", () => {
  const { a } = fixture();
  a.configure({ scope: "day", limitUsd: 0, timezone: "UTC" });
  const result = a.reserve(attempt("free", { projectedUsd: 0, reservedUsd: 0 }));
  expect(result.admitted).toBe(true);
  expect(result.warnings).toEqual([]);
});

it("reserves all applicable limits atomically across two Core connections", () => {
  const { a, b } = fixture();
  a.configure({ scope: "day", limitUsd: 1, timezone: "UTC" });
  a.configure({ scope: "session", scopeRef: "session-a", workspaceHash: "workspace-a", limitUsd: 0.7 });
  expect(a.reserve(attempt("one")).admitted).toBe(true);
  expect(b.reserve(attempt("two")).admitted).toBe(false);
  expect(a.list().find(x => x.scope === "day")?.reservedUsd).toBe(0.4);
  expect(b.reserve(attempt("other-session", { sessionId: "session-b" })).admitted).toBe(true);
  expect(a.list().find(x => x.scope === "day")?.reservedUsd).toBe(0.8);
});

it("deduplicates the 80 percent warning for a limit revision and period", () => {
  const { a } = fixture();
  const limit = a.configure({ scope: "day", limitUsd: 1, timezone: "UTC" });
  expect(a.reserve(attempt("one", { projectedUsd: 0.8, reservedUsd: 0.8 })).warnings).toHaveLength(1);
  a.abandon("one");
  expect(a.reserve(attempt("two", { projectedUsd: 0.8, reservedUsd: 0.8 })).warnings).toHaveLength(0);
  a.abandon("two");
  a.configure({ ...limit, limitUsd: 0.9, expectedRevision: limit.revision });
  expect(a.reserve(attempt("three", { projectedUsd: 0.8, reservedUsd: 0.8 })).warnings).toHaveLength(1);
});

it("binds an override to its exact attempt and current limit revisions", () => {
  const { a, b } = fixture();
  const limit = a.configure({ scope: "day", limitUsd: 0.1, timezone: "UTC" });
  const input = attempt("over");
  const blocked = a.reserve(input);
  expect(blocked.admitted).toBe(false);
  const approval = a.approval(input, blocked.limits);
  expect(a.reserve({ ...input, model: "fake/changed" }, approval).admitted).toBe(false);
  b.configure({ ...limit, limitUsd: 0.2, expectedRevision: limit.revision });
  expect(a.reserve(input, approval).admitted).toBe(false);
  const current = a.reserve(input);
  expect(a.reserve(input, a.approval(input, current.limits)).admitted).toBe(true);
  expect(() => a.reserve(input, a.approval(input, current.limits))).toThrow(/already/);
  expect(a.reserve(attempt("another")).admitted).toBe(false);
});

it("releases unsent work but retains uncertain dispatched charges across reopen", () => {
  const { a, b, path } = fixture();
  a.configure({ scope: "month", limitUsd: 1, timezone: "UTC" });
  a.reserve(attempt("unsent"));
  a.abandon("unsent");
  expect(b.list()[0]?.reservedUsd).toBe(0);
  a.reserve(attempt("sent"));
  a.dispatched("sent");
  a.abandon("sent");
  const reopened = openBudgetStore(path, { clock: () => at });
  cleanups.push(() => reopened.close());
  expect(reopened.list()[0]).toMatchObject({ reservedUsd: 0.4, unresolvedCalls: 1 });
  expect(reopened.reserve(attempt("next")).admitted).toBe(false);
});

it("settles actual cost truthfully, retaining unknown usage and recording breaches", () => {
  const { a } = fixture();
  a.configure({ scope: "day", limitUsd: 1, timezone: "UTC" });
  a.reserve(attempt("one"));
  a.dispatched("one");
  a.settle("one", { usd: 0.1, complete: false, usageId: null });
  expect(a.list()[0]).toMatchObject({ spentUsd: 0.1, reservedUsd: 0.3, unresolvedCalls: 1 });
  a.settle("one", { usd: 1.2, complete: true, usageId: null });
  expect(a.list()[0]).toMatchObject({ spentUsd: 1.2, reservedUsd: 0, breaches: 1, unresolvedCalls: 0 });
  expect(a.reserve(attempt("next")).admitted).toBe(false);
});

it("keeps unknown prices explicit and requires a bound user decision", () => {
  const { a } = fixture();
  a.configure({ scope: "day", limitUsd: 1, timezone: "UTC" });
  const input = attempt("unknown", { projectedUsd: null, reservedUsd: null });
  const blocked = a.reserve(input);
  expect(blocked.admitted).toBe(false);
  expect(a.reserve(input, a.approval(input, blocked.limits)).admitted).toBe(true);
  a.dispatched(input.id);
  a.settle(input.id, { usd: null, complete: false, usageId: null });
  expect(a.list()[0]?.unresolvedCalls).toBe(1);
  expect(a.reserve(attempt("next")).admitted).toBe(false);
});

it("uses the configured calendar timezone at a daylight-saving boundary", () => {
  const { a } = fixture();
  a.configure({ scope: "day", limitUsd: 1, timezone: "America/New_York" });
  const before = Date.UTC(2026, 10, 1, 3, 59);
  const after = Date.UTC(2026, 10, 1, 4, 1);
  expect(a.reserve(attempt("before", { atMs: before, reservedUsd: 1 })).admitted).toBe(true);
  expect(a.reserve(attempt("after", { atMs: after, reservedUsd: 1 })).admitted).toBe(true);
  expect(a.reserve(attempt("same-long-day", { atMs: Date.UTC(2026, 10, 2, 4, 59) })).admitted).toBe(false);
  expect(a.reserve(attempt("next-day", { atMs: Date.UTC(2026, 10, 2, 5, 1) })).admitted).toBe(true);
});

it("never admits concurrent reservations above a limit without an override", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 40 }), amounts => {
    const { a, b } = fixture();
    a.configure({ scope: "day", limitUsd: 1, timezone: "UTC" });
    for (const [i, amount] of amounts.entries()) (i % 2 ? a : b).reserve(attempt(`p-${i}`, { projectedUsd: amount / 100, reservedUsd: amount / 100 }));
    expect(a.list()[0]!.reservedUsd).toBeLessThanOrEqual(1);
  }), { numRuns: 30 });
});

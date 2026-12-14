import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openBudgetStore } from "@mermaide/telemetry";
import { openInvocationBudget, InvocationAdmissions } from "../src/run/runtime.ts";
const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });
it("does not consume shared configurable limit slots across 1001 invocation ledgers", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-ledgers-")); closes.push(() => rmSync(dir, { recursive: true, force: true }));
  const shared = openBudgetStore(join(dir, "telemetry.db")); closes.push(() => shared.close());
  shared.configure({ scope: "day", timezone: "UTC", limitUsd: 5 });
  for (let i = 0; i < 1001; i++) {
    const config = { id: `ci-run-00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, budgetUsd: 1, policy: { version: 1 as const } };
    const run = openInvocationBudget(dir, "workspace", config); run.close();
  }
  expect(shared.list()).toHaveLength(1);
  expect(() => shared.configure({ scope: "month", timezone: "UTC", limitUsd: 10 })).not.toThrow();
}, 30000);
it("seals delayed admissions and waits for an active lease to settle before final cost", async () => {
  const admissions = new InvocationAdmissions(); let dispatched = 0, released = 0, settled = 0;
  const lease = admissions.track([{ dispatched: () => { dispatched++; }, finish: () => { settled++; }, close: () => { released++; } }]);
  lease.dispatched(); admissions.seal(); let drained = false;
  const idle = admissions.idle().then(() => { drained = true; }); await Promise.resolve(); expect(drained).toBe(false);
  expect(() => admissions.track([{ dispatched: () => { dispatched++; }, finish: () => undefined, close: () => { released++; } }])).toThrow(/finished|sealed/i);
  expect(dispatched).toBe(1); expect(released).toBe(1);
  // Settlement is still accepted for an already-dispatched call after the barrier is sealed.
  lease.finish({} as Parameters<typeof lease.finish>[0], null); lease.close(); await idle;
  expect(settled).toBe(1); expect(drained).toBe(true); expect(released).toBe(2);
});

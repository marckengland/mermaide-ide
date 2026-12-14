import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openBudgetStore, type BudgetAttempt } from "../src/budgets.ts";
import { createTelemetryStore } from "../src/store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const now = Date.UTC(2026, 10, 3, 4);
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-family-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = openBudgetStore(join(dir, "telemetry.db"), { clock: () => now });
  cleanups.push(() => store.close());
  store.configure({ scope: "session", scopeRef: "parent", workspaceHash: "workspace", limitUsd: 1 });
  return store;
}
const attempt = (id: string, sessionId: string): BudgetAttempt => ({ id, sessionId, workspaceHash: "workspace", specId: null, model: "fake/model", role: "editor", atMs: now, projectedUsd: 0.4, reservedUsd: 0.6 });

it("charges editing children against their parent's session limit", () => {
  const store = setup();
  store.registerParents("workspace", "child", ["parent"]);
  expect(store.applicable({ workspaceHash: "workspace", sessionId: "child", specId: null })).toHaveLength(1);
  expect(store.reserve(attempt("child-call", "child")).admitted).toBe(true);
  expect(store.reserve(attempt("parent-call", "parent")).admitted).toBe(false);
  expect(store.list()[0]?.reservedUsd).toBe(0.6);
});

it("rolls child usage into a parent's receipt without duplicating the overall usage table", () => {
  const store = setup(), telemetry = createTelemetryStore(store.db);
  store.registerParents("workspace", "child", ["parent"]);
  const insert = store.db.prepare(`INSERT INTO llm_call (id,ts_ms,workspace_hash,session_id,provider,model,cost_usd,cost_basis,cost_complete,usage_complete,source)
    VALUES (?,?,'workspace',?,'fake','fake/model',?,'catalog',1,1,'mermaide')`);
  insert.run("parent-call", now, "parent", 0.2);
  insert.run("child-call", now, "child", 0.3);
  expect(telemetry.rollup({ group: "session", sessionId: "parent" }).rows).toMatchObject([{ key: "parent", calls: 2, costUsd: { total: 0.5 } }]);
  expect(telemetry.rollup({ group: "model", sessionId: "parent" }).rows).toMatchObject([{ calls: 2, costUsd: { total: 0.5 } }]);
  expect(telemetry.rollup({ group: "session" }).rows.reduce((sum, row) => sum + row.calls, 0)).toBe(2);
  expect(telemetry.exportCsv({ sessionId: "parent" }).rows).toBe(2);
});

it("includes historical child usage and refuses cycles or reparenting", () => {
  const store = setup();
  store.registerParents("workspace", "grandchild", ["child", "parent"]);
  store.db.prepare(`INSERT INTO llm_call (id,ts_ms,workspace_hash,session_id,provider,model,cost_usd,cost_basis,cost_complete,usage_complete,source)
    VALUES ('old-child',?,'workspace','grandchild','fake','fake/model',0.7,'catalog',1,1,'mermaide')`).run(now);
  expect(store.list()[0]?.spentUsd).toBe(0.7);
  expect(store.reserve(attempt("parent", "parent")).admitted).toBe(false);
  expect(() => store.registerParents("workspace", "parent", ["grandchild"])).toThrow(/cycle/);
  expect(() => store.registerParents("workspace", "child", ["different-parent"])).toThrow(/parent/);
});

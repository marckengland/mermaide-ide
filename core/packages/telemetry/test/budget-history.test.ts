import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "@mermaide/storage";
import { afterEach, expect, it } from "vitest";
import { openBudgetStore, type BudgetAttempt } from "../src/budgets.ts";
import { telemetryMigrations } from "../src/migrations.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const now = Date.UTC(2026, 10, 3, 4);
function fixture(v1 = false) {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-history-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "telemetry.db");
  if (v1) { const db = openDatabase(path); migrate(db, telemetryMigrations.slice(0, 1)); db.close(); }
  const store = openBudgetStore(path, { clock: () => now });
  cleanups.push(() => store.close());
  return { store, path };
}
const attempt = (id: string): BudgetAttempt => ({ id, workspaceHash: "workspace", sessionId: "session", specId: "spec", role: "backend", model: "fake/model", atMs: now, projectedUsd: 0.2, reservedUsd: 0.4 });
function usage(store: ReturnType<typeof openBudgetStore>, id: string, amount: number | null, complete = true) {
  store.db.prepare(`INSERT INTO llm_call (id,ts_ms,workspace_hash,session_id,provider,model,cost_usd,cost_basis,cost_complete,usage_complete,source)
    VALUES (?,?,'workspace','session','fake','fake/model',?,'catalog',?,1,'mermaide')`).run(id, now, amount, complete ? 1 : 0);
}

it("counts earlier usage and does not double-count a settled usage receipt", () => {
  const { store } = fixture();
  usage(store, "llm-before", 0.5);
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
  expect(store.reserve(attempt("new")).admitted).toBe(true);
  store.dispatched("new");
  usage(store, "llm-new", 0.3);
  store.settle("new", { usd: 0.3, complete: true, usageId: "llm-new" });
  expect(store.list()[0]).toMatchObject({ spentUsd: 0.8, reservedUsd: 0, unresolvedCalls: 0 });
  expect(store.reserve(attempt("over")).admitted).toBe(false);
});

it("blocks on unknown historical charges rather than treating them as zero", () => {
  const { store } = fixture();
  usage(store, "llm-unknown", null, false);
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
  expect(store.list()[0]?.unresolvedCalls).toBe(1);
  expect(store.reserve(attempt("new")).admitted).toBe(false);
});

it("includes already-running reservations when a narrower limit is created", () => {
  const { store } = fixture();
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 10 });
  store.reserve(attempt("running"));
  store.dispatched("running");
  store.configure({ scope: "session", scopeRef: "session", workspaceHash: "workspace", limitUsd: 0.2 });
  expect(store.list().find(limit => limit.scope === "session")?.reservedUsd).toBe(0.4);
  expect(store.reserve(attempt("new")).admitted).toBe(false);
});

it("backs up and preserves version-1 telemetry before adding the reservation schema", () => {
  const { path } = fixture(true);
  expect(existsSync(path + ".bak-1")).toBe(true);
  const backup = openDatabase(path + ".bak-1");
  cleanups.push(() => backup.close());
  expect(backup.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(1);
  expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='budget_call'").get()).toBeUndefined();
});

it("rejects stale edits without changing the limit", () => {
  const { store } = fixture();
  const limit = store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
  store.configure({ ...limit, limitUsd: 2, expectedRevision: limit.revision });
  expect(() => store.configure({ ...limit, limitUsd: 100, expectedRevision: limit.revision })).toThrow(/revision/);
  expect(store.list()[0]?.limitUsd).toBe(2);
});

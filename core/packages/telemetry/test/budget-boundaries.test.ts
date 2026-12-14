import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openBudgetStore } from "../src/budgets.ts";

it.each(["day", "month"] as const)("charges a call crossing a %s boundary only to its admission period", (scope) => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-boundary-"));
  const before = Date.UTC(2026, 10, 30, 23, 59), after = Date.UTC(2026, 11, 1, 0, 1);
  let now = before;
  const store = openBudgetStore(join(dir, "telemetry.db"), { clock: () => now });
  try {
    store.configure({ scope, timezone: "UTC", limitUsd: 1 });
    const attempt = { id: "crossing", workspaceHash: "workspace", sessionId: "session", specId: null, role: "backend", model: "fake/model", atMs: before, projectedUsd: 0.2, reservedUsd: 0.4 };
    expect(store.reserve(attempt).admitted).toBe(true);
    store.dispatched(attempt.id);
    now = after;
    store.db.prepare(`INSERT INTO llm_call (id,ts_ms,workspace_hash,session_id,provider,model,cost_usd,cost_basis,cost_complete,usage_complete,source)
      VALUES ('receipt',?,'workspace','session','fake','fake/model',0.3,'catalog',1,1,'mermaide')`).run(now);
    store.settle(attempt.id, { usd: 0.3, complete: true, usageId: "receipt" });
    expect(store.list()[0]).toMatchObject({ spentUsd: 0, reservedUsd: 0, unresolvedCalls: 0 });
    expect(store.reserve({ ...attempt, id: "new-period", atMs: after, projectedUsd: 1, reservedUsd: 1 }).admitted).toBe(true);
    now = before;
    expect(store.list()[0]).toMatchObject({ spentUsd: 0.3, reservedUsd: 0 });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

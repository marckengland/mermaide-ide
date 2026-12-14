import { afterEach, expect, it, vi } from "vitest";
import type { EventEnvelope } from "@mermaide/protocol";
const ui = vi.hoisted(() => ({ enabled: true, warning: vi.fn(async () => "Open Usage"), command: vi.fn(async () => undefined) }));
vi.mock("vscode", () => ({
  window: { showWarningMessage: ui.warning }, commands: { executeCommand: ui.command },
  workspace: { getConfiguration: () => ({ get: () => ui.enabled }) }, l10n: { t: (text: string) => text },
}));
import { createBudgetWarnings } from "../src/notifications/budgets.ts";
afterEach(() => { vi.clearAllMocks(); ui.enabled = true; });
const now = Date.UTC(2026, 10, 3, 4);
const event = (): EventEnvelope => ({ seq: 1, schemaVersion: 1, at: new Date(now).toISOString(), type: "budget.warning", data: { id: "private-budget-id", scope: "day", scopeRef: null, workspaceHash: null, timezone: "UTC", limitUsd: 1, revision: 1, enabled: true, period: "2026-11-03", spentUsd: 0.5, reservedUsd: 0.2, unresolvedCalls: 0, breaches: 0 } });

it("shows one generic projected-spend warning and opens Usage without spending or approving", async () => {
  const warnings = createBudgetWarnings(() => now);
  await warnings(event());
  await warnings({ ...event(), seq: 2 });
  expect(ui.warning).toHaveBeenCalledExactlyOnceWith("A projected call reaches 80% of a spending limit.", "Open Usage");
  expect(ui.command).toHaveBeenCalledExactlyOnceWith("mermaide.usage.open");
  expect(JSON.stringify(ui.warning.mock.calls)).not.toContain("private-budget-id");
});

it("respects opt-out and ignores historical or invalid warnings", async () => {
  const warnings = createBudgetWarnings(() => now);
  ui.enabled = false;
  await warnings(event());
  ui.enabled = true;
  await warnings({ ...event(), at: new Date(now - 1).toISOString() });
  await warnings({ ...event(), data: { limitUsd: 1 } });
  expect(ui.warning).not.toHaveBeenCalled();
});

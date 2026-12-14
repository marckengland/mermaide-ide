import { BudgetStatus, type EventEnvelope } from "@mermaide/protocol";
import * as vscode from "vscode";

/** Nonblocking budget warnings contain no session, prompt, model output or limit identity. */
export function createBudgetWarnings(clock: () => number = Date.now): (event: EventEnvelope) => Promise<void> {
  const since = clock(), seen = new Set<string>();
  return async event => {
    if (event.type !== "budget.warning" || !vscode.workspace.getConfiguration("mermaide.notifications").get<boolean>("enabled", true)) return;
    const at = Date.parse(event.at);
    if (!Number.isFinite(at) || at < since) return;
    const parsed = BudgetStatus.safeParse(event.data);
    if (!parsed.success || !parsed.data.enabled) return;
    const limit = parsed.data, key = limit.id + ":" + limit.revision + ":" + limit.period;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 1000) seen.delete(seen.values().next().value!);
    try {
      const open = vscode.l10n.t("Open Usage");
      const answer = await vscode.window.showWarningMessage(vscode.l10n.t("A projected call reaches 80% of a spending limit."), open);
      if (answer === open) await vscode.commands.executeCommand("mermaide.usage.open");
    } catch { /* A closed host cannot turn a warning into work or an approval. */ }
  };
}

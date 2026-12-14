import type { Engine, EngineError } from "@mermaide/engine";
import { PutBudgetRequest, SessionId, err, ok, type BudgetLimit, type BudgetStatus, type Result } from "@mermaide/protocol";
import { BudgetError, type BudgetStore } from "@mermaide/telemetry";

export type BudgetsPort = Pick<BudgetStore, "list" | "configure">;
const failure = (error: unknown): Result<never, EngineError> => err({ kind: error instanceof BudgetError ? error.kind : "storage", message: error instanceof Error ? error.message : "Budget storage is unavailable." });
const visible = (port: BudgetsPort, hash: string) => port.list().filter(limit => limit.workspaceHash === null || limit.workspaceHash === hash);

export function listBudgets(port: BudgetsPort | undefined, hash: string): Result<{ limits: BudgetStatus[] }, EngineError> {
  if (!port) return err({ kind: "unavailable", message: "Budget storage is unavailable." });
  try { return ok({ limits: visible(port, hash) }); } catch (error) { return failure(error); }
}

export function putBudget(port: BudgetsPort | undefined, hash: string, engine: Engine, raw: unknown): Result<{ limit: BudgetLimit }, EngineError> {
  if (!port) return err({ kind: "unavailable", message: "Budget storage is unavailable." });
  const parsed = PutBudgetRequest.safeParse(raw);
  if (!parsed.success) return err({ kind: "invalid_input", message: parsed.error.message });
  const value = parsed.data;
  try {
    if (value.id && !visible(port, hash).some(limit => limit.id === value.id)) return err({ kind: "not_found", message: "No such budget limit in this workspace." });
    if (value.scope === "session") {
      const session = SessionId.safeParse(value.scopeRef);
      if (!session.success) return err({ kind: "invalid_input", message: "Use a valid session ID." });
      const found = engine.getSession(session.data);
      if (!found.ok) return found;
    }
    if (value.scope === "spec" && !/^(?:[.]mermaide|[.]kiro)\/specs\/[a-z0-9][a-z0-9._-]{0,99}$/.test(value.scopeRef ?? "")) return err({ kind: "invalid_input", message: "Use a canonical .mermaide/specs/name or .kiro/specs/name reference." });
    return ok({ limit: port.configure({ ...value, workspaceHash: value.scope === "session" || value.scope === "spec" ? hash : null }) });
  } catch (error) { return failure(error); }
}

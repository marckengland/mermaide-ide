import { decisionPoints, type EngineError } from "@mermaide/engine";
import { DecisionFeedbackRequest, DecisionListQuery, DecisionParams, PutDecisionSettingRequest, err, ok, type Result } from "@mermaide/protocol";
import { DecisionStoreError, type DecisionStore } from "@mermaide/telemetry";

export type DecisionsPort = Pick<DecisionStore, "workspaceHash" | "settings" | "configure" | "list" | "metrics" | "feedback">;

function use<T>(port: DecisionsPort | undefined, hash: string, run: (port: DecisionsPort) => T): Result<T, EngineError> {
  if (!port || port.workspaceHash !== hash) return err({ kind: "unavailable", message: "Decision storage is unavailable for this workspace." });
  try { return ok(run(port)); }
  catch (error) { return err({ kind: error instanceof DecisionStoreError ? error.kind : "storage", message: error instanceof DecisionStoreError ? error.message : "Decision storage is unavailable." }); }
}

export function getDecisionSettings(port: DecisionsPort | undefined, hash: string) {
  return use(port, hash, store => ({ points: [...decisionPoints], settings: store.settings() }));
}
export function putDecisionSettings(port: DecisionsPort | undefined, hash: string, body: unknown) {
  const input = PutDecisionSettingRequest.safeParse(body);
  if (!input.success) return err({ kind: "invalid_input" as const, message: "Invalid decision settings." });
  return use(port, hash, store => ({ setting: store.configure(input.data) }));
}
export function getDecisions(port: DecisionsPort | undefined, hash: string, query: unknown) {
  const input = DecisionListQuery.safeParse(query);
  if (!input.success) return err({ kind: "invalid_input" as const, message: "Invalid decision filters." });
  return use(port, hash, store => store.list(input.data));
}
export function getDecisionMetrics(port: DecisionsPort | undefined, hash: string) {
  return use(port, hash, store => store.metrics());
}
export function postDecisionFeedback(port: DecisionsPort | undefined, hash: string, params: unknown, body: unknown) {
  const path = DecisionParams.safeParse(params);
  if (!path.success) return err({ kind: "not_found" as const, message: "Decision not found." });
  const input = DecisionFeedbackRequest.safeParse(body);
  if (!input.success) return err({ kind: "invalid_input" as const, message: "Invalid decision feedback." });
  return use(port, hash, store => ({ feedback: store.feedback({ id: path.data.id, ...input.data }) }));
}

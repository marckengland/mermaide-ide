import { ModelRoutingState, RoutingDecision } from "@mermaide/protocol";
import type { Db } from "./database.ts";

/** State and the decision it produced commit together; a failed write never advances a pin. */
export function createRoutingStore(db: Db) {
  const read = db.prepare("SELECT data FROM routing_state WHERE scope = ?");
  const write = db.prepare("INSERT INTO routing_state (scope,session_id,data) VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET data=excluded.data");
  const append = db.prepare("INSERT INTO routing_decisions (id,session_id,turn_id,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE routing_decisions.session_id=excluded.session_id AND routing_decisions.turn_id=excluded.turn_id AND json_extract(routing_decisions.data,\'$.step\')=json_extract(excluded.data,\'$.step\')");
  const list = db.prepare("SELECT data FROM routing_decisions WHERE turn_id = ? ORDER BY seq");
  const latest = db.prepare("SELECT data FROM routing_decisions WHERE session_id = ? ORDER BY seq DESC LIMIT 1");
  const dataOf = (row: unknown): unknown => {
    if (typeof row !== "object" || row === null || !("data" in row) || typeof row.data !== "string") throw new Error("Invalid routing row.");
    return JSON.parse(row.data) as unknown;
  };
  return {
    load(key: string): unknown | undefined { const row = read.get(key); return row === undefined ? undefined : dataOf(row); },
    save(key: string, raw: unknown, rawDecision?: RoutingDecision): void {
      const state = ModelRoutingState.parse(raw), decision = rawDecision === undefined ? undefined : RoutingDecision.parse(rawDecision);
      if (state.key !== key || decision && (decision.sessionId !== state.sessionId || decision.turnId !== state.turnId || decision.step !== state.step)) throw new Error("Routing state and decision do not share an owner.");
      db.transaction(() => {
        write.run(key, state.sessionId, JSON.stringify(state));
        if (decision && append.run(decision.id, decision.sessionId, decision.turnId, JSON.stringify(decision)).changes !== 1) throw new Error("A routing decision cannot change its owner.");
      }).immediate();
    },
    decisions(turnId: string): RoutingDecision[] { return list.all(turnId).map((row) => RoutingDecision.parse(dataOf(row))); },
    latest(sessionId: string): RoutingDecision | undefined { const row = latest.get(sessionId); return row === undefined ? undefined : RoutingDecision.parse(dataOf(row)); },
  };
}

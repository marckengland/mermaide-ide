import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ModelRef, RoutingObservation, RoutingObservationInput, RoutingScorecardCounts } from "@mermaide/protocol";
import type { Db } from "./database.ts";

/** Bounded metadata only. Source prompts, diffs and reviewer replies never enter this store. */
export function createRoutingScorecardStore(db: Db) {
  const select = db.prepare("SELECT data FROM routing_observations WHERE id=?");
  const insert = db.prepare("INSERT INTO routing_observations(id,session_id,turn_id,model,task_class,data) VALUES (?,?,?,?,?,?)");
  const update = db.prepare("UPDATE routing_observations SET data=? WHERE id=?");
  const read = (id: string): RoutingObservation | undefined => {
    const row = select.get(id) as { data: string } | undefined;
    return row ? RoutingObservation.parse(JSON.parse(row.data)) : undefined;
  };
  const edit = (id: string, apply: (row: RoutingObservation) => void) => db.transaction(() => {
    const row = read(id); if (!row) throw new Error("Unknown routing observation.");
    apply(row); update.run(JSON.stringify(RoutingObservation.parse(row)), id);
  }).immediate();
  return {
    observe(raw: RoutingObservationInput): RoutingObservation {
      const input = RoutingObservationInput.parse(raw);
      return db.transaction(() => {
        const existing = read(input.id);
        if (existing) {
          if (["sessionId", "turnId", "model", "taskClass", "sampled"].some(key => existing[key as keyof RoutingObservation] !== input[key as keyof RoutingObservationInput])) throw new Error("Routing observation identity cannot change its owner.");
          return existing;
        }
        const row = RoutingObservation.parse({ ...input, verification: null, overridden: false, review: input.sampled ? "pending" : "not-sampled", reviewer: null, contextHash: null, claim: null });
        insert.run(row.id, row.sessionId, row.turnId, row.model, row.taskClass, JSON.stringify(row)); return row;
      }).immediate();
    },
    get: read,
    forTurn(turnId: string): RoutingObservation[] { return db.prepare("SELECT data FROM routing_observations WHERE turn_id=? ORDER BY rowid LIMIT 1000").all(turnId).map(value => RoutingObservation.parse(JSON.parse((value as { data: string }).data))); },
    verification(id: string, input: { readonly id: string; readonly passed: boolean }): void {
      const value = z.object({ id: z.string().min(1).max(400), passed: z.boolean() }).strict().parse(input);
      edit(id, row => {
        const existing = db.prepare("SELECT observation_id,passed FROM routing_scorecard_feedback WHERE event_id=?").get(value.id) as { observation_id: string; passed: number } | undefined;
        if (existing) {
          if (existing.observation_id !== id || existing.passed !== Number(value.passed)) throw new Error("Routing feedback cannot change its owner or result.");
          return;
        }
        db.prepare("INSERT INTO routing_scorecard_feedback VALUES (?,?,?)").run(value.id, id, Number(value.passed));
        row.verification = value.passed ? "passed" : "failed";
      });
    },
    override(id: string): void { edit(id, row => { row.overridden = true; }); },
    claimReview(id: string, input: { readonly reviewer: string; readonly contextHash: string }): string | null {
      const value = z.object({ reviewer: ModelRef, contextHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(input);
      let claim: string | null = null;
      edit(id, row => {
        if (value.reviewer === row.model) throw new Error("A model cannot review the same model's result.");
        if (row.review !== "pending") return;
        claim = randomUUID(); row.claim = claim; row.review = "claimed"; row.reviewer = value.reviewer; row.contextHash = value.contextHash;
      });
      return claim;
    },
    finishReview(id: string, claim: string, result: "agreed" | "disagreed" | "failed"): void {
      const outcome = z.enum(["agreed", "disagreed", "failed"]).parse(result);
      edit(id, row => {
        if (!claim || row.claim !== claim) throw new Error("Routing review claim does not own this observation.");
        if (row.review === outcome) return;
        if (row.review !== "claimed") throw new Error("Routing review already has a final result.");
        row.review = outcome; if (outcome === "disagreed") row.overridden = true;
      });
    },
    counts(taskClass?: string): RoutingScorecardCounts[] {
      const query = `SELECT model,task_class AS taskClass,COUNT(*) AS attempts,
        SUM(json_extract(data,'$.verification') IS NOT NULL) AS verified,
        SUM(json_extract(data,'$.verification') IS 'passed') AS passes,
        SUM(json_extract(data,'$.overridden')=1) AS overrides,
        SUM(json_extract(data,'$.review') IN ('agreed','disagreed')) AS samples,
        SUM(json_extract(data,'$.review') IS 'agreed') AS agreements
        FROM routing_observations ${taskClass === undefined ? "" : "WHERE task_class=?"} GROUP BY model,task_class ORDER BY task_class,model LIMIT 1001`;
      return (taskClass === undefined ? db.prepare(query).all() : db.prepare(query).all(taskClass)).map(row => RoutingScorecardCounts.parse(row));
    },
  };
}
